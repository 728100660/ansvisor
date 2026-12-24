import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A run with PLATFORM_PROVIDER=anakin: its platform tasks go to Anakin, all
 * at once, with Anakin's webhook URL, each recorded as pending as soon as
 * Anakin takes it, and wait for /anakin/callback to drain them, the way a
 * Cloro run waits for /cloro/callback. Cloro is never asked.
 */

const STARTED = '2026-10-29T10:00:00.000Z';
const db = vi.hoisted(() => ({
  stampedRuns: [],
  pendingPolls: [],
  pendingRows: [],
  platforms: [],
  regions: [],
  models: [],
  org: null,
  rpc: vi.fn(),
  planUpdateError: false,
  planWriteEvents: [],
  planPayload: null,
}));

vi.mock('../config/supabase.js', () => {
  const answer = (table, ops) => {
    const did = (op) => ops.includes(op);
    switch (table) {
      case 'brands':
        return {
          data: { id: 'b1', name: 'Acme', organization_id: 'o1', shopping_mode_enabled: false },
        };
      case 'brand_domains':
        return { data: [{ domain: 'acme.example' }] };
      case 'prompt_sets':
        return { data: [{ id: 's1' }] };
      case 'prompts':
        return {
          data: [
            {
              id: 'p1',
              text: 'best x',
              platforms: db.platforms,
              regions: db.regions,
              models: db.models,
            },
          ],
          error: null,
        };
      case 'organizations':
        return { data: db.org, error: null };
      case 'tracking_runs':
        if (did('insert')) return { data: { id: 'r1', started_at: STARTED }, error: null };
        if (did('update')) {
          if (db.planUpdateError)
            return { data: null, error: { message: 'injected plan update failure' } };
          db.planWriteEvents.push('plan');
          return { data: { id: 'r1' }, error: null };
        }
        if (did('not')) return { data: db.stampedRuns, error: null };
        return { error: null };
      case 'cloro_pending_tasks':
        if (did('insert')) return { error: null };
        return { data: db.pendingPolls.shift() ?? [], error: null };
      case 'prompt_results':
        return { data: [{ id: 'result-1' }], error: null };
      default:
        return { data: null, error: null };
    }
  };
  return {
    default: {
      rpc: db.rpc,
      from: (table) => {
        const ops = [];
        const chain = new Proxy(
          {},
          {
            get: (_target, prop) => {
              if (prop === 'then')
                return (resolve, reject) =>
                  Promise.resolve(answer(table, ops)).then(resolve, reject);
              if (prop === 'single' || prop === 'maybeSingle')
                return async () => answer(table, ops);
              return (...args) => {
                ops.push(prop);
                if (prop === 'update' && table === 'tracking_runs') db.planPayload = args[0];
                if (prop === 'insert' && table === 'cloro_pending_tasks')
                  db.pendingRows.push(...args[0]);
                return chain;
              };
            },
          },
        );
        return chain;
      },
    },
  };
});

let taskIds = 0;
const cloroSubmit = vi.hoisted(() => vi.fn());
vi.mock('../lib/cloro-scraper.js', () => ({
  UNAVAILABLE_PLATFORMS: ['grok-web', 'perplexity-web'],
  submitPromptTask: cloroSubmit,
  submitScraperTask: vi.fn(),
  isLegacyChatgptTask: vi.fn(() => false),
  pollScraperResult: vi.fn(),
  parseScraperResponse: vi.fn(),
}));
const anakinSubmit = vi.hoisted(() => vi.fn());
vi.mock('../lib/anakin-scraper.js', () => ({
  UNAVAILABLE_PLATFORMS: [],
  submitPromptTask: anakinSubmit,
  submitScraperTask: vi.fn(),
  isLegacyChatgptTask: vi.fn(() => false),
  pollScraperResult: vi.fn(),
  parseScraperResponse: vi.fn(),
}));
const loadSupportedCountries = vi.hoisted(() => vi.fn(async () => new Map()));
vi.mock('../lib/cloro-countries.js', async (importOriginal) => ({
  ...(await importOriginal()),
  loadSupportedCountries,
}));
const settleTrackingRun = vi.hoisted(() => vi.fn());
vi.mock('../lib/run-settlement.js', () => ({ settleTrackingRun }));
const collectionService = vi.hoisted(() => ({
  enabled: false,
  createBatch: vi.fn(),
  dispatchBatch: vi.fn(),
}));
vi.mock('../lib/tobeseen/runtime.js', () => ({ collectionService }));
const refreshRunDays = vi.hoisted(() => vi.fn());
vi.mock('../lib/insights-rollups.js', () => ({ refreshRunDays }));
const runPrompt = vi.hoisted(() => vi.fn());
vi.mock('../lib/ai-tracker.js', () => ({ runPrompt, analyzeSentimentAI: vi.fn() }));
vi.mock('../lib/opportunity-generator.js', () => ({ generateContentOpportunities: vi.fn() }));
vi.mock('../lib/prompt-clusters.js', () => ({ refreshPromptClusters: vi.fn() }));
vi.mock('../lib/site-pages.js', () => ({ refreshSitePages: vi.fn() }));
vi.mock('../lib/target-url-stats.js', () => ({ updateTargetUrlStats: vi.fn() }));
vi.mock('../lib/citation-rows.js', () => ({ persistCitationRows: vi.fn() }));

