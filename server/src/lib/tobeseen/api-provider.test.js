import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOBESEEN_BASE_URL, ToBeSeenApiProvider } from './api-provider.js';
import { CollectionService } from './collection-service.js';

const key = 'mock-provider-key';
const clock = () => Date.parse('2026-12-23T04:00:00Z');
const date = '2026-12-23';
const ok = (data) => ({ success: true, requestId: 'req_mock', data });
const fail = (code) => ({ success: false, requestId: 'req_error', error: { code, message: key } });
const accepted = {
  taskId: 'gmt_mock',
  instructionId: 'ins_mock',
  userId: 'user_mock',
  status: 'ACTIVE',
  version: 1,
  activeVersion: 1,
  nextRunAt: null,
};
const result = {
  messageType: 'MONITOR_RESULT',
  resultId: 'evt_mock',
  taskId: accepted.taskId,
  userId: accepted.userId,
  model: { name: 'DOUBAO', channel: 'WEB', mode: 'FAST' },
  strategy: { method: 'RPA', region: '440300' },
  returnedAt: `${date}T12:05:00+08:00`,
  conversation: { content: 'answer', references: [{ url: 'https://example.test' }] },
};
const item = {
  taskId: accepted.taskId,
  eventId: 'evt_mock',
  instructionId: accepted.instructionId,
  status: 'CALLBACK_FAILED',
  eventType: 'MONITOR_RESULT',
  result,
};
const capabilities = {
  platforms: [
    { name: 'DOUBAO', executors: [{ method: 'RPA', channels: ['WEB'], modes: ['FAST'] }] },
  ],
  executionCapabilities: { allowRegionSelection: true },
  regions: ['440300'],
};
const quota = {
  mode: 'LIMITED',
  availableQuota: 150,
  discountPercent: 100,
  policy: { baseQuota: 150 },
  dailySubtaskUsage: {
    date,
    pc: { remaining: 2, platforms: { DOUBAO: { limit: 1, remaining: 1 } } },
  },
};

let server;
let provider;
let requests;
let responses;
let base;
let wait;

