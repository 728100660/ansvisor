import { setTimeout as sleep } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import {
  buildDailySupplierPayload,
  decodeDailyAnswer,
  verifyCallbackSignature,
} from './daily-task.js';

export const TOBESEEN_BASE_URL = 'https://oem.tobeseen.com.cn/geo-api/api/external/v1';

const token = (value) => typeof value === 'string' && /^[\x21-\x7e]+$/u.test(value);
const segment = (value) => {
  if (typeof value !== 'string' || !/^[a-z\d_-]+$/iu.test(value)) {
    throw new ToBeSeenError('INVALID_IDENTIFIER', 400);
  }
  return value;
};
const metadata = (value) =>
  typeof value === 'string' && /^[a-z\d_-]{1,128}$/iu.test(value) ? value : undefined;

export class ToBeSeenError extends Error {
  constructor(code, status = 502, { requestId, retryAfterMs, ambiguous = false } = {}) {
    super(`ToBeSeen API ${code}`);
    this.code = code;
    this.status = status;
    this.requestId = requestId;
    this.retryAfterMs = retryAfterMs;
    this.ambiguous = ambiguous;
  }
}

function retryDelay(header, now) {
  if (!header) return undefined;
  const ms = /^\d+$/u.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

const transient = (error) => error.ambiguous || error.status === 429;
const invalidResponse = () => new ToBeSeenError('INVALID_RESPONSE', 502, { ambiguous: true });
const chinaDate = (timestamp) =>
  new Date(timestamp + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
const canonicalJson = (value) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );

export function normalizeSupplierEvent(event) {
  const body = Object.hasOwn(event, 'result') ? event.result : event;
  const type = event.eventType ?? body?.messageType;
  const status =
    event.resultAvailability === 'EXPIRED'
      ? 'expired'
      : type === 'MONITOR_RESULT'
        ? 'succeeded'
        : type === 'MONITOR_EXCEPTION'
          ? 'failed'
          : 'processing';
  return {
    eventId: event.eventId ?? body?.eventId ?? body?.resultId ?? body?.exceptionId,
    taskId: event.taskId ?? body?.taskId,
    instructionId: event.instructionId ?? body?.instructionId,
    userId: body?.userId,
    question: body?.question,
    model: body?.model,
    method: body?.strategy?.method,
    status,
    scheduledAt: event.scheduledAt ?? body?.scheduledAt,
    returnedAt:
      event.resultTimestamp ?? body?.returnedAt ?? body?.reportedAt ?? event.resultReadyAt,
    actualRegion: body?.strategy?.region ?? null,
    error: metadata(body?.errorCode ?? event.errorCode),
    retryable: body?.retryable === true,
    result: status === 'succeeded' ? body : null,
  };
}

export class ToBeSeenApiProvider {
  #apiKey;

  constructor({
    apiKey,
    baseUrl = TOBESEEN_BASE_URL,
    fetchImpl = globalThis.fetch,
    timeoutMs = 10_000,
    clock = Date.now,
    wait = sleep,
  } = {}) {
    if (baseUrl !== TOBESEEN_BASE_URL || !token(apiKey))
      throw new ToBeSeenError('INVALID_CONFIGURATION', 503);
    this.#apiKey = apiKey;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.clock = clock;
    this.wait = wait;
    this.requiresCallbackEventId = true;
  }

  async #request(path, { query, method = 'GET', body } = {}) {
    const url = new URL(`${TOBESEEN_BASE_URL}${path}`);
    url.search = new URLSearchParams(query);
    const signal = AbortSignal.timeout(this.timeoutMs);
    let response;
    let envelope;
    try {
      response = await this.fetch(url, {
        method,
        redirect: 'manual',
        signal,
        body,
        headers: {
          Authorization: `Bearer ${this.#apiKey}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new ToBeSeenError('UNEXPECTED_REDIRECT');
      }
      envelope = await response.json();
    } catch (error) {
      if (error instanceof ToBeSeenError) throw error;
      if (signal.aborted) throw new ToBeSeenError('TIMEOUT', 504, { ambiguous: true });
      if (!response || !(error instanceof SyntaxError)) {
        throw new ToBeSeenError('NETWORK_ERROR', 502, { ambiguous: true });
      }
    }
    const redact = (value) =>
      typeof value === 'string' && !value.includes(this.#apiKey) ? metadata(value) : undefined;
    const requestId = redact(envelope?.requestId);
    if (!response.ok || envelope?.success === false) {
      const status = response.ok ? 422 : response.status;
      throw new ToBeSeenError(redact(envelope?.error?.code) ?? `HTTP_${status}`, status, {
        requestId,
        retryAfterMs: retryDelay(response.headers.get('retry-after'), this.clock()),
        ambiguous: status >= 500 || status === 408,
      });
    }
    if (envelope?.success !== true || !envelope.data || typeof envelope.data !== 'object')
      throw invalidResponse();
    return { ...envelope.data, requestId };
  }

  async #backoff(error, attempt) {
    const delay = error.retryAfterMs ?? 250 * 2 ** attempt + Math.floor(Math.random() * 250);
    if (delay > 10_000) return false;
    await this.wait(delay);
    return true;
  }

  async #read(path, query) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.#request(path, { query });
      } catch (error) {
        if (attempt === 2 || !transient(error) || !(await this.#backoff(error, attempt)))
          throw error;
      }
    }
  }

  capabilities() {
    return this.#read('/capabilities');
  }
  regions() {
    return this.#read('/regions');
  }
  quota() {
    return this.#read('/quota');
  }
  async taskDetail(taskId) {
    return this.#read(`/monitor-tasks/${segment(taskId)}`);
  }

  async findTask(instructionId, userId) {
    const data = await this.#read('/monitor-tasks', {
      instructionId,
      userId,
      page: 1,
      pageSize: 2,
    });
    if (
      !Array.isArray(data.items) ||
      data.totalCount !== data.items.length ||
      data.items.length > 1
    )
      throw invalidResponse();
    if (data.items.length === 0) return null;
    return this.#accepted(data.items[0], { instructionId, userId }, data.requestId, true);
  }

  reconcileTask(payload) {
    return this.findTask(payload.instructionId, payload.userId);
  }

  buildTask(intent) {
    const userId = `ansvisor-${createHash('sha256').update(intent.organizationId).digest('hex').slice(0, 32)}`;
    return buildDailySupplierPayload({ ...intent, userId });
  }

  decodeCallback(payload) {
    return normalizeSupplierEvent(payload);
  }
  verifyCallback(input) {
    return verifyCallbackSignature(input);
  }
  callbackHeaders(headers) {
    return {
      timestamp: headers['x-geo-timestamp'],
      signature: headers['x-geo-signature'],
      headerEventId: headers['x-geo-event-id'],
    };
  }
  decodeAnswer(result, platform) {
    const answer = decodeDailyAnswer(result, platform);
    const safeLink = (value) => {
      try {
        return ['https:', 'http:'].includes(new URL(value).protocol);
      } catch {
        return false;
      }
    };
    return { ...answer, citations: answer.citations.filter((citation) => safeLink(citation?.url)) };
  }

  eventMatches(event, payload) {
    return (
      (!event.userId || event.userId === payload.userId) &&
      (!event.question || event.question === payload.topics[0].questions[0]) &&
      (!event.model ||
        ['name', 'channel', 'mode'].every(
          (field) => event.model[field] === payload.models[0][field],
        )) &&
      (!event.method || event.method === payload.strategy.method) &&
      (!event.scheduledAt || event.scheduledAt.slice(0, 10) === payload.strategy.startDate)
    );
  }

  #accepted(data, payload, requestId, reconciled = false) {
    if (
      data.instructionId !== payload.instructionId ||
      (reconciled && data.userId !== payload.userId) ||
      !data.taskId ||
      !Number.isInteger(data.version) ||
      !Number.isInteger(data.activeVersion)
    )
      throw invalidResponse();
    return {
      taskId: data.taskId,
      version: data.version,
      activeVersion: data.activeVersion,
      nextRunAt: data.nextRunAt,
      remoteStatus: data.status,
      requestId,
    };
  }

  async createTask(payload, { recover = false } = {}) {
    const body = canonicalJson(payload);
    const frozen = JSON.parse(body);
    const reconcile = () => this.findTask(frozen.instructionId, frozen.userId);
    const post = async () => {
      if (frozen.strategy.startDate !== chinaDate(this.clock()))
        throw new ToBeSeenError('PLAN_DATE_PASSED', 409);
      const data = await this.#request('/monitor-tasks', { method: 'POST', body });
      return this.#accepted(data, frozen, data.requestId);
    };
    // A restored ready row may have already reached the supplier before the prior process died.
    if (recover) {
      const existing = await reconcile();
      if (existing) return existing;
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await post();
      } catch (error) {
        if (!transient(error)) throw error;
        const waited = await this.#backoff(error, attempt);
        try {
          // Every ambiguous write is followed by a lookup. The only allowed replay uses the original request bytes.
          if (waited) {
            const accepted = await reconcile();
            if (accepted) return accepted;
            if (attempt === 0 && frozen.strategy.startDate === chinaDate(this.clock())) continue;
          }
        } catch {
          // An inconclusive read cannot authorize another write.
        }
        throw new ToBeSeenError('CREATE_OUTCOME_UNKNOWN', 502, {
          requestId: error.requestId,
          ambiguous: true,
        });
      }
    }
  }

  async listResults({ taskId, date, page = 1 }) {
    const data = await this.#read('/result-events', { taskId, date, page, pageSize: 100 });
    if (!Array.isArray(data.items)) throw invalidResponse();
    return data;
  }

  async resultDetail(eventId, { taskId, instructionId, date } = {}) {
    const data = await this.#read(
      `/result-events/${segment(eventId)}`,
      Object.fromEntries(
        Object.entries({ taskId, instructionId, date }).filter(([, value]) => value != null),
      ),
    );
    if (data.eventId !== eventId) throw invalidResponse();
    return normalizeSupplierEvent(data);
  }

  async changes(cursor, { sinceMs = this.clock() - 60_000 } = {}) {
    const position = cursor ? { cursor } : { sinceMs };
    const data = await this.#read('/result-events/changes', {
      ...position,
      includeResult: true,
      pageSize: 100,
    });
    if (
      !Array.isArray(data.items) ||
      typeof data.nextCursor !== 'string' ||
      typeof data.hasMore !== 'boolean'
    )
      throw invalidResponse();
    return {
      events: data.items.map(normalizeSupplierEvent),
      nextCursor: data.nextCursor || cursor,
      hasMore: data.hasMore,
    };
  }

  async retryEvent(eventId) {
    try {
      const data = await this.#request(`/result-events/${segment(eventId)}/retry`, {
        method: 'POST',
      });
      if (
        data.eventId !== eventId ||
        data.status !== 'PROCESSING' ||
        !Number.isInteger(data.retryAttempt)
      )
        throw invalidResponse();
      return data;
    } catch (error) {
      if (!error.ambiguous && error.code !== 'EVENT_RETRY_IN_PROGRESS') throw error;
      try {
        if (await this.#backoff(error, 0)) {
          const event = await this.resultDetail(eventId);
          if (event.status === 'processing') return { eventId, status: 'PROCESSING' };
        }
      } catch {
        // The retry endpoint has no documented idempotency key.
      }
      throw new ToBeSeenError('RETRY_OUTCOME_UNKNOWN', 502, {
        requestId: error.requestId,
        ambiguous: true,
      });
    }
  }

  async checkBudget(payloads) {
    const quota = await this.quota();
    const pc = quota.dailySubtaskUsage?.pc;
    if (
      quota.dailySubtaskUsage?.date !== chinaDate(this.clock()) ||
      !pc ||
      !['LIMITED', 'POSTPAID', 'UNLIMITED'].includes(quota.mode)
    )
      throw invalidResponse();
    const counts = new Map();
    for (const payload of payloads) {
      const name = payload.models[0].name;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const hasCapacity = (usage, count) =>
      Number.isInteger(usage?.remaining) && usage.remaining >= count;
    if (pc.unlimited !== true && !hasCapacity(pc, payloads.length))
      throw new ToBeSeenError('DAILY_SUBTASK_LIMIT_EXCEEDED', 409);
    let estimatedCost = 0;
    const discount = quota.discountPercent ?? 100;
    if (!Number.isInteger(discount) || discount < 1 || discount > 100) throw invalidResponse();
    for (const [platform, count] of counts) {
      const usage = pc.platforms?.[platform];
      if (usage?.limit !== null && !hasCapacity(usage, count))
        throw new ToBeSeenError('DAILY_SUBTASK_LIMIT_EXCEEDED', 409);
      if (quota.mode !== 'LIMITED') continue;
      const base = quota.policy?.models?.[platform]?.baseQuota ?? quota.policy?.baseQuota;
      if (!Number.isInteger(base) || base < 0) throw invalidResponse();
      const screenshot = quota.policy?.screenshotAddon ?? 0;
      if (!Number.isInteger(screenshot) || screenshot < 0) throw invalidResponse();
      estimatedCost += Math.ceil(((base + screenshot) * discount) / 100) * count;
    }
    if (
      quota.mode === 'LIMITED' &&
      (!Number.isInteger(quota.availableQuota) || quota.availableQuota < estimatedCost)
    ) {
      throw new ToBeSeenError('QUOTA_INSUFFICIENT', 409);
    }
  }

  async preflightCreate(payloads) {
    const capabilities = await this.capabilities();
    for (const payload of payloads) {
      const model = payload.models[0];
      const platform = capabilities.platforms?.find((item) => item.name === model.name);
      const executor = platform?.executors?.find((item) => item.method === 'RPA');
      if (!executor?.channels?.includes('WEB') || !executor?.modes?.includes('FAST')) {
        throw new ToBeSeenError('CAPABILITY_NOT_SUPPORTED', 409);
      }
      const region = payload.strategy.region?.[0];
      if (
        region &&
        (capabilities.executionCapabilities?.allowRegionSelection !== true ||
          !capabilities.regions?.includes(region))
      ) {
        throw new ToBeSeenError('REGION_NOT_SUPPORTED', 409);
      }
    }
    await this.checkBudget(payloads);
  }
}
