import crypto from 'node:crypto';

import { TOBESEEN_PLATFORMS } from './daily-task.js';
import { CollectionError } from './collection-error.js';
import { LocalToBeSeenProvider } from './local-provider.js';

export { CollectionError } from './collection-error.js';
export {
  buildDailySupplierPayload,
  extractConversation,
  extractEvidence,
  verifyCallbackSignature,
  TOBESEEN_PLATFORMS,
  TOBESEEN_PLATFORM_MAP,
} from './daily-task.js';
export { LocalToBeSeenProvider } from './local-provider.js';

const PLATFORM_IDS = new Set(TOBESEEN_PLATFORMS.map(({ id }) => id));
const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
// Database UUID columns must receive an actual UUID. Prefixes belong in logs,
// never in persisted identifiers.
const id = () => crypto.randomUUID();
const nowIso = () => new Date().toISOString();
const shanghaiDate = (timestamp) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(
    parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]),
  );
  return `${values.year}-${values.month}-${values.day}`;
};
export function validateChineseQuestion(question) {
  if (typeof question !== 'string') throw new CollectionError('question is required');
  const text = question.trim();
  if (!text || !/[\u3400-\u9fff]/u.test(text)) {
    throw new CollectionError('question must contain Chinese characters');
  }
  return text;
}

export function normalizeRegion(region) {
  if (region === undefined || region === null || region === '' || region === 'CN') return null;
  const value = String(region).trim();
  if (!/^\d{6}$/u.test(value)) throw new CollectionError('region must be a six digit city code');
  return value;
}

/**
 * A deterministic first-party collection loop. The default provider is local
 * and disabled at the API boundary, so this can exercise the whole lifecycle
 * without a network call, a customer credential, or a billing integration.
 */
export class CollectionService {
  constructor({
    provider = new LocalToBeSeenProvider(),
    store = null,
    enabled = false,
    clock = () => Date.now(),
    callbackSecret = 'local-callback-secret',
    callbackUrl = null,
    credentialId = 'local',
    admit = null,
    persist = null,
    persistSync = null,
    persistEvent = null,
    persistResult = null,
    claimCreate = null,
    claimRetry = null,
    durableWrites = false,
  } = {}) {
    this.provider = provider;
    this.enabled = enabled;
    this.clock = clock;
    this.callbackSecret = callbackSecret;
    this.callbackUrl = callbackUrl;
    this.credentialId = credentialId;
    this.durableWrites = durableWrites;
    this.admit = admit;
    this.persist = persist;
    this.persistSync = persistSync;
    this.persistEvent = persistEvent;
    this.persistResult = persistResult;
    this.claimCreate = claimCreate;
    this.claimRetry = claimRetry;
    this.store = store ?? new InMemoryCollectionStore();
    this.locks = new Map();
    this.syncLock = null;
  }

