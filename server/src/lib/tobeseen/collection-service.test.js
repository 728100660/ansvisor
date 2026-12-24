import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CollectionError,
  CollectionService,
  InMemoryCollectionStore,
  LocalToBeSeenProvider,
  extractConversation,
  validateChineseQuestion,
  verifyCallbackSignature,
} from './collection-service.js';

const org = 'org-a';
const brand = 'brand-a';
const sign = (body, timestamp, secret) =>
  crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

function setup({ enabled = true, budget = Infinity } = {}) {
  const provider = new LocalToBeSeenProvider({ budget });
  const service = new CollectionService({
    provider,
    store: new InMemoryCollectionStore(),
    enabled,
    callbackSecret: 'secret',
  });
  return { provider, service };
}

async function batch(service, request = {}) {
  return service.createBatch({
    organizationId: org,
    brandId: brand,
    clientRequestId: 'request-1',
    question: '有哪些适合家庭使用的咖啡机？',
    platforms: ['doubao-web'],
    ...request,
  });
}

describe('ToBeSeen local collection lifecycle', () => {
  it('is disabled by default and rejects non-Chinese questions', async () => {
    await expect(batch(setup({ enabled: false }).service)).rejects.toMatchObject({
      code: 'collection_disabled',
    });
    expect(() => validateChineseQuestion('coffee makers')).toThrow('Chinese');
    expect(() => validateChineseQuestion('中文 coffee')).not.toThrow();
  });

  it('reserves one DAILY unit per platform and is idempotent', async () => {
    const { service } = setup();
    const input = {
      platforms: [
        'doubao-web',
        'deepseek-web',
        'kimi-web',
        'qianwen-web',
        'yuanbao-web',
        'wenxin-web',
      ],
    };
    const first = await batch(service, input);
    const second = await batch(service, input);
    expect(second.id).toBe(first.id);
    expect(service.store.unitsForBatch(first.id)).toHaveLength(6);
    await expect(batch(service, { question: '换一个中文问题', ...input })).rejects.toMatchObject({
      code: 'idempotency_conflict',
    });
  });

  it('keeps each UTC tracking round idempotent across Shanghai midnight', async () => {
    const { service } = setup();
    let time = Date.parse('2026-12-24T15:59:00Z');
    service.clock = () => time;
    const input = {
      organizationId: org,
      brandId: brand,
      promptId: 'p1',
      clientRequestId: 'round-0',
      question: '咖啡机怎么样？',
      platforms: ['doubao-web'],
    };
    const first = await service.createBatch(input, { day: '2026-12-24', ordinal: 0 });
    time = Date.parse('2026-12-24T16:01:00Z');
    expect((await service.createBatch(input, { day: '2026-12-24', ordinal: 0 })).id).toBe(first.id);
    await expect(
      service.createBatch(
        { ...input, clientRequestId: 'other' },
        { day: '2026-12-24', ordinal: 0 },
      ),
    ).rejects.toMatchObject({ code: 'daily_duplicate' });
    const second = await service.createBatch(
      { ...input, clientRequestId: 'round-1' },
      { day: '2026-12-24', ordinal: 1 },
    );
    expect(service.store.unitsForBatch(second.id)[0]).toMatchObject({
      slotDay: '2026-12-24',
      ordinal: 1,
    });
    expect(service.store.unitsForBatch(first.id)[0].slotKey).not.toBe(
      service.store.unitsForBatch(second.id)[0].slotKey,
    );
  });

  it('handles callback and pull duplicates with content precedence and exact projection', async () => {
    const { service, provider } = setup();
    const created = await batch(service);
    await service.dispatchBatch(created.id);
    const unit = service.store.unitsForBatch(created.id)[0];
    const task = [...service.store.tasks.values()].find((row) => row.unitId === unit.id);
    const event = provider.emitResult(task.taskId, {
      conversation: { content: '规范回答', answer: '备用回答' },
    });
    const raw = JSON.stringify(event);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const first = await service.callback({
      rawBody: raw,
      timestamp,
      signature: sign(raw, timestamp, 'secret'),
      payload: event,
    });
    expect(first.result.text).toBe('规范回答');
    expect(first.result.model).toBe('doubao-web');
    expect(first.result.sourceMetadata.supplierPlatform).toBe('DOUBAO');
    const duplicate = await service.callback({
      rawBody: raw,
      timestamp,
      signature: sign(raw, timestamp, 'secret'),
      payload: event,
    });
    expect(duplicate.duplicate).toBe(true);
    await service.sync();
    expect(service.store.results.size).toBe(1);
    expect(service.status(created.id, org).status).toBe('completed');
  });

  it('keeps failed units and retries only those units, then accepts success', async () => {
    const { service, provider } = setup();
    const created = await batch(service);
    await service.dispatchBatch(created.id);
    const unit = service.store.unitsForBatch(created.id)[0];
    const task = [...service.store.tasks.values()].find((row) => row.unitId === unit.id);
    const failed = provider.emitResult(
      task.taskId,
      { reason: 'temporary' },
      { status: 'MONITOR_EXCEPTION' },
    );
    await service.ingestEvent(failed);
    expect(service.status(created.id, org).status).toBe('failed');
    const retried = await service.retryFailed(created.id);
    expect(retried.retried).toEqual([unit.id]);
    const success = provider.emitResult(
      task.taskId,
      { conversation: { answer: '补回结果' } },
      { eventId: failed.eventId },
    );
    await service.ingestEvent(success);
    expect(service.status(created.id, org).units[0]).toMatchObject({
      status: 'succeeded',
      error: null,
    });
    expect(service.status(created.id, org).units[0].result).toMatchObject({
      text: '补回结果',
      citations: [],
    });
  });

  it('does not dispatch when the supplier budget is exhausted and isolates organizations', async () => {
    const { service, provider } = setup({ budget: 0 });
    const created = await batch(service, { platforms: ['doubao-web', 'kimi-web'] });
    const view = await service.dispatchBatch(created.id);
    expect(view.units.every((unit) => unit.status === 'budget_blocked')).toBe(true);
    expect(provider.calls).toHaveLength(0);
    expect(() => service.status(created.id, 'org-b')).toThrow(CollectionError);
  });

  it('claims a batch once when dispatch is concurrent and replays instruction ids', async () => {
    const { service, provider } = setup();
    const created = await batch(service, { platforms: ['doubao-web', 'kimi-web'] });
    await Promise.all([service.dispatchBatch(created.id), service.dispatchBatch(created.id)]);
    expect(provider.calls.filter((call) => call.operation === 'create')).toHaveLength(2);
    expect(new Set([...provider.tasks.values()].map((task) => task.instructionId)).size).toBe(2);
    await service.dispatchBatch(created.id);
    expect(provider.calls.filter((call) => call.operation === 'create')).toHaveLength(2);
  });

  it('does not let an older event overwrite a newer successful version', async () => {
    const { service, provider } = setup();
    const created = await batch(service);
    await service.dispatchBatch(created.id);
    const unit = service.store.unitsForBatch(created.id)[0];
    const task = [...service.store.tasks.values()].find((row) => row.unitId === unit.id);
    await service.ingestEvent(
      provider.emitResult(
        task.taskId,
        { reason: 'temporary' },
        {
          eventId: 'event-versioned',
          status: 'MONITOR_EXCEPTION',
          returnedAt: '2026-12-22T02:00:00.000Z',
        },
      ),
    );
    await service.ingestEvent(
      provider.emitResult(
        task.taskId,
        { conversation: { content: 'newer' } },
        {
          eventId: 'event-versioned',
          returnedAt: '2026-12-22T03:00:00.000Z',
        },
      ),
    );
    await service.ingestEvent(
      provider.emitResult(
        task.taskId,
        { reason: 'old failure' },
        {
          eventId: 'event-versioned',
          status: 'MONITOR_EXCEPTION',
          returnedAt: '2026-12-22T01:00:00.000Z',
        },
      ),
    );
    expect(service.status(created.id, org).status).toBe('completed');
    expect([...service.store.results.values()][0].text).toBe('newer');
  });

  it('stages an authenticated callback for an unknown task', async () => {
    const { service } = setup();
    const raw = JSON.stringify({ eventId: 'missing', taskId: 'missing', status: 'MONITOR_RESULT' });
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const result = await service.callback({
      rawBody: Buffer.from(raw),
      timestamp,
      signature: sign(raw, timestamp, 'secret'),
      payload: undefined,
    });
    expect(result).toMatchObject({ ignored: true, staged: true });
    expect(service.store.earlyEvents).toHaveLength(1);
  });

  it('keeps the pull cursor and event available when event persistence fails', async () => {
    const provider = new LocalToBeSeenProvider();
    const store = new InMemoryCollectionStore();
    let failures = 1;
    const service = new CollectionService({
      provider,
      store,
      enabled: true,
      persistEvent: async () => {
        if (failures) {
          failures -= 1;
          throw new Error('temporary database failure');
        }
      },
    });
    const created = await batch(service);
    await service.dispatchBatch(created.id);
    const task = [...store.tasks.values()][0];
    provider.emitResult(task.taskId, { conversation: { content: '可重试结果' } });
    await expect(service.sync()).rejects.toThrow('temporary database failure');
    expect(store.cursor).toBe(0);
    expect(store.events.size).toBe(0);
    await expect(service.sync()).resolves.toMatchObject({ cursor: 1, processed: 1 });
    expect(store.events.size).toBe(1);
  });

  it('reuses a persisted batch after a service restart without creating another supplier task', async () => {
    const provider = new LocalToBeSeenProvider();
    const store = new InMemoryCollectionStore();
    const first = new CollectionService({ provider, store, enabled: true });
    const created = await batch(first, { clientRequestId: 'restart-request' });
    await first.dispatchBatch(created.id);
    const calls = provider.calls.length;
    const restarted = new CollectionService({ provider, store, enabled: true });
    const replayed = await batch(restarted, { clientRequestId: 'restart-request' });
    expect(replayed.id).toBe(created.id);
    await restarted.dispatchReady();
    expect(provider.calls.length).toBe(calls);
    expect(restarted.status(created.id, org).units).toHaveLength(1);
  });

  it('rolls back a batch and its ready intent when snapshot persistence fails', async () => {
    const provider = new LocalToBeSeenProvider();
    const store = new InMemoryCollectionStore();
    const service = new CollectionService({
      provider,
      store,
      enabled: true,
      persist: async () => {
        throw new Error('snapshot unavailable');
      },
    });
    await expect(batch(service)).rejects.toThrow('snapshot unavailable');
    expect(store.batches.size).toBe(0);
    expect(store.outbox.size).toBe(0);
    expect(provider.calls).toHaveLength(0);
  });

  it('replays a result after projection failure without creating a second result', async () => {
    const provider = new LocalToBeSeenProvider();
    const store = new InMemoryCollectionStore();
    let failProjection = true;
    const service = new CollectionService({
      provider,
      store,
      enabled: true,
      persistResult: async () => {
        if (failProjection) {
          failProjection = false;
          throw new Error('result projection unavailable');
        }
      },
    });
    const created = await batch(service);
    await service.dispatchBatch(created.id);
    const task = [...store.tasks.values()][0];
    provider.emitResult(task.taskId, { conversation: { content: '可重放结果' } });
    await expect(service.sync()).rejects.toThrow('result projection unavailable');
    expect(store.cursor).toBe(0);
    await service.sync();
    expect(store.cursor).toBe(1);
    expect(store.results.size).toBe(1);
  });
});

describe('ToBeSeen payload helpers', () => {
  it('prefers content and falls back to answer', () => {
    expect(extractConversation({ conversation: { content: '  ', answer: 'answer' } })).toEqual({
      text: 'answer',
      field: 'conversation.answer',
    });
    expect(extractConversation({ conversation: { content: 'content', answer: 'answer' } })).toEqual(
      { text: 'content', field: 'conversation.content' },
    );
  });

  it('verifies timestamped callback signatures', () => {
    const body = '{}';
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = sign(body, timestamp, 'secret');
    expect(verifyCallbackSignature({ rawBody: body, timestamp, signature, secret: 'secret' })).toBe(
      true,
    );
    expect(
      verifyCallbackSignature({ rawBody: body, timestamp, signature: 'bad', secret: 'secret' }),
    ).toBe(false);
  });
});
