import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = {
  events: [],
  versions: [],
  results: [],
  calls: [],
  restoreRows: {},
  rpc: vi.fn(),
};

function builder(table) {
  const query = { table, operation: 'select', payload: null, options: null, filters: [] };
  const chain = {
    select: () => chain,
    order: () => chain,
    range: (from, to) => {
      query.range = [from, to];
      return chain;
    },
    eq: (column, value) => {
      query.filters.push([column, value]);
      return chain;
    },
    is: (column, value) => {
      query.filters.push([column, value]);
      return chain;
    },
    in: (column, values) => {
      query.filters.push([column, values]);
      return chain;
    },
    upsert: (payload, options) => {
      query.operation = 'upsert';
      query.payload = payload;
      query.options = options;
      return chain;
    },
    update: (payload) => {
      query.operation = 'update';
      query.payload = payload;
      return chain;
    },
    single: () => {
      query.maybeSingle = true;
      return chain;
    },
    maybeSingle: () => {
      query.maybeSingle = true;
      return chain;
    },
    then: (resolve, reject) => {
      try {
        db.calls.push({ ...query, filters: [...query.filters] });
        resolve(answer(query));
      } catch (error) {
        reject(error);
      }
    },
  };
  return chain;
}

function answer(query) {
  const match = (row) => query.filters.every(([column, value]) => row[column] === value);
  if (query.table === 'rpa_events' && query.operation === 'upsert') {
    const existing = db.events.find(
      (row) =>
        row.credential_id === query.payload.credential_id &&
        row.event_id === query.payload.event_id,
    );
    if (existing) Object.assign(existing, query.payload);
    else db.events.push({ id: 'event-row-1', ...query.payload });
    return { data: { id: (existing ?? db.events.at(-1)).id }, error: null };
  }
  if (query.table === 'rpa_event_versions' && query.operation === 'upsert') {
    const existing = db.versions.find(
      (row) =>
        row.event_row_id === query.payload.event_row_id &&
        row.returned_at === query.payload.returned_at &&
        row.result_hash === query.payload.result_hash,
    );
    if (!existing) db.versions.push({ ...query.payload });
    return { error: null };
  }
  if (query.table === 'rpa_event_versions' && query.operation === 'select') {
    return { data: db.versions.find(match) ?? null, error: null };
  }
  if (query.table === 'rpa_events' && query.operation === 'update') {
    const row = db.events.find(match);
    Object.assign(row, query.payload);
    return { error: null };
  }
  if (query.table === 'prompt_results' && query.operation === 'upsert') {
    const existing = db.results.find(
      (row) => row.collection_unit_id === query.payload.collection_unit_id,
    );
    if (existing) Object.assign(existing, query.payload);
    else db.results.push({ ...query.payload });
    return { data: { id: (existing ?? db.results.at(-1)).id }, error: null };
  }
  if (query.operation === 'select' && query.table in db.restoreRows) {
    const rows = db.restoreRows[query.table];
    const matches = rows.filter((row) =>
      query.filters.every(([column, value]) =>
        Array.isArray(value) ? value.includes(row[column]) : row[column] === value,
      ),
    );
    const page = query.range ? matches.slice(query.range[0], query.range[1] + 1) : matches;
    return { data: query.maybeSingle ? (page[0] ?? null) : page, error: null };
  }
  if (query.operation === 'select') return { data: null, error: null };
  throw new Error(`unexpected ${query.table} ${query.operation}`);
}

vi.mock('../../config/supabase.js', () => ({
  default: { from: (table) => builder(table), rpc: (...args) => db.rpc(...args) },
}));
vi.mock('../run-settlement.js', () => ({ settleTrackingRun: vi.fn() }));

const { collectionService, persistEvent, persistResult, restoreCollectionStore } =
  await import('./runtime.js');

beforeEach(() => {
  db.events.length = 0;
  db.versions.length = 0;
  db.results.length = 0;
  db.calls.length = 0;
  db.restoreRows = {};
  db.rpc.mockReset();
  vi.unstubAllEnvs();
});