const { processTrackingJob } = await import('./tracking-worker.js');

const pending = (...ids) => ids.map((id) => ({ task_id: id, submitted_at: STARTED }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('PLATFORM_PROVIDER', 'anakin');
  vi.stubEnv('ANAKIN_WEBHOOK_URL', 'https://api.example/anakin/callback');
  vi.stubEnv('ANAKIN_WEBHOOK_SECRET', 'whsec_test');
  vi.stubEnv('CLORO_WEBHOOK_URL', 'https://api.example/cloro/callback');
  taskIds = 0;
  db.stampedRuns = [{ id: 'yesterday' }];
  db.pendingRows = [];
  db.pendingPolls = [[]];
  db.platforms = ['chatgpt-web', 'copilot-web'];
  db.regions = ['US'];
  db.models = [];
  db.planUpdateError = false;
  db.planWriteEvents = [];
  db.planPayload = null;
  collectionService.enabled = false;
  collectionService.createBatch.mockReset().mockImplementation(async () => {
    db.planWriteEvents.push('tobeseen');
    return { id: 'batch-1' };
  });
  collectionService.dispatchBatch
    .mockReset()
    .mockResolvedValue({ units: [{ status: 'accepted' }] });
  db.org = null;
  db.rpc.mockReset().mockResolvedValue({ data: [], error: null });
  runPrompt.mockClear();
  cloroSubmit.mockReset().mockImplementation(async ({ scraperId }) => {
    db.planWriteEvents.push('cloro');
    return { taskId: `cloro-${++taskIds}`, scraperId, legacy: false };
  });
  loadSupportedCountries.mockClear();
  anakinSubmit.mockReset().mockImplementation(async ({ scraperId }) => {
    db.planWriteEvents.push('anakin');
    return { taskId: `job-${++taskIds}`, scraperId, legacy: false };
  });
  settleTrackingRun.mockReset().mockImplementation(async () => {
    db.planWriteEvents.push('settle');
    return { stamped: true, lateStamp: null };
  });
  refreshRunDays.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('processTrackingJob on Anakin', () => {
  it('preflights every domestic candidate before any outbound call in a manual run', async () => {
    vi.stubEnv('IS_CLOUD', 'true');
    db.org = { plan: 'growth', subscription_status: 'active', tobeseen_enabled: true };
    db.platforms = ['chatgpt-web', 'doubao-web', 'kimi-web'];
    db.rpc.mockImplementation(async (name) => ({
      error: null,
      data:
        name === 'brand_tobeseen_platforms'
          ? [{ platform: 'doubao-web', admitted: true, slot_limit: 250 }]
          : [],
    }));

    await expect(processTrackingJob({ brandId: 'b1', source: 'manual' })).rejects.toThrow(
      'doubao-web: ToBeSeen dispatcher is unavailable, kimi-web: platform is not admitted',
    );
    expect(anakinSubmit).not.toHaveBeenCalled();
    expect(cloroSubmit).not.toHaveBeenCalled();
    expect(runPrompt).not.toHaveBeenCalled();
    expect(loadSupportedCountries).not.toHaveBeenCalled();
  });

  it('fails before every supplier and settlement when the manual mixed plan update errors', async () => {
    vi.stubEnv('IS_CLOUD', 'false');
    vi.stubEnv('PLATFORM_PROVIDER_OVERRIDES', 'copilot-web=cloro');
    collectionService.enabled = true;
    db.platforms = ['doubao-web', 'chatgpt-web', 'copilot-web'];
    db.regions = ['110000'];
    db.models = ['gpt-4o'];
    db.planUpdateError = true;

    await expect(processTrackingJob({ brandId: 'b1', source: 'manual' })).rejects.toThrow(
      'failed to persist complete tracking run plan: injected plan update failure',
    );
    expect(collectionService.createBatch).not.toHaveBeenCalled();
    expect(collectionService.dispatchBatch).not.toHaveBeenCalled();
    expect(anakinSubmit).not.toHaveBeenCalled();
    expect(cloroSubmit).not.toHaveBeenCalled();
    expect(runPrompt).not.toHaveBeenCalled();
    expect(settleTrackingRun).not.toHaveBeenCalled();
    expect(db.planWriteEvents).toEqual([]);
  });

  it('persists the full mixed plan target row before ToBeSeen, RPA, API, and settlement', async () => {
    vi.stubEnv('IS_CLOUD', 'false');
    vi.stubEnv('PLATFORM_PROVIDER_OVERRIDES', 'copilot-web=cloro');
    collectionService.enabled = true;
    db.platforms = ['doubao-web', 'chatgpt-web', 'copilot-web'];
    db.regions = ['110000'];
    db.models = ['gpt-4o'];
    runPrompt.mockImplementation(async () => {
      db.planWriteEvents.push('api');
      return { text: 'answer', citations: [], model: 'gpt-4o' };
    });

    const running = processTrackingJob({ brandId: 'b1', source: 'manual' });
    for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(15_000);
    await running;

    expect(db.planWriteEvents[0]).toBe('plan');
    expect(db.planWriteEvents).toEqual(
      expect.arrayContaining(['tobeseen', 'anakin', 'cloro', 'api']),
    );
    expect(db.planWriteEvents.at(-1)).toBe('settle');
    expect(db.planPayload).toEqual({
      planned_tasks: 4,
      planned_domestic_tasks: 1,
      planned_overseas_rpa_tasks: 2,
      planned_api_tasks: 1,
    });
    expect(settleTrackingRun).toHaveBeenCalledTimes(1);
    expect(settleTrackingRun.mock.calls[0][0]).toMatchObject({ plannedTasks: 4 });
  });

  it.each([true, false])(
    'keeps cron overseas and paid legacy Wenxin with ToBeSeen flag %s',
    async (enabled) => {
      vi.stubEnv('IS_CLOUD', 'true');
      db.org = {
        plan: 'growth',
        subscription_status: 'active',
        tobeseen_enabled: enabled,
        add_on_slots: { 'wenxin-web': 2 },
      };
      db.platforms = ['chatgpt-web', 'doubao-web', 'wenxin-web'];
      db.rpc.mockImplementation(async (name) =>
        name === 'brand_tobeseen_platforms'
          ? { data: [], error: null }
          : { data: null, error: { message: 'slot usage read failed' } },
      );
      const run = processTrackingJob({ brandId: 'b1', source: 'cron' });
      for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(15_000);
      await run;
      expect(anakinSubmit.mock.calls.map(([task]) => task.scraperId)).toEqual([
        'chatgpt-web',
        'wenxin-web',
      ]);
      expect(cloroSubmit).not.toHaveBeenCalled();
    },
  );

  it.each(['manual', 'cron'])(
    'skips revoked legacy Wenxin in %s while still sending ChatGPT',
    async (source) => {
      vi.stubEnv('IS_CLOUD', 'true');
      db.org = {
        plan: 'growth',
        subscription_status: 'active',
        tobeseen_enabled: false,
        add_on_slots: { 'wenxin-web': 2 },
      };
      db.platforms = ['chatgpt-web', 'wenxin-web'];
      db.rpc.mockImplementation(async (name) => ({
        data:
          name === 'brand_tobeseen_platforms'
            ? [{ platform: 'wenxin-web', admitted: false, explicitly_disabled: true }]
            : [],
        error: null,
      }));
      const run = processTrackingJob({ brandId: 'b1', source });
      for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(15_000);
      await run;
      expect(db.rpc).toHaveBeenCalledWith('brand_tobeseen_platforms', { p_brand_id: 'b1' });
      expect(anakinSubmit.mock.calls.map(([task]) => task.scraperId)).toEqual(['chatgpt-web']);
      expect(cloroSubmit).not.toHaveBeenCalled();
    },
  );

  it('refuses a domestic request with the workspace switch off before sending the overseas subset', async () => {
    vi.stubEnv('IS_CLOUD', 'true');
    db.org = { plan: 'growth', subscription_status: 'active', tobeseen_enabled: false };
    db.platforms = ['chatgpt-web', 'deepseek-web'];
    await expect(processTrackingJob({ brandId: 'b1', source: 'manual' })).rejects.toThrow(
      'deepseek-web: ToBeSeen is disabled for the workspace',
    );
    expect(anakinSubmit).not.toHaveBeenCalled();
    expect(cloroSubmit).not.toHaveBeenCalled();
  });

  it("submits every platform task to Anakin with its webhook, and drains them as they're answered", async () => {
    // Both tasks pending at first, one answered by the second poll, both by the third.
    db.pendingPolls = [pending('job-1', 'job-2'), pending('job-2'), []];
    const run = processTrackingJob({ brandId: 'b1', source: 'manual', job: { progress() {} } });
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(15_000);
    await run;

    expect(cloroSubmit).not.toHaveBeenCalled();
    expect(anakinSubmit.mock.calls.map(([task]) => [task.scraperId, task.webhookUrl])).toEqual([
      ['chatgpt-web', 'https://api.example/anakin/callback'],
      ['copilot-web', 'https://api.example/anakin/callback'],
    ]);
    // Each row says whose task it is (00562), so only /anakin/callback takes it.
    expect(db.pendingRows.map((row) => [row.task_id, row.scraper_id, row.provider])).toEqual([
      ['job-1', 'chatgpt-web', 'anakin'],
      ['job-2', 'copilot-web', 'anakin'],
    ]);
    expect(settleTrackingRun).toHaveBeenCalledTimes(1);
  });

  it('records each task as pending the moment Anakin takes it, before the rest are sent', async () => {
    // The second task waits its turn in Anakin's submit queue; the first
    // one's answer can come back meanwhile and must find its pending row.
    let sendSecond;
    anakinSubmit.mockImplementation(async ({ scraperId }) => {
      const taskId = `job-${++taskIds}`;
      if (taskId === 'job-2') await new Promise((resolve) => (sendSecond = resolve));
      return { taskId, scraperId, legacy: false };
    });
    db.pendingPolls = [[]];
    const run = processTrackingJob({ brandId: 'b1', source: 'manual', job: { progress() {} } });
    await vi.advanceTimersByTimeAsync(0);

    expect(db.pendingRows.map((row) => row.task_id)).toEqual(['job-1']);
    sendSecond();
    for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(15_000);
    await run;
    expect(db.pendingRows.map((row) => row.task_id)).toEqual(['job-1', 'job-2']);
  });

  it("sends each task in the run's place in Anakin's submit queue", async () => {
    db.pendingPolls = [[]];
    const lane = { priority: true, key: 'job-first' };
    const run = processTrackingJob({
      brandId: 'b1',
      source: 'manual',
      job: { progress() {} },
      lane,
    });
    for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(15_000);
    await run;

    expect(anakinSubmit.mock.calls.map(([task]) => task.lane)).toEqual([lane, lane]);
  });

  it("never reads Cloro's country lists, so no country is skipped for Anakin", async () => {
    // Cloro's lists would say ChatGPT doesn't answer from the US.
    loadSupportedCountries.mockResolvedValue(new Map([['chatgpt', new Set(['DE'])]]));
    db.pendingPolls = [[]];
    const run = processTrackingJob({ brandId: 'b1', source: 'manual', job: { progress() {} } });
    for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(15_000);
    await run;

    expect(loadSupportedCountries).not.toHaveBeenCalled();
    expect(anakinSubmit.mock.calls.map(([task]) => [task.scraperId, task.region])).toEqual([
      ['chatgpt-web', 'US'],
      ['copilot-web', 'US'],
    ]);
  });

  it('keeps Bing AI Mode on Cloro with PLATFORM_PROVIDER_OVERRIDES, each on its own webhook', async () => {
    vi.stubEnv('PLATFORM_PROVIDER_OVERRIDES', 'copilot-web=cloro');
    db.pendingPolls = [pending('job-1', 'cloro-2'), []];
    const run = processTrackingJob({ brandId: 'b1', source: 'manual', job: { progress() {} } });
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(15_000);
    await run;

    expect(anakinSubmit.mock.calls.map(([task]) => [task.scraperId, task.webhookUrl])).toEqual([
      ['chatgpt-web', 'https://api.example/anakin/callback'],
    ]);
    expect(cloroSubmit.mock.calls.map(([task]) => [task.scraperId, task.webhookUrl])).toEqual([
      ['copilot-web', 'https://api.example/cloro/callback'],
    ]);
    // Each row names its provider, so each webhook takes only its own (00562).
    expect(db.pendingRows.map((row) => [row.task_id, row.provider])).toEqual([
      ['job-1', 'anakin'],
      ['cloro-2', 'cloro'],
    ]);
  });

  it("polls every task when one of the run's providers has no webhook", async () => {
    vi.stubEnv('PLATFORM_PROVIDER_OVERRIDES', 'copilot-web=cloro');
    vi.stubEnv('CLORO_WEBHOOK_URL', '');
    const run = processTrackingJob({ brandId: 'b1', source: 'manual', job: { progress() {} } });
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(15_000);
    await run.catch(() => {});

    expect(anakinSubmit.mock.calls.map(([task]) => task.webhookUrl)).toEqual([null]);
    expect(cloroSubmit.mock.calls.map(([task]) => task.webhookUrl)).toEqual([null]);
    expect(db.pendingRows).toEqual([]);
  });
});
