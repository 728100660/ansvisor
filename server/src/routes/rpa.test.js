import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CollectionService,
  InMemoryCollectionStore,
  LocalToBeSeenProvider,
} from '../lib/tobeseen/collection-service.js';

const state = vi.hoisted(() => ({ service: null }));
const accessState = vi.hoisted(() => ({
  profileOrganization: 'org-1',
  brandOrganization: 'org-1',
  brandError: null,
  roleError: null,
  prompt: null,
  role: 'manager',
}));
vi.mock('../lib/access.js', () => ({
  MANAGER_ROLES: ['admin', 'manager'],
  brandAccessOf: async () => ({
    orgId: accessState.profileOrganization,
    role: accessState.role,
    all: true,
    brandIds: new Set(),
  }),
  assertBrandAccess: async () => {
    if (accessState.brandError) throw accessState.brandError;
    if (accessState.brandOrganization !== accessState.profileOrganization) {
      throw Object.assign(new Error("This brand isn't in your workspace"), {
        status: 403,
        code: 'not_in_workspace',
      });
    }
    return { orgId: accessState.profileOrganization };
  },
  assertRole: async () => {
    if (accessState.roleError) throw accessState.roleError;
    if (!['admin', 'manager'].includes(accessState.role)) {
      throw Object.assign(
        new Error('Only admins and managers can start or retry paid collection.'),
        { status: 403, code: 'forbidden' },
      );
    }
  },
  assertPromptAccess: async () => [accessState.prompt ?? { prompt_sets: { brand_id: 'brand-1' } }],
}));
vi.mock('../lib/tobeseen/runtime.js', () => ({
  collectionService: {
    status: (...args) => state.service.status(...args),
    createBatch: (...args) => state.service.createBatch(...args),
    dispatchBatch: (...args) => state.service.dispatchBatch(...args),
    retryFailed: (...args) => state.service.retryFailed(...args),
  },
}));

const { default: rpaRouter } = await import('./rpa.js');