describe('collection runtime allocated prompt admission', () => {
  const input = {
    organizationId: 'org-1',
    brandId: 'brand-1',
    promptId: 'prompt-1',
    platforms: ['doubao-web'],
  };
  beforeEach(() => {
    vi.stubEnv('IS_CLOUD', 'true');
    db.restoreRows = {
      brands: [{ id: 'brand-1', organization_id: 'org-1', is_demo: false }],
      prompts: [
        { id: 'prompt-1', prompt_set_id: 'set-1', is_active: true, platforms: ['doubao-web'] },
      ],
      prompt_sets: [{ id: 'set-1', brand_id: 'brand-1' }],
      organizations: [{ id: 'org-1', tobeseen_enabled: true }],
    };
    db.rpc.mockImplementation(async (name) => ({
      data:
        name === 'brand_tobeseen_platforms'
          ? [{ platform: 'doubao-web', admitted: true, slot_limit: 250 }]
          : [{ platform: 'doubao-web', slots: 250 }],
      error: null,
    }));
  });

  it('collects an allocated prompt at exactly full quota', async () => {
    await expect(collectionService.admit(input)).resolves.toEqual([]);
  });

  it('keeps manual batches subject to remaining capacity', async () => {
    await expect(collectionService.admit({ ...input, promptId: null })).resolves.toEqual([
      { platform: 'doubao-web', reason: 'workspace platform slot limit exceeded' },
    ]);
  });

  it.each([{ is_active: false }, { platforms: ['gemini-web'] }])(
    'rejects unallocated or paused prompts %j',
    async (change) => {
      Object.assign(db.restoreRows.prompts[0], change);
      await expect(collectionService.admit(input)).resolves.toEqual([
        { platform: 'doubao-web', reason: 'platform is not allocated to this active prompt' },
      ]);
    },
  );

  it('rejects a prompt belonging to another brand', async () => {
    db.restoreRows.prompt_sets[0].brand_id = 'foreign-brand';
    await expect(collectionService.admit(input)).resolves.toEqual([
      { platform: 'doubao-web', reason: 'prompt does not belong to the requested brand' },
    ]);
  });
});