  async withLock(key, operation) {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    this.locks.set(key, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.locks.get(key) === current) this.locks.delete(key);
    }
  }

  ensureEnabled() {
    if (!this.enabled)
      throw new CollectionError('ToBeSeen collection is disabled', 503, 'collection_disabled');
    if (this.storeReady === false)
      throw new CollectionError('ToBeSeen state is still loading', 503, 'collection_unavailable');
  }

  async flush(batchId) {
    if (this.persist)
      await this.persist({ ...this.store.getBatchView(batchId), credentialId: this.credentialId });
  }

  async flushEvent(event) {
    if (this.persistEvent) await this.persistEvent(event);
  }

  async createBatch(input, tracking = null) {
    this.ensureEnabled();
    return this.withLock(
      this.durableWrites ? 'supplierWrites' : `create:${input.organizationId ?? ''}`,
      async () => {
        const before =
          typeof this.store.snapshotState === 'function' ? this.store.snapshotState() : null;
        try {
          const organizationId = String(input.organizationId ?? '');
          const brandId = String(input.brandId ?? '');
          const clientRequestId = String(input.clientRequestId ?? '').trim();
          if (!organizationId || !brandId || !clientRequestId)
            throw new CollectionError('organizationId, brandId and clientRequestId are required');
          const question = validateChineseQuestion(input.question);
          const platforms = [...new Set(input.platforms ?? [])];
          if (!platforms.length || platforms.some((platform) => !PLATFORM_IDS.has(platform)))
            throw new CollectionError('platforms must contain only the six ToBeSeen platforms');
          const region = normalizeRegion(input.region);
          const submittedAt = this.clock();
          const planDate = shanghaiDate(submittedAt);
          const promptId = input.promptId ? String(input.promptId) : null;
          if (
            tracking &&
            (!/^\d{4}-\d{2}-\d{2}$/u.test(tracking.day) ||
              !Number.isInteger(tracking.ordinal) ||
              tracking.ordinal < 0 ||
              tracking.ordinal > 3)
          ) {
            throw new CollectionError('invalid tracking run slot');
          }
          const slotDay = tracking?.day ?? planDate;
          const ordinal = tracking?.ordinal ?? 0;
          const payload = { organizationId, brandId, promptId, question, platforms, region };
          const payloadHash = sha(
            JSON.stringify(tracking ? { ...payload, slotDay, ordinal } : { ...payload, planDate }),
          );
          const existing = this.store.findBatch(organizationId, clientRequestId);
          if (existing) {
            if (existing.payloadHash !== payloadHash)
              throw new CollectionError(
                'clientRequestId already belongs to a different payload',
                409,
                'idempotency_conflict',
              );
            return existing;
          }
          if (this.admit) {
            const failures = await this.admit({
              ...input,
              organizationId,
              brandId,
              promptId,
              question,
              platforms,
              region,
              planDate,
            });
            if (failures?.length)
              throw new CollectionError(
                `collection preflight failed: ${failures.map((failure) => `${failure.platform}: ${failure.reason}`).join(', ')}`,
                409,
                'preflight_failed',
              );
          }
          const slotKeys = platforms.map((platform) =>
            sha(
              `${organizationId}:${brandId}:${input.promptId ?? question}:${platform}:${region ?? 'CN'}:${slotDay}${tracking ? `:${ordinal}` : ''}`,
            ),
          );
          const duplicateSlot = slotKeys.find((slotKey) => this.store.findUnitBySlotKey(slotKey));
          if (duplicateSlot)
            throw new CollectionError(
              'a collection unit already exists for this target and day',
              409,
              'daily_duplicate',
            );
          const batch = this.store.insertBatch({
            id: id('batch'),
            organizationId,
            brandId,
            promptId,
            trackingRunId: input.runId ?? input.trackingRunId ?? null,
            clientRequestId,
            payloadHash,
            question,
            platforms,
            region,
            status: 'reserved',
            planDate,
            createdAt: nowIso(),
          });
          for (const [index, platform] of platforms.entries()) {
            const instructionId = crypto.randomUUID();
            const payload = this.provider.buildTask({
              instructionId,
              organizationId,
              question,
              platform,
              region,
              submittedAt,
              planDate,
              callbackUrl: this.callbackUrl,
            });
            const unit = this.store.insertUnit({
              id: id('unit'),
              batchId: batch.id,
              organizationId,
              brandId,
              promptId,
              runId: batch.trackingRunId,
              platform,
              region,
              status: 'reserved',
              attempt: 1,
              slotKey: slotKeys[index],
              slotDay,
              ordinal,
            });
            const task = this.store.insertTask({
              id: id('intent'),
              unitId: unit.id,
              batchId: batch.id,
              organizationId,
              promptId,
              requestedRegion: region,
              instructionId,
              platform,
              payload,
              status: 'queued',
              attempt: 1,
            });
            this.store.insertOutbox({
              id: id('outbox'),
              taskId: task.id,
              operation: 'create',
              status: 'ready',
              uniqueKey: `${batch.id}:${unit.id}:create`,
            });
          }
          if (this.store.earlyEvents?.length) {
            const pending = [...this.store.earlyEvents];
            for (const early of pending) {
              if (
                !this.store.findTaskByRemoteId(early.taskId) &&
                !this.store.findTaskByInstruction(early.instructionId)
              )
                continue;
              this.store.earlyEvents = this.store.earlyEvents.filter((item) => item !== early);
              await this.ingestEvent(early, { source: early.source ?? 'callback' });
            }
          }
          await this.flush(batch.id);
          return batch;
        } catch (error) {
          if (before && typeof this.store.restoreState === 'function')
            this.store.restoreState(before);
          throw error;
        }
      },
    );
  }

  async dispatchBatch(batchId) {
    this.ensureEnabled();
    return this.withLock(
      this.durableWrites ? 'supplierWrites' : `dispatch:${batchId}`,
      async () => {
        const batch = this.store.getBatch(batchId);
        if (!batch) throw new CollectionError('batch not found', 404);
        if (this.durableWrites) {
          // An unknown outbox is only queried. A restored ready row can also be reconciled before checking budget.
          for (const outbox of [...this.store.outbox.values()].filter(
            (row) =>
              (row.status === 'unknown' || row.recover) &&
              this.store.getTask(row.taskId)?.batchId === batchId,
          )) {
            const task = this.store.getTask(outbox.taskId);
            const accepted = await this.provider.reconcileTask(task.payload);
            if (accepted) {
              this.acceptDispatch(task, outbox, accepted);
              await this.flush(batchId);
              await this.replayEarlyEvents(task);
            }
          }
        }
        const ready = this.store.readyOutbox(batchId);
        if (this.provider.preflightCreate && ready.length) {
          try {
            await this.provider.preflightCreate(
              ready.map((outbox) => this.store.getTask(outbox.taskId).payload),
            );
          } catch (error) {
            if (error.ambiguous || error.status === 429) throw error;
            for (const outbox of ready)
              this.failDispatch(this.store.getTask(outbox.taskId), outbox, error);
            this.store.updateBatchStatus(batchId);
            await this.flush(batchId);
            return this.store.getBatchView(batchId);
          }
        }
        const reserve =
          typeof this.provider.reserve === 'function' ? this.provider.reserve(ready.length) : true;
        if (!reserve) {
          for (const outbox of ready) {
            const task = this.store.getTask(outbox.taskId);
            this.store.failOutbox(
              outbox.id,
              Object.assign(new Error('supplier budget exhausted'), { code: 'BUDGET_EXHAUSTED' }),
            );
            this.store.updateUnit(task.unitId, {
              status: 'budget_blocked',
              error: 'supplier budget exhausted',
              retryable: false,
            });
          }
          this.store.updateBatchStatus(batchId);
          await this.flush(batchId);
          return this.store.getBatchView(batchId);
        }
        for (const outbox of ready) {
          if (this.claimCreate && !(await this.claimCreate(outbox))) {
            outbox.status = 'unknown';
            break;
          }
          if (typeof this.store.claimOutbox === 'function' && !this.store.claimOutbox(outbox.id))
            continue;
          const task = this.store.getTask(outbox.taskId);
          try {
            const accepted = await this.provider.createTask(task.payload, {
              recover: outbox.recover,
            });
            this.acceptDispatch(task, outbox, accepted);
          } catch (error) {
            this.failDispatch(task, outbox, error);
          }
          if (typeof this.provider.release === 'function') this.provider.release(1);
          if (this.durableWrites) {
            await this.flush(batchId);
            if (task.taskId) await this.replayEarlyEvents(task);
          }
        }
        this.store.updateBatchStatus(batchId);
        await this.flush(batchId);
        return this.store.getBatchView(batchId);
      },
    );
  }

  acceptDispatch(task, outbox, accepted) {
    const unit = this.store.getUnit(task.unitId);
    this.store.acceptTask(task.id, accepted);
    if (['reserved', 'submission_unknown'].includes(unit.status)) {
      this.store.updateUnit(unit.id, { status: 'accepted', taskId: accepted.taskId, error: null });
    }
    this.store.completeOutbox(outbox.id);
    delete outbox.recover;
  }

  failDispatch(task, outbox, error) {
    const budget = [
      'BUDGET_EXHAUSTED',
      'QUOTA_INSUFFICIENT',
      'DAILY_SUBTASK_LIMIT_EXCEEDED',
    ].includes(error.code);
    const unknown = this.durableWrites && error.ambiguous;
    this.store.failOutbox(outbox.id, error);
    if (unknown) outbox.status = 'unknown';
    this.store.updateUnit(task.unitId, {
      status: unknown ? 'submission_unknown' : budget ? 'budget_blocked' : 'failed',
      error: error.message,
      retryable: !this.durableWrites && !budget,
    });
  }

  async replayEarlyEvents(task) {
    for (const event of this.store.earlyEvents.filter((event) => event.taskId === task.taskId)) {
      await this.ingestEvent(event, { source: event.source });
      this.store.earlyEvents = this.store.earlyEvents.filter((item) => item !== event);
    }
  }

  async dispatchReady() {
    this.ensureEnabled();
    const batches = [...this.store.batches.values()].filter((batch) =>
      ['reserved', 'processing'].includes(batch.status),
    );
    const dispatched = [];
    for (const batch of batches) dispatched.push(await this.dispatchBatch(batch.id));
    return dispatched;
  }

  async ingestEvent(event, { source = 'pull', organizationId = null } = {}) {
    event = this.provider.normalizeEvent?.(event) ?? event;
    if (!event.eventId) throw new CollectionError('eventId is required');
    const task =
      (event.taskId ? this.store.findTaskByRemoteId(event.taskId) : null) ??
      (event.instructionId ? this.store.findTaskByInstruction(event.instructionId) : null);
    if (!task) {
      if (typeof this.store.stageEarlyEvent === 'function')
        this.store.stageEarlyEvent({ ...event, source, receivedAt: nowIso() });
      return { ignored: true, staged: true, reason: 'unknown_task' };
    }
    if (organizationId && task.organizationId !== organizationId)
      return { ignored: true, reason: 'organization_mismatch' };
    const unit = this.store.getUnit(task.unitId);
    if (
      this.durableWrites &&
      ((task.taskId && task.taskId !== event.taskId) ||
        (event.instructionId && event.instructionId !== task.instructionId) ||
        this.provider.eventMatches?.(event, task.payload) === false)
    )
      return { ignored: true, reason: 'supplier_event_mismatch' };
    if (this.durableWrites && unit.status === 'succeeded' && event.status !== 'succeeded')
      return { ignored: true, reason: 'answer_already_projected' };
    if (
      this.durableWrites &&
      event.status === 'succeeded' &&
      event.result &&
      unit.region &&
      event.actualRegion !== unit.region
    ) {
      this.store.updateUnit(unit.id, {
        status: 'failed',
        error: 'supplier did not confirm the requested region',
        retryable: false,
      });
      this.store.updateBatchStatus(task.batchId);
      await this.flush(task.batchId);
      return { ignored: true, reason: 'supplier_region_mismatch' };
    }
    const existing = this.store.findEvent(task.organizationId, event.eventId);
    const incomingHash = sha(
      JSON.stringify({
        status: event.status,
        result: event.result ?? null,
        error: event.error ?? null,
      }),
    );
    if (
      existing?.resultHash === incomingHash &&
      (existing.returnedAt ?? null) === (event.returnedAt ?? null)
    ) {
      return { duplicate: true, event: existing, status: unit.status };
    }
    const remoteTaskId = event.taskId ?? event.remoteTaskId ?? null;
    const stored =
      existing ??
      this.store.insertEvent({
        ...event,
        organizationId: task.organizationId,
        taskRef: task.id,
        taskId: remoteTaskId,
        remoteTaskId,
        source,
        receivedAt: nowIso(),
      });
    stored.taskRef = stored.taskRef ?? task.id;
    stored.remoteTaskId = stored.remoteTaskId ?? remoteTaskId;
    const answer =
      event.status === 'succeeded' ? this.provider.decodeAnswer(event.result, unit.platform) : null;
    const version = this.store.insertEventVersion?.(stored, {
      ...event,
      answer,
      resultHash: incomingHash,
      source,
    }) ?? { ...event, answer, resultHash: incomingHash };
    const current = stored.currentVersion;
    const versionTime = Date.parse(event.returnedAt ?? '') || 0;
    const currentTime = Date.parse(current?.returnedAt ?? '') || 0;
    if (event.status !== 'expired' && current && versionTime < currentTime) {
      await this.flush(task.batchId);
      return {
        event: stored,
        status: current.status === 'succeeded' ? 'succeeded' : 'processing',
        stale: true,
      };
    }
    Object.assign(stored, event, {
      taskRef: task.id,
      taskId: remoteTaskId,
      remoteTaskId,
      source,
      receivedAt: nowIso(),
      resultHash: incomingHash,
      currentVersion: version,
    });
    await this.flushEvent(stored);
    if (['failed', 'expired'].includes(event.status)) {
      this.store.updateUnit(unit.id, {
        status: 'failed',
        eventId: stored.eventId,
        error:
          event.status === 'expired'
            ? 'supplier result expired'
            : (event.error ?? event.reason ?? 'supplier error'),
        retryable: event.status !== 'expired' && event.retryable !== false,
      });
      this.store.updateBatchStatus(task.batchId);
      await this.flush(task.batchId);
      return { event: stored, status: 'failed' };
    }
    if (event.status !== 'succeeded') {
      await this.flush(task.batchId);
      return { event: stored, status: 'processing' };
    }
    if (!answer.text) {
      this.store.updateUnit(unit.id, {
        status: 'awaiting_detail',
        eventId: stored.eventId,
        retryable: true,
      });
      await this.flush(task.batchId);
      return { event: stored, status: 'awaiting_detail' };
    }
    const result = this.store.projectResult({ unit, event: stored, answer });
    if (this.persistResult) {
      const persisted = await this.persistResult(result, { unit, event: stored });
      if (persisted?.id) result.id = persisted.id;
    }
    this.store.updateUnit(unit.id, {
      status: 'succeeded',
      eventId: stored.eventId,
      resultId: result.id,
      error: null,
      retryable: false,
      actualRegion: result.actualRegion,
    });
    this.store.updateBatchStatus(task.batchId);
    await this.flush(task.batchId);
    return { event: stored, result, status: 'succeeded' };
  }

  async callback({ rawBody, headers, timestamp, signature, payload, headerEventId = null }) {
    this.ensureEnabled();
    if (headers)
      ({ timestamp, signature, headerEventId } = this.provider.callbackHeaders?.(headers) ?? {});
    if (
      !this.provider.verifyCallback?.({
        rawBody,
        timestamp,
        signature,
        secret: this.callbackSecret,
        now: this.clock(),
      })
    )
      throw new CollectionError('invalid callback signature', 401, 'invalid_signature');
    let parsed = payload;
    if (parsed === undefined) {
      try {
        parsed = JSON.parse(Buffer.from(rawBody).toString('utf8') || '{}');
      } catch {
        throw new CollectionError('callback body is not valid JSON', 400, 'invalid_payload');
      }
    }
    const event = this.provider.decodeCallback(parsed);
    if (!event.eventId) throw new CollectionError('eventId is required');
    if (
      (this.provider.requiresCallbackEventId || headerEventId) &&
      String(headerEventId) !== String(event.eventId)
    ) {
      throw new CollectionError('event id header does not match payload', 400, 'event_id_mismatch');
    }
    const ingest = async () => {
      const before = this.durableWrites ? this.store.snapshotState() : null;
      let result;
      try {
        result = await this.ingestEvent(event, { source: 'callback' });
      } catch (error) {
        if (before) this.store.restoreState(before);
        throw error;
      }
      if (this.durableWrites && result.staged)
        throw new CollectionError('callback task is not linked yet', 503, 'callback_pending');
      return result;
    };
    return this.durableWrites ? this.withLock('supplierWrites', ingest) : ingest();
  }

  async sync() {
    this.ensureEnabled();
    if (!this.provider.changes) return { cursor: this.store.cursor, processed: 0 };
    if (this.syncLock) return this.syncLock;
    const pull = async () => {
      let processed = 0;
      for (let pageCount = 0; pageCount < 10; pageCount += 1) {
        const cursor = this.store.cursor;
        const before =
          typeof this.store.snapshotState === 'function' ? this.store.snapshotState() : null;
        const sinceMs = this.durableWrites && !cursor ? this.resultSyncSince() : undefined;
        const page = await this.provider.changes(cursor, { sinceMs });
        try {
          for (const event of page.events) {
            const result = await this.ingestEvent(event, { source: 'pull' });
            if (!this.durableWrites && result?.ignored && result.staged) {
              throw new CollectionError(
                'supplier event references an unknown task',
                409,
                'unknown_task',
              );
            }
            if (this.provider.resultDetail && result?.status === 'awaiting_detail')
              await this.fetchResultDetail(event);
          }
          this.store.cursor = page.nextCursor;
          if (this.persistSync && this.store.cursor != null)
            await this.persistSync(this.store.cursor);
          processed += page.events.length;
          if (!page.hasMore || page.nextCursor === cursor) break;
        } catch (error) {
          if (before && typeof this.store.restoreState === 'function')
            this.store.restoreState(before);
          throw error;
        }
      }
      return { cursor: this.store.cursor, processed };
    };
    this.syncLock = this.durableWrites ? this.withLock('supplierWrites', pull) : pull();
    try {
      return await this.syncLock;
    } finally {
      this.syncLock = null;
    }
  }

  resultSyncSince() {
    const times = [...this.store.batches.values()]
      .filter((batch) => ['reserved', 'processing'].includes(batch.status))
      .map((batch) => Date.parse(batch.createdAt))
      .filter(Number.isFinite);
    return Math.min(this.clock(), ...times) - 60_000;
  }

  async fetchResultDetail(event) {
    let detail;
    try {
      detail = await this.provider.resultDetail(event.eventId, {
        taskId: event.taskId,
        instructionId: event.instructionId,
      });
    } catch (error) {
      if (error.status !== 410) throw error;
      detail = { ...event, status: 'expired', result: null };
    }
    return this.ingestEvent(detail, { source: 'detail' });
  }

  async retryFailed(batchId) {
    this.ensureEnabled();
    if (!this.provider.retryEvent)
      throw new CollectionError('supplier does not support retry', 409, 'retry_not_supported');
    return this.withLock(this.durableWrites ? 'supplierWrites' : `retry:${batchId}`, async () => {
      const batch = this.store.getBatch(batchId);
      if (!batch) throw new CollectionError('batch not found', 404);
      const candidates = this.store
        .unitsForBatch(batchId)
        .filter(
          (unit) =>
            unit.status === 'failed' && unit.retryable !== false && (unit.retryCount ?? 0) < 3,
        );
      if (this.durableWrites && this.admit && candidates.length) {
        const failures = await this.admit({
          ...batch,
          promptId: candidates[0].promptId,
          platforms: candidates.map((unit) => unit.platform),
        });
        if (failures?.length)
          throw new CollectionError(
            'collection retry admission could not be verified',
            409,
            'preflight_failed',
          );
      }
      const reserve =
        typeof this.provider.reserve === 'function'
          ? this.provider.reserve(candidates.length)
          : true;
      if (!reserve) {
        for (const unit of candidates)
          this.store.updateUnit(unit.id, {
            status: 'budget_blocked',
            error: 'supplier budget exhausted',
          });
        this.store.updateBatchStatus(batchId);
        await this.flush(batchId);
        return { retried: [], batch: this.store.getBatchView(batchId) };
      }
      const retried = [];
      for (const unit of candidates) {
        const task = [...this.store.tasks.values()].find((row) => row.unitId === unit.id);
        const event = this.store.latestEventForUnit(unit.id);
        try {
          if (this.durableWrites) {
            if (!event || !task) continue;
            const current =
              (await this.provider.resultDetail?.(event.eventId, {
                taskId: task.taskId,
                instructionId: task.instructionId,
              })) ?? event;
            if (current.status !== 'failed' || current.retryable !== true) {
              await this.ingestEvent(current, { source: 'detail' });
              continue;
            }
            await this.provider.checkBudget?.([task.payload]);
            if (this.claimRetry && !(await this.claimRetry(unit))) continue;
            this.store.updateUnit(unit.id, {
              status: 'retry_unknown',
              retryCount: (unit.retryCount ?? 0) + 1,
              retryable: false,
            });
            const response = await this.provider.retryEvent(event.eventId);
            this.store.updateUnit(unit.id, {
              status: 'retrying',
              retryCount: Math.max(response.retryAttempt ?? 0, unit.retryCount),
              error: null,
            });
            retried.push(unit.id);
            continue;
          }
          if (event) await this.provider.retryEvent(event.eventId);
          else if (task) await this.provider.createTask(task.payload);
          else throw new CollectionError('task not found', 404);
          this.store.updateUnit(unit.id, {
            status: 'retrying',
            retryCount: (unit.retryCount ?? 0) + 1,
          });
          retried.push(unit.id);
        } catch (error) {
          if (this.durableWrites && unit.status === 'retry_unknown') {
            this.store.updateUnit(unit.id, {
              status: error.ambiguous ? 'retry_unknown' : 'failed',
              error: error.message,
              retryable: !error.ambiguous && error.code !== 'RETRY_LIMIT_EXCEEDED',
            });
          } else if (this.durableWrites && error.status === 410 && event) {
            await this.ingestEvent(
              { ...event, status: 'expired', result: null },
              { source: 'detail' },
            );
          } else if (
            ['BUDGET_EXHAUSTED', 'QUOTA_INSUFFICIENT', 'DAILY_SUBTASK_LIMIT_EXCEEDED'].includes(
              error.code,
            )
          ) {
            this.store.updateUnit(
              unit.id,
              this.durableWrites
                ? { error: error.message }
                : { status: 'budget_blocked', error: error.message },
            );
          }
        } finally {
          if (typeof this.provider.release === 'function') this.provider.release(1);
        }
      }
      this.store.updateBatchStatus(batchId);
      await this.flush(batchId);
      return { retried, batch: this.store.getBatchView(batchId) };
    });
  }

  status(batchId, organizationId) {
    const batch = this.store.getBatch(batchId);
    if (!batch || batch.organizationId !== organizationId)
      throw new CollectionError('batch not found', 404);
    return this.store.getBatchView(batchId);
  }
}