beforeEach(async () => {
  requests = [];
  responses = [];
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, method: req.method, headers: req.headers, body });
    const next = responses.shift();
    if (!next) {
      res.writeHead(500).end();
      return;
    }
    if (next.hang) return;
    res.writeHead(next.status ?? 200, { 'Content-Type': 'application/json', ...next.headers });
    res.end(next.raw ?? JSON.stringify(next.body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = new URL(TOBESEEN_BASE_URL);
  wait = vi.fn(async () => {});
  provider = new ToBeSeenApiProvider({
    apiKey: key,
    clock,
    wait,
    timeoutMs: 2500,
    fetchImpl: (url, options) => {
      if (url.origin !== base.origin || !url.pathname.startsWith(`${base.pathname}/`))
        throw new Error('unexpected mock destination');
      return fetch(
        `http://127.0.0.1:${server.address().port}${url.pathname}${url.search}`,
        options,
      );
    },
  });
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const queued = (body, status) => responses.push({ body: ok(body), status });
const path = (request) => new URL(request.url, base.origin);
const payload = () => ({
  ...provider.buildTask({
    organizationId: 'org',
    instructionId: 'ins_mock',
    submittedAt: clock(),
    planDate: date,
    platform: 'doubao-web',
    region: '440300',
    question: '如何选咖啡机？',
  }),
  userId: 'user_mock',
});

describe('ToBeSeen HTTP adapter', () => {
  it('uses Bearer auth on documented endpoints and sends the one-day Web RPA payload', async () => {
    queued(capabilities);
    queued({ regions: [{ code: '440300', name: 'Shenzhen' }] });
    queued(quota);
    queued(accepted, 201);
    queued(accepted, 200);
    queued(accepted);
    queued({ totalCount: 1, items: [accepted] });
    expect(await provider.capabilities()).toMatchObject(capabilities);
    expect(await provider.regions()).toMatchObject({ regions: [{ code: '440300' }] });
    expect(await provider.quota()).toMatchObject(quota);
    expect(await provider.createTask(payload())).toMatchObject({
      taskId: accepted.taskId,
      version: 1,
      activeVersion: 1,
      requestId: 'req_mock',
    });
    expect(await provider.createTask(payload())).toMatchObject({ taskId: accepted.taskId });
    expect(await provider.taskDetail(accepted.taskId)).toMatchObject(accepted);
    expect(await provider.findTask(accepted.instructionId, accepted.userId)).toMatchObject({
      taskId: accepted.taskId,
    });
    expect(
      requests.map((req) => [req.method, path(req).pathname.slice(base.pathname.length)]),
    ).toEqual([
      ['GET', '/capabilities'],
      ['GET', '/regions'],
      ['GET', '/quota'],
      ['POST', '/monitor-tasks'],
      ['POST', '/monitor-tasks'],
      ['GET', '/monitor-tasks/gmt_mock'],
      ['GET', '/monitor-tasks'],
    ]);
    expect(requests.every((req) => req.headers.authorization === `Bearer ${key}`)).toBe(true);
    expect(requests[3].headers).toMatchObject({
      'content-type': 'application/json',
      accept: 'application/json',
    });
    expect(requests[3].headers).not.toHaveProperty('idempotency-key');
    expect(JSON.parse(requests[3].body)).toEqual({
      userId: 'user_mock',
      instructionId: 'ins_mock',
      sentAt: `${date}T12:00:00+08:00`,
      analysisEnabled: false,
      models: [{ name: 'DOUBAO', channel: 'WEB', mode: 'FAST' }],
      strategy: {
        method: 'RPA',
        cycle: 'DAILY',
        startDate: date,
        endDate: date,
        region: ['440300'],
      },
      topics: [{ name: 'Ansvisor', questions: ['如何选咖啡机？'] }],
    });
  });

  it('checks account capability, region and point/daily quotas before writes', async () => {
    queued(capabilities);
    queued(quota);
    await expect(provider.preflightCreate([payload()])).resolves.toBeUndefined();
    queued(capabilities);
    await expect(
      provider.preflightCreate([{ ...payload(), strategy: { region: ['110000'] } }]),
    ).rejects.toMatchObject({ code: 'REGION_NOT_SUPPORTED' });
    queued({ platforms: [] });
    await expect(provider.preflightCreate([payload()])).rejects.toMatchObject({
      code: 'CAPABILITY_NOT_SUPPORTED',
    });
    queued({ ...quota, availableQuota: 149 });
    await expect(provider.checkBudget([payload()])).rejects.toMatchObject({
      code: 'QUOTA_INSUFFICIENT',
    });
    queued(quota);
    await expect(provider.checkBudget([payload(), payload()])).rejects.toMatchObject({
      code: 'DAILY_SUBTASK_LIMIT_EXCEEDED',
    });
    expect(requests.every((req) => req.method === 'GET')).toBe(true);
  });

  it('reads scheduled lists, detail and opaque cursor pages and retries an event by its existing ID', async () => {
    queued({ items: [{ eventId: 'evt_mock', status: 'CALLBACK_FAILED' }] });
    queued(item);
    queued({ items: [item], nextCursor: 'opaque+/=', hasMore: true });
    queued({ items: [], nextCursor: 'opaque+/=', hasMore: false });
    queued({ eventId: 'evt_mock', status: 'PROCESSING', retryAttempt: 1, remainingRetries: 2 });
    expect(await provider.listResults({ taskId: 'gmt_mock', date })).toMatchObject({
      items: [{ eventId: 'evt_mock' }],
    });
    expect(
      await provider.resultDetail('evt_mock', {
        taskId: 'gmt_mock',
        date,
        instructionId: 'ins_mock',
      }),
    ).toMatchObject({ status: 'succeeded', actualRegion: '440300', result });
    expect(await provider.changes(null, { sinceMs: 42 })).toMatchObject({
      nextCursor: 'opaque+/=',
      hasMore: true,
    });
    expect(await provider.changes('opaque+/=')).toEqual({
      events: [],
      nextCursor: 'opaque+/=',
      hasMore: false,
    });
    expect(await provider.retryEvent('evt_mock')).toMatchObject({
      retryAttempt: 1,
      remainingRetries: 2,
    });
    expect(Object.fromEntries(path(requests[0]).searchParams)).toEqual({
      taskId: 'gmt_mock',
      date,
      page: '1',
      pageSize: '100',
    });
    expect(Object.fromEntries(path(requests[1]).searchParams)).toEqual({
      taskId: 'gmt_mock',
      instructionId: 'ins_mock',
      date,
    });
    expect(Object.fromEntries(path(requests[2]).searchParams)).toEqual({
      sinceMs: '42',
      includeResult: 'true',
      pageSize: '100',
    });
    expect(Object.fromEntries(path(requests[3]).searchParams)).toEqual({
      cursor: 'opaque+/=',
      includeResult: 'true',
      pageSize: '100',
    });
    expect(requests[4]).toMatchObject({
      url: `${base.pathname}/result-events/evt_mock/retry`,
      method: 'POST',
      body: '',
    });
  });

  it('reconciles an accepted-but-timed-out create and never sends a second POST', async () => {
    provider.timeoutMs = 650;
    responses.push({ hang: true });
    queued({ totalCount: 1, items: [accepted] });
    await expect(provider.createTask(payload())).resolves.toMatchObject({
      taskId: accepted.taskId,
    });
    expect(requests.map((req) => req.method)).toEqual(['POST', 'GET']);
    expect(Object.fromEntries(path(requests[1]).searchParams)).toMatchObject({
      instructionId: 'ins_mock',
      userId: 'user_mock',
    });
  });

  it('replays exactly the same bytes only after a conclusive empty lookup', async () => {
    responses.push({ status: 503, body: fail('INTERNAL_ERROR') });
    queued({ totalCount: 0, items: [] });
    queued(accepted, 200);
    await expect(provider.createTask(payload())).resolves.toMatchObject({
      taskId: accepted.taskId,
    });
    expect(requests.map((req) => req.method)).toEqual(['POST', 'GET', 'POST']);
    expect(requests[2].body).toBe(requests[0].body);
  });

  it('blocks a replay on an inconclusive lookup or a changed Shanghai date', async () => {
    responses.push(
      { status: 500, body: fail('INTERNAL_ERROR') },
      { status: 403, body: fail('IP_NOT_ALLOWED') },
    );
    await expect(provider.createTask(payload())).rejects.toMatchObject({
      code: 'CREATE_OUTCOME_UNKNOWN',
      ambiguous: true,
    });
    provider.clock = vi
      .fn()
      .mockReturnValueOnce(clock())
      .mockReturnValueOnce(clock())
      .mockReturnValue(clock() + 86_400_000);
    responses.push({ status: 500, body: fail('INTERNAL_ERROR') });
    queued({ totalCount: 0, items: [] });
    await expect(provider.createTask(payload())).rejects.toMatchObject({
      code: 'CREATE_OUTCOME_UNKNOWN',
    });
    expect(requests.map((req) => req.method)).toEqual(['POST', 'GET', 'POST', 'GET']);
  });

  it('queries a timed-out retry and never automatically repeats an event POST', async () => {
    provider.timeoutMs = 650;
    responses.push({ hang: true });
    queued({ ...item, status: 'PROCESSING', eventType: null, result: null });
    await expect(provider.retryEvent('evt_mock')).resolves.toMatchObject({ status: 'PROCESSING' });
    responses.push({ status: 409, body: fail('EVENT_RETRY_IN_PROGRESS') });
    queued(item);
    await expect(provider.retryEvent('evt_mock')).rejects.toMatchObject({
      code: 'RETRY_OUTCOME_UNKNOWN',
    });
    expect(requests.map((req) => req.method)).toEqual(['POST', 'GET', 'POST', 'GET']);
  });

  it('redacts error bodies, respects Retry-After and rejects redirects, unsafe path IDs and terminal errors', async () => {
    responses.push(
      { status: 401, body: fail('INVALID_API_KEY') },
      { status: 429, headers: { 'Retry-After': '2' }, body: fail('TOO_MANY_REQUESTS') },
    );
    queued(capabilities);
    responses.push(
      { status: 302, headers: { Location: 'https://untrusted.example/path' } },
      { status: 409, body: fail('INSTRUCTION_CONFLICT') },
      { status: 410, body: fail('RESULT_EXPIRED') },
      { status: 409, body: fail('RETRY_LIMIT_EXCEEDED') },
    );
    await expect(provider.capabilities()).rejects.toMatchObject({
      code: 'INVALID_API_KEY',
      message: 'ToBeSeen API INVALID_API_KEY',
      requestId: 'req_error',
    });
    await expect(provider.capabilities()).resolves.toMatchObject(capabilities);
    expect(wait).toHaveBeenCalledWith(2000);
    await expect(provider.quota()).rejects.toMatchObject({ code: 'UNEXPECTED_REDIRECT' });
    await expect(provider.createTask(payload())).rejects.toMatchObject({
      code: 'INSTRUCTION_CONFLICT',
    });
    await expect(provider.resultDetail('evt_mock')).rejects.toMatchObject({
      code: 'RESULT_EXPIRED',
      status: 410,
    });
    await expect(provider.retryEvent('evt_mock')).rejects.toMatchObject({
      code: 'RETRY_LIMIT_EXCEEDED',
    });
    await expect(provider.taskDetail('../quota')).rejects.toMatchObject({
      code: 'INVALID_IDENTIFIER',
    });
    expect(requests).toHaveLength(7);
  });

  it('projects a signed exception callback and a polled same-ID replacement through the service', async () => {
    const secret = 'independent-mock-secret';
    const callbackUrl = 'https://collector.example/callbacks/tobeseen/mock';
    const service = new CollectionService({
      provider,
      enabled: true,
      durableWrites: true,
      clock,
      callbackSecret: secret,
      callbackUrl,
    });
    const input = {
      organizationId: 'org',
      brandId: 'brand',
      clientRequestId: 'test',
      question: '测试问题',
      platforms: ['doubao-web'],
      callbackUrl: 'https://caller.example/ignored',
      region: '440300',
    };
    const batch = await service.createBatch(input);
    const task = service.store.tasks.values().next().value;
    queued(capabilities);
    queued(quota);
    queued({ ...accepted, instructionId: task.instructionId }, 201);
    await service.dispatchBatch(batch.id);
    expect(JSON.parse(requests[2].body)).toMatchObject({ callbackUrl });
    const exception = {
      ...result,
      userId: task.payload.userId,
      messageType: 'MONITOR_EXCEPTION',
      resultId: undefined,
      exceptionId: 'evt_mock',
      errorCode: 'TEMP_FAIL',
      retryable: true,
      returnedAt: undefined,
      reportedAt: `${date}T12:01:00+08:00`,
    };
    const rawBody = Buffer.from(JSON.stringify(exception));
    const timestamp = String(clock() / 1000);
    const signature = createHmac('sha256', secret)
      .update(`${timestamp}.`)
      .update(rawBody)
      .digest('hex');
    await expect(service.callback({ rawBody, timestamp, signature })).rejects.toMatchObject({
      code: 'event_id_mismatch',
    });
    await expect(
      service.callback({ rawBody, timestamp, signature, headerEventId: 'evt_mock' }),
    ).resolves.toMatchObject({ status: 'failed' });
    const recovered = {
      ...item,
      instructionId: task.instructionId,
      result: {
        ...result,
        userId: task.payload.userId,
        conversation: {
          content: ' ',
          answer: 'replacement',
          references: [{ url: 'https://example.test' }],
        },
      },
    };
    queued({ items: [recovered], nextCursor: 'opaque+/=', hasMore: false });
    await expect(service.sync()).resolves.toMatchObject({ processed: 1, cursor: 'opaque+/=' });
    expect(service.status(batch.id, 'org').units[0]).toMatchObject({
      status: 'succeeded',
      actualRegion: '440300',
      result: { text: 'replacement', citations: [{ url: 'https://example.test' }] },
    });
  });
});