describe('ToBeSeen runtime persistence', () => {
  it('reuses the durable event version ID after a projection-failure replay', async () => {
    const event = {
      organizationId: 'org-1',
      eventId: 'evt-1',
      taskRef: 'task-1',
      taskId: 'remote-1',
      status: 'MONITOR_RESULT',
      source: 'pull',
      receivedAt: '2026-12-22T00:00:00.000Z',
      returnedAt: '2026-12-22T00:01:00.000Z',
      result: { conversation: { content: '答案' } },
      currentVersion: {
        id: 'version-from-first-attempt',
        source: 'pull',
        returnedAt: '2026-12-22T00:01:00.000Z',
        resultHash: 'same-hash',
        receivedAt: '2026-12-22T00:00:00.000Z',
      },
    };
    await persistEvent(event);
    const firstId = db.versions[0].id;
    await persistEvent({
      ...event,
      currentVersion: { ...event.currentVersion, id: 'new-replay-uuid' },
    });
    expect(db.versions).toHaveLength(1);
    expect(db.versions[0].id).toBe(firstId);
    expect(db.events[0].current_version_id).toBe(firstId);
  });

  it('projects a result through the collection-unit conflict key', async () => {
    const unit = {
      id: 'unit-1',
      promptId: 'prompt-1',
      brandId: 'brand-1',
      platform: 'doubao-web',
      runId: 'run-1',
    };
    const event = { currentVersion: { id: 'version-1' } };
    const result = {
      id: 'result-1',
      text: '答案',
      citations: [],
      model: 'DOUBAO',
      createdAt: '2026-12-22T00:01:00.000Z',
      actualRegion: null,
      requestedRegion: null,
      sourceMetadata: {},
    };
    await persistResult(result, { unit, event });
    const call = db.calls.find((item) => item.table === 'prompt_results');
    expect(call.options).toMatchObject({ onConflict: 'collection_unit_id' });
    expect(db.results).toHaveLength(1);
    expect(db.results[0].tracking_run_id).toBe('run-1');
  });

  it('restores persisted answer and citations for an authorized batch status read', async () => {
    db.restoreRows.rpa_batches = [
      { id: 'batch-1', organization_id: 'org-1', brand_id: 'brand-1', status: 'completed' },
    ];
    db.restoreRows.collection_units = [
      {
        id: 'unit-1',
        batch_id: 'batch-1',
        organization_id: 'org-1',
        brand_id: 'brand-1',
        platform: 'doubao-web',
        status: 'succeeded',
        prompt_result_id: 'result-1',
        slot_day: '2026-12-22',
        ordinal: 1,
      },
    ];
    db.restoreRows.rpa_tasks = [];
    db.restoreRows.collection_outbox = [];
    db.restoreRows.rpa_events = [];
    db.restoreRows.rpa_sync_state = [];
    db.restoreRows.prompt_results = [
      {
        id: 'result-1',
        brand_id: 'brand-1',
        platform: 'doubao-web',
        response: '持久化答案',
        citations: [{ url: 'https://example.test/source' }],
        model_used: 'DOUBAO',
        region: 'cn',
        collection_unit_id: 'unit-1',
        tracking_run_id: 'run-1',
        monitored_at: '2026-12-22T00:00:00.000Z',
        source_metadata: {},
        provider: 'tobeseen',
      },
    ];

    const store = await restoreCollectionStore();
    const restoredBatch = store.getBatchView('batch-1');
    expect(restoredBatch.units[0]).toMatchObject({ slotDay: '2026-12-22', ordinal: 1 });
    expect(restoredBatch.units[0].result).toMatchObject({
      id: 'result-1',
      text: '持久化答案',
      citations: [{ url: 'https://example.test/source' }],
      model: 'DOUBAO',
    });
    expect(db.calls.find((call) => call.table === 'prompt_results')?.filters).toContainEqual([
      'provider',
      'tobeseen',
    ]);
    expect(db.calls.find((call) => call.table === 'prompt_results')?.filters).toContainEqual([
      'collection_unit_id',
      ['unit-1'],
    ]);
  });

  it('restores every round beyond the default Supabase page and chunks result lookups', async () => {
    db.restoreRows.rpa_batches = [{ id: 'batch-1' }];
    db.restoreRows.collection_units = Array.from({ length: 1001 }, (_, i) => ({
      id: `unit-${i}`,
      batch_id: 'batch-1',
      credential_id: 'supplier-fixture',
      organization_id: 'org-1',
      slot_day: '2026-12-22',
      ordinal: i % 4,
    }));
    for (const table of [
      'rpa_tasks',
      'collection_outbox',
      'rpa_events',
      'rpa_sync_state',
      'prompt_results',
    ])
      db.restoreRows[table] = [];
    const store = await restoreCollectionStore({
      credentialId: 'supplier-fixture',
      opaqueCursor: true,
    });
    expect(store.units.size).toBe(1001);
    expect(store.getUnit('unit-1000')).toMatchObject({ slotDay: '2026-12-22', ordinal: 0 });
    expect(
      db.calls.filter((call) => call.table === 'collection_units').map((call) => call.range),
    ).toEqual([
      [0, 999],
      [1000, 1999],
    ]);
    expect(db.calls.filter((call) => call.table === 'prompt_results')).toHaveLength(6);
  });

  it('restores an opaque cursor and reconciles only interrupted writes in the selected credential scope', async () => {
    const credentialId = 'supplier-fixture';
    db.restoreRows.rpa_batches = [{ id: 'batch-1' }, { id: 'batch-local' }];
    db.restoreRows.collection_units = [
      { id: 'unit-1', batch_id: 'batch-1', credential_id: credentialId },
      { id: 'unit-local', batch_id: 'batch-local', credential_id: 'local' },
    ];
    db.restoreRows.rpa_tasks = [
      {
        id: 'task-1',
        batch_id: 'batch-1',
        collection_unit_id: 'unit-1',
        credential_id: credentialId,
        remote_version: 2,
        active_version: 1,
      },
      { id: 'task-local', batch_id: 'batch-local', credential_id: 'local' },
    ];
    db.restoreRows.collection_outbox = [
      { id: 'outbox-1', task_ref: 'task-1', status: 'processing' },
      { id: 'outbox-local', task_ref: 'task-local', status: 'ready' },
    ];
    db.restoreRows.rpa_sync_state = [
      { credential_id: credentialId, cursor: 'opaque+/=' },
      { credential_id: 'local', cursor: '8' },
    ];

    const store = await restoreCollectionStore({ credentialId, opaqueCursor: true });
    expect(store.cursor).toBe('opaque+/=');
    expect([...store.batches.keys()]).toEqual(['batch-1']);
    expect([...store.outbox.keys()]).toEqual(['outbox-1']);
    expect(store.outbox.get('outbox-1').status).toBe('unknown');
    expect(store.getTask('task-1')).toMatchObject({ version: 2, activeVersion: 1 });
  });
});