describe('RPA batch status route', () => {
  let server;

  afterEach(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    server = null;
    state.service = null;
    accessState.brandError = null;
    accessState.roleError = null;
    accessState.prompt = null;
    accessState.role = 'manager';
    accessState.profileOrganization = 'org-1';
    accessState.brandOrganization = 'org-1';
  });

  it('returns answer and citations while enforcing the batch organization boundary', async () => {
    const provider = new LocalToBeSeenProvider();
    const service = new CollectionService({
      provider,
      store: new InMemoryCollectionStore(),
      enabled: true,
    });
    state.service = service;
    const batch = await service.createBatch({
      organizationId: 'org-1',
      brandId: 'brand-1',
      clientRequestId: 'http-status-1',
      question: '有哪些适合家庭使用的咖啡机？',
      platforms: ['doubao-web', 'kimi-web', 'yuanbao-web'],
    });
    await service.dispatchBatch(batch.id);
    const units = service.store.unitsForBatch(batch.id);
    for (const [index, unit] of units.entries()) {
      const task = [...service.store.tasks.values()].find((row) => row.unitId === unit.id);
      const failed = provider.emitResult(
        task.taskId,
        { reason: 'temporary' },
        { status: index === 0 ? 'MONITOR_EXCEPTION' : 'MONITOR_RESULT' },
      );
      if (index === 0) {
        await service.ingestEvent(failed);
        await service.retryFailed(batch.id);
        await service.ingestEvent(
          provider.emitResult(
            task.taskId,
            {
              conversation: { content: 'HTTP 可读答案' },
              references: [{ url: `https://example.test/source-${index}` }],
            },
            { eventId: failed.eventId },
          ),
        );
      } else {
        await service.ingestEvent(
          provider.emitResult(
            task.taskId,
            {
              conversation: { content: `HTTP 可读答案 ${index}` },
              references: [{ url: `https://example.test/source-${index}` }],
            },
            { eventId: failed.eventId },
          ),
        );
      }
    }
    const app = express();
    app.use((req, _res, next) => {
      req.user = {
        id: 'user-1',
        aud: 'authenticated',
        app_metadata: { provider: 'email' },
        user_metadata: { organization_id: 'org-2' },
      };
      next();
    });
    app.use('/rpa', rpaRouter);
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    accessState.profileOrganization = 'org-1';
    const response = await fetch(`${baseUrl}/rpa/batches/${batch.id}`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.units).toHaveLength(3);
    expect(body.units.every((unit) => unit.result?.text?.trim())).toBe(true);
    expect(body.units.every((unit) => unit.result?.citations?.length === 1)).toBe(true);
    expect(body.units[0]).toMatchObject({ status: 'succeeded', error: null });
    expect(provider.calls.filter((call) => call.operation === 'retry')).toHaveLength(1);

    accessState.profileOrganization = 'org-2';
    const forbidden = await fetch(`${baseUrl}/rpa/batches/${batch.id}`);
    expect(forbidden.status).toBe(404);
  });

  it('requires a writable role and selected-brand access before paid work', async () => {
    state.service = new CollectionService({
      provider: new LocalToBeSeenProvider(),
      store: new InMemoryCollectionStore(),
      enabled: true,
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = {
        id: 'user-1',
        aud: 'authenticated',
        app_metadata: { provider: 'email' },
        user_metadata: { organization_id: 'attacker-org' },
      };
      next();
    });
    app.use('/rpa', rpaRouter);
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const payload = {
      brandId: 'brand-1',
      clientRequestId: 'auth-check',
      question: '适合办公室的咖啡机',
      platforms: ['doubao-web'],
    };

    accessState.role = 'analyst';
    const analyst = await fetch(`${baseUrl}/rpa/batches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(analyst.status).toBe(403);
    expect(state.service.store.batches.size).toBe(0);

    accessState.role = 'manager';
    accessState.profileOrganization = 'org-1';
    accessState.brandOrganization = 'org-1';
    accessState.brandError = Object.assign(new Error('no brand access'), {
      status: 403,
      code: 'no_brand_access',
    });
    const deniedBrand = await fetch(`${baseUrl}/rpa/batches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(deniedBrand.status).toBe(403);
    expect(state.service.store.batches.size).toBe(0);
    accessState.brandError = null;

    accessState.prompt = { prompt_sets: { brand_id: 'other-brand' } };
    const deniedPrompt = await fetch(`${baseUrl}/rpa/batches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, promptId: 'prompt-1' }),
    });
    expect(deniedPrompt.status).toBe(403);
    expect(state.service.store.batches.size).toBe(0);

    const batch = await state.service.createBatch({
      organizationId: 'org-1',
      brandId: 'brand-1',
      clientRequestId: 'retry-auth-check',
      question: '适合办公室的咖啡机',
      platforms: ['doubao-web'],
    });
    accessState.prompt = null;
    accessState.role = 'analyst';
    const deniedRetry = await fetch(`${baseUrl}/rpa/batches/${batch.id}/retry-failed`, {
      method: 'POST',
    });
    expect(deniedRetry.status).toBe(403);
  });

  it('resolves a standard Auth user from the server profile for create, get and retry', async () => {
    state.service = new CollectionService({
      provider: new LocalToBeSeenProvider(),
      store: new InMemoryCollectionStore(),
      enabled: true,
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = {
        id: 'user-1',
        aud: 'authenticated',
        app_metadata: { provider: 'email' },
        user_metadata: { organization_id: 'untrusted-org' },
      };
      next();
    });
    app.use('/rpa', rpaRouter);
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(`${baseUrl}/rpa/batches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        organizationId: 'body-org',
        brandId: 'brand-1',
        clientRequestId: 'standard-auth-user',
        question: '适合办公室的咖啡机',
        platforms: ['doubao-web'],
      }),
    });
    expect(response.status).toBe(202);
    const batch = await response.json();
    expect(batch.organizationId).toBe('org-1');
    expect(state.service.status(batch.id, 'org-1').id).toBe(batch.id);
    expect((await fetch(`${baseUrl}/rpa/batches/${batch.id}`)).status).toBe(200);
    expect(
      (await fetch(`${baseUrl}/rpa/batches/${batch.id}/retry-failed`, { method: 'POST' })).status,
    ).toBe(202);

    accessState.profileOrganization = 'org-2';
    const crossOrganizationCreate = await fetch(`${baseUrl}/rpa/batches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        brandId: 'brand-1',
        clientRequestId: 'cross-org-create',
        question: '跨组织请求',
        platforms: ['doubao-web'],
      }),
    });
    expect(crossOrganizationCreate.status).toBe(403);
    expect((await fetch(`${baseUrl}/rpa/batches/${batch.id}`)).status).toBe(404);
    expect(
      (await fetch(`${baseUrl}/rpa/batches/${batch.id}/retry-failed`, { method: 'POST' })).status,
    ).toBe(404);
  });
});
