import { describe, expect, it, vi } from 'vitest';
import { TOBESEEN_BASE_URL, ToBeSeenApiProvider } from './api-provider.js';
import { CollectionService } from './collection-service.js';
import { LocalToBeSeenProvider } from './local-provider.js';
import { readCollectionConfig } from './provider-registry.js';

const tbsEnv = { TOBESEEN_ENABLED: 'true', TOBESEEN_PROVIDER: 'tbs', TOBESEEN_API_KEY: 'test-key' };

describe('collection provider registry', () => {
  it('defaults to disabled Local and does not select a paid provider from a key alone', () => {
    expect(readCollectionConfig({})).toMatchObject({
      enabled: false,
      provider: expect.any(LocalToBeSeenProvider),
    });
    expect(
      readCollectionConfig({ TOBESEEN_ENABLED: 'true', TOBESEEN_API_KEY: 'fixture' }),
    ).toMatchObject({
      enabled: true,
      provider: expect.any(LocalToBeSeenProvider),
    });
    expect(readCollectionConfig({ ...tbsEnv, TOBESEEN_ENABLED: 'false' }).enabled).toBe(false);
    expect(readCollectionConfig({ ...tbsEnv, TOBESEEN_PROVIDER: 'unrecognized' }).enabled).toBe(
      false,
    );
    expect(readCollectionConfig({ ...tbsEnv, TOBESEEN_API_KEY: '' }).enabled).toBe(false);
    expect(readCollectionConfig({ ...tbsEnv, TOBESEEN_API_KEY: 'a\r\nb' }).enabled).toBe(false);
  });

  it('only accepts the canonical vendor base and keeps callback configuration optional and independent', () => {
    const fetchImpl = vi.fn();
    const config = readCollectionConfig(
      { ...tbsEnv, TOBESEEN_BASE_URL: TOBESEEN_BASE_URL },
      { fetchImpl },
    );
    expect(config).toMatchObject({
      enabled: true,
      provider: expect.any(ToBeSeenApiProvider),
      callbackSecret: null,
      durableWrites: true,
    });
    expect(config.credentialId).not.toContain(tbsEnv.TOBESEEN_API_KEY);
    for (const baseUrl of [
      TOBESEEN_BASE_URL.replace('https:', 'http:'),
      `${TOBESEEN_BASE_URL}/`,
      `${TOBESEEN_BASE_URL}?a=b`,
      TOBESEEN_BASE_URL.replace('tobeseen.com.cn', 'tobeseen.com.cn.example'),
      TOBESEEN_BASE_URL.replace('https://', 'https://user@'),
    ]) {
      expect(readCollectionConfig({ ...tbsEnv, TOBESEEN_BASE_URL: baseUrl }).enabled).toBe(false);
    }
    const callbackEnv = {
      TOBESEEN_CALLBACK_SECRET: 'independent-fixture',
      TOBESEEN_CALLBACK_ENDPOINT_REF: 'fixture-long-ref-123',
      TOBESEEN_CALLBACK_URL:
        'https://callbacks.example.com/callbacks/tobeseen/fixture-long-ref-123',
    };
    expect(readCollectionConfig({ ...tbsEnv, ...callbackEnv })).toMatchObject({
      callbackSecret: callbackEnv.TOBESEEN_CALLBACK_SECRET,
      callbackUrl: callbackEnv.TOBESEEN_CALLBACK_URL,
      endpointRef: callbackEnv.TOBESEEN_CALLBACK_ENDPOINT_REF,
    });
    for (const options of [
      { TOBESEEN_CALLBACK_SECRET: 'test-key' },
      { TOBESEEN_CALLBACK_URL: 'https://127.0.0.1/callbacks/tobeseen/fixture-long-ref-123' },
      {
        TOBESEEN_CALLBACK_URL:
          'http://callbacks.example.com/callbacks/tobeseen/fixture-long-ref-123',
      },
    ]) {
      expect(readCollectionConfig({ ...tbsEnv, ...callbackEnv, ...options })).toMatchObject({
        enabled: true,
        callbackSecret: null,
        endpointRef: null,
      });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('runs a registered adapter with its own payload and result schema through the existing service', async () => {
    const adapter = {
      buildTask: (intent) => ({ customJob: { key: intent.instructionId, input: intent.question } }),
      createTask: vi.fn(async () => ({ taskId: 'other_task' })),
      changes: vi.fn(async () => ({
        events: [
          {
            eventId: 'other_event',
            taskId: 'other_task',
            status: 'succeeded',
            result: { body: 'adapter answer' },
          },
        ],
        nextCursor: 'other-cursor',
        hasMore: false,
      })),
      decodeAnswer: (result) => ({
        text: result?.body,
        citations: [],
        sourceMetadata: { channel: 'fixture' },
      }),
    };
    const registry = new Map([
      ['other', () => ({ provider: adapter, credentialId: 'other-test' })],
    ]);
    const store = new CollectionService(
      readCollectionConfig({ TOBESEEN_ENABLED: 'true', TOBESEEN_PROVIDER: 'other' }, { registry }),
    );
    const batch = await store.createBatch({
      organizationId: 'org',
      brandId: 'brand',
      clientRequestId: 'registry',
      question: '测试问题',
      platforms: ['doubao-web'],
    });
    await store.dispatchBatch(batch.id);
    expect(adapter.createTask).toHaveBeenCalledWith(
      { customJob: { key: expect.any(String), input: '测试问题' } },
      expect.any(Object),
    );
    await expect(store.sync()).resolves.toEqual({ cursor: 'other-cursor', processed: 1 });
    expect(store.status(batch.id, 'org').units[0]).toMatchObject({
      status: 'succeeded',
      result: { text: 'adapter answer' },
    });
  });
});