export class InMemoryCollectionStore {
  constructor() {
    this.batches = new Map();
    this.tasks = new Map();
    this.units = new Map();
    this.events = new Map();
    this.earlyEvents = [];
    this.results = new Map();
    this.outbox = new Map();
    this.cursor = 0;
  }
  snapshotState() {
    const clone = (value) => JSON.parse(JSON.stringify(value));
    return {
      batches: clone([...this.batches.entries()]),
      tasks: clone([...this.tasks.entries()]),
      units: clone([...this.units.entries()]),
      events: clone([...this.events.entries()]),
      earlyEvents: clone(this.earlyEvents),
      results: clone([...this.results.entries()]),
      outbox: clone([...this.outbox.entries()]),
      cursor: this.cursor,
    };
  }
  restoreState(snapshot) {
    this.batches = new Map(snapshot.batches);
    this.tasks = new Map(snapshot.tasks);
    this.units = new Map(snapshot.units);
    this.events = new Map(snapshot.events);
    this.earlyEvents = snapshot.earlyEvents ?? [];
    this.results = new Map(snapshot.results);
    this.outbox = new Map(snapshot.outbox);
    this.cursor = snapshot.cursor ?? 0;
  }
  findBatch(org, key) {
    return (
      [...this.batches.values()].find(
        (row) => row.organizationId === org && row.clientRequestId === key,
      ) ?? null
    );
  }
  insertBatch(row) {
    this.batches.set(row.id, row);
    return row;
  }
  getBatch(id) {
    return this.batches.get(id) ?? null;
  }
  insertUnit(row) {
    this.units.set(row.id, row);
    return row;
  }
  insertTask(row) {
    this.tasks.set(row.id, row);
    return row;
  }
  insertOutbox(row) {
    this.outbox.set(row.id, row);
    return row;
  }
  getTask(id) {
    return this.tasks.get(id);
  }
  getUnit(id) {
    return this.units.get(id);
  }
  findUnitBySlotKey(slotKey) {
    return [...this.units.values()].find((row) => row.slotKey === slotKey) ?? null;
  }
  findTaskByRemoteId(taskId) {
    if (!taskId) return null;
    return [...this.tasks.values()].find((row) => row.taskId === taskId) ?? null;
  }
  findTaskByInstruction(instructionId) {
    if (!instructionId) return null;
    return [...this.tasks.values()].find((row) => row.instructionId === instructionId) ?? null;
  }
  stageEarlyEvent(row) {
    if (!this.earlyEvents.some((existing) => existing.eventId === row.eventId))
      this.earlyEvents.push(row);
  }
  findEvent(org, eventId) {
    return (
      [...this.events.values()].find(
        (row) => row.organizationId === org && row.eventId === eventId,
      ) ?? null
    );
  }
  insertEvent(row) {
    row.versions = row.versions ?? [];
    this.events.set(`${row.organizationId}:${row.eventId}`, row);
    return row;
  }
  insertEventVersion(event, version) {
    const existing = event.versions.find(
      (item) => item.resultHash === version.resultHash && item.returnedAt === version.returnedAt,
    );
    if (existing) return existing;
    const stored = { ...version, id: id(), receivedAt: nowIso() };
    event.versions.push(stored);
    return stored;
  }
  readyOutbox(batchId) {
    return [...this.outbox.values()].filter(
      (row) => row.status === 'ready' && this.tasks.get(row.taskId)?.batchId === batchId,
    );
  }
  claimOutbox(id) {
    const row = this.outbox.get(id);
    if (!row || row.status !== 'ready') return false;
    row.status = 'processing';
    return true;
  }
  completeOutbox(id) {
    this.outbox.get(id).status = 'done';
  }
  failOutbox(id, error) {
    Object.assign(this.outbox.get(id), { status: 'failed', error: error.message });
  }
  acceptTask(id, accepted) {
    Object.assign(this.tasks.get(id), accepted, { status: 'accepted' });
  }
  updateUnit(id, patch) {
    Object.assign(this.units.get(id), patch);
  }
  unitsForBatch(batchId) {
    return [...this.units.values()].filter((row) => row.batchId === batchId);
  }
  latestEventForUnit(unitId) {
    const task = [...this.tasks.values()].find((t) => t.unitId === unitId);
    return task
      ? ([...this.events.values()].filter((e) => (e.taskRef ?? e.taskId) === task.id).at(-1) ??
          null)
      : null;
  }
  projectResult({ unit, event, answer }) {
    const previous = [...this.results.values()].find((row) => row.collectionUnitId === unit.id);
    const result = previous ?? {
      id: id('result'),
      organizationId: unit.organizationId,
      brandId: unit.brandId,
      collectionUnitId: unit.id,
      platform: unit.platform,
      model: unit.platform,
    };
    Object.assign(result, {
      text: answer.text,
      sourceMetadata: answer.sourceMetadata,
      eventId: event.eventId,
      conversationField: answer.field,
      requestedRegion: unit.region ?? null,
      actualRegion: event.actualRegion ?? unit.region ?? null,
      citations: answer.citations,
      createdAt: nowIso(),
    });
    this.results.set(result.id, result);
    return result;
  }
  updateBatchStatus(batchId) {
    const batch = this.batches.get(batchId);
    const units = this.unitsForBatch(batchId);
    const successful = units.filter((u) => u.status === 'succeeded').length;
    const terminal = units.filter((u) =>
      ['succeeded', 'failed', 'budget_blocked'].includes(u.status),
    ).length;
    batch.successful = successful;
    batch.terminal = terminal;
    batch.resultCount = successful;
    batch.settlement = {
      successful,
      terminal,
      planned: units.length,
      complete: terminal === units.length,
    };
    batch.status = terminal === units.length ? (successful ? 'completed' : 'failed') : 'processing';
  }
  getBatchView(batchId) {
    const batch = this.getBatch(batchId);
    const units = this.unitsForBatch(batchId).map((unit) => {
      const result = [...this.results.values()].find((row) => row.collectionUnitId === unit.id);
      return {
        ...unit,
        task: [...this.tasks.values()].find((task) => task.unitId === unit.id),
        result: result
          ? {
              id: result.id,
              text: result.text,
              citations: result.citations ?? [],
              model: result.model,
              requestedRegion: result.requestedRegion ?? null,
              actualRegion: result.actualRegion ?? null,
              createdAt: result.createdAt,
            }
          : null,
      };
    });
    return {
      ...batch,
      units,
      outbox: [...this.outbox.values()].filter((row) =>
        units.some((unit) => unit.task?.id === row.taskId),
      ),
    };
  }
}
