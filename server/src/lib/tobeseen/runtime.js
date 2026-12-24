import { CollectionService, InMemoryCollectionStore } from './collection-service.js';
import { readCollectionConfig } from './provider-registry.js';
import supabaseAdmin from '../../config/supabase.js';
import { settleTrackingRun } from '../run-settlement.js';

const config = readCollectionConfig();
export const collectionCallbackEndpointRef = config.endpointRef;

async function admitBatch(input) {
  let allocatedPlatforms = null;
  const { data: brand, error: brandError } = await supabaseAdmin
    .from('brands')
    .select('id, organization_id, is_demo')
    .eq('id', input.brandId)
    .single();
  if (brandError || !brand || brand.organization_id !== input.organizationId || brand.is_demo) {
    return input.platforms.map((platform) => ({
      platform,
      reason: 'brand is not available in this organization',
    }));
  }
  if (input.promptId) {
    const { data: prompt, error: promptError } = await supabaseAdmin
      .from('prompts')
      .select('id, prompt_set_id, is_active, platforms')
      .eq('id', input.promptId)
      .maybeSingle();
    if (promptError || !prompt) {
      return input.platforms.map((platform) => ({
        platform,
        reason: 'prompt is not available in this organization',
      }));
    }
    const { data: promptSet, error: promptSetError } = await supabaseAdmin
      .from('prompt_sets')
      .select('id, brand_id')
      .eq('id', prompt.prompt_set_id)
      .maybeSingle();
    if (promptSetError || !promptSet || promptSet.brand_id !== input.brandId) {
      return input.platforms.map((platform) => ({
        platform,
        reason: 'prompt does not belong to the requested brand',
      }));
    }
    allocatedPlatforms = prompt.is_active ? new Set(prompt.platforms ?? []) : new Set();
  }
  if (process.env.IS_CLOUD !== 'true') return [];
  const { data: org, error: orgError } = await supabaseAdmin
    .from('organizations')
    .select('id, tobeseen_enabled')
    .eq('id', input.organizationId)
    .single();
  if (orgError || org?.tobeseen_enabled !== true) {
    return input.platforms.map((platform) => ({
      platform,
      reason: 'ToBeSeen is disabled for the workspace',
    }));
  }
  const [{ data: settings, error: settingsError }, { data: usage, error: usageError }] =
    await Promise.all([
      supabaseAdmin.rpc('brand_tobeseen_platforms', { p_brand_id: input.brandId }),
      supabaseAdmin.rpc('org_platform_slot_usage', { p_organization_id: input.organizationId }),
    ]);
  if (settingsError || usageError) {
    const message = settingsError?.message ?? usageError?.message;
    return input.platforms.map((platform) => ({
      platform,
      reason: `admission could not be verified: ${message}`,
    }));
  }
  const rows = new Map((settings ?? []).map((row) => [row.platform, row]));
  const used = new Map((usage ?? []).map((row) => [row.platform, Number(row.slots)]));
  return input.platforms.flatMap((platform) => {
    const setting = rows.get(platform);
    if (!setting?.admitted) return [{ platform, reason: 'platform is not admitted for the brand' }];
    if (allocatedPlatforms && !allocatedPlatforms.has(platform)) {
      return [{ platform, reason: 'platform is not allocated to this active prompt' }];
    }
    const slotsUsed = used.get(platform) ?? 0;
    if (
      setting.slot_limit >= 0 &&
      (slotsUsed > setting.slot_limit || (!allocatedPlatforms && slotsUsed === setting.slot_limit))
    ) {
      return [{ platform, reason: 'workspace platform slot limit exceeded' }];
    }
    return [];
  });
}

async function persistBatchSnapshot(snapshot) {
  const { error } = await supabaseAdmin.rpc('persist_rpa_batch_snapshot', { p_snapshot: snapshot });
  if (error) throw new Error(`failed to persist ToBeSeen batch: ${error.message}`);
}

async function persistSyncCursor(cursor) {
  const { error } = await supabaseAdmin.from('rpa_sync_state').upsert({
    credential_id: config.credentialId,
    cursor: String(cursor),
    updated_at: new Date().toISOString(),
  });
  if (error) throw new Error(`failed to persist ToBeSeen cursor: ${error.message}`);
}

export async function persistEvent(event) {
  const taskRef = event.taskRef ?? event.localTaskId;
  if (!taskRef) throw new Error('ToBeSeen event is missing its local task reference');
  const { data: row, error } = await supabaseAdmin
    .from('rpa_events')
    .upsert(
      {
        organization_id: event.organizationId,
        credential_id: event.credentialId ?? config.credentialId,
        event_id: event.eventId,
        task_ref: taskRef,
        task_id: event.remoteTaskId ?? event.taskId,
        status: event.status,
        source: event.source,
        received_at: event.receivedAt,
      },
      { onConflict: 'credential_id,event_id' },
    )
    .select('id')
    .single();
  if (error) throw new Error(`failed to persist ToBeSeen event: ${error.message}`);
  const version = event.currentVersion;
  if (version) {
    const versionPayload = {
      id: version.id,
      event_row_id: row.id,
      source: version.source ?? event.source,
      returned_at: version.returnedAt ?? event.returnedAt,
      result_hash: version.resultHash,
      normalized_text: version.answer?.text ?? null,
      raw_payload: event.result ?? event,
      received_at: version.receivedAt,
    };
    // A projection failure rolls the in-memory event back while the event and
    // version rows already remain durable. Replaying the same event must reuse
    // that version's primary key because rpa_events.current_version_id still
    // references it. `ignoreDuplicates` leaves an existing natural-key row and
    // its ID untouched, then the select below obtains the canonical ID.
    const { error: versionError } = await supabaseAdmin
      .from('rpa_event_versions')
      .upsert(versionPayload, {
        onConflict: 'event_row_id,returned_at,result_hash',
        ignoreDuplicates: true,
      });
    if (versionError)
      throw new Error(`failed to persist ToBeSeen event version: ${versionError.message}`);
    let versionRead = supabaseAdmin
      .from('rpa_event_versions')
      .select('id')
      .eq('event_row_id', row.id);
    versionRead =
      versionPayload.returned_at == null
        ? versionRead.is('returned_at', null)
        : versionRead.eq('returned_at', versionPayload.returned_at);
    versionRead =
      versionPayload.result_hash == null
        ? versionRead.is('result_hash', null)
        : versionRead.eq('result_hash', versionPayload.result_hash);
    const { data: persistedVersion, error: readVersionError } = await versionRead.single();
    if (readVersionError || !persistedVersion) {
      throw new Error(
        `failed to read persisted ToBeSeen event version: ${readVersionError?.message ?? 'row missing'}`,
      );
    }
    version.id = persistedVersion.id;
  }
  if (version) {
    const { error: currentError } = await supabaseAdmin
      .from('rpa_events')
      .update({ current_version_id: version.id })
      .eq('id', row.id);
    if (currentError)
      throw new Error(`failed to link ToBeSeen event version: ${currentError.message}`);
  }
}

export async function persistResult(result, { unit, event }) {
  if (!unit.promptId) return;
  const { data, error } = await supabaseAdmin
    .from('prompt_results')
    .upsert(
      {
        id: result.id,
        prompt_id: unit.promptId,
        brand_id: unit.brandId,
        platform: unit.platform,
        response: result.text,
        citations: result.citations ?? [],
        model_used: result.model,
        region: result.actualRegion ?? result.requestedRegion ?? null,
        collection_unit_id: unit.id,
        tracking_run_id: unit.runId ?? null,
        provider: 'tobeseen',
        monitored_at: result.createdAt,
        source_version_id: event.currentVersion?.id ?? null,
        source_metadata: result.sourceMetadata ?? {},
      },
      { onConflict: 'collection_unit_id' },
    )
    .select('id')
    .single();
  if (error) throw new Error(`failed to persist ToBeSeen result: ${error.message}`);
  return data;
}

export async function restoreCollectionStore({
  credentialId = config.credentialId ?? 'local',
  opaqueCursor = config.opaqueCursor ?? false,
} = {}) {
  const store = new InMemoryCollectionStore();
  const read = async (table, scoped = false) => {
    const rows = [];
    const pageSize = 1000;
    for (let offset = 0; ; offset += pageSize) {
      let query = supabaseAdmin
        .from(table)
        .select('*')
        .order('id')
        .range(offset, offset + pageSize - 1);
      if (scoped) query = query.eq('credential_id', credentialId);
      const { data, error } = await query;
      if (error) throw new Error(`failed to restore ToBeSeen ${table}: ${error.message}`);
      rows.push(...(data ?? []));
      if ((data?.length ?? 0) < pageSize) return rows;
    }
  };
  const [allBatches, allUnits, allTasks, allOutbox, allEvents, state] = await Promise.all([
    read('rpa_batches'),
    read('collection_units', opaqueCursor),
    read('rpa_tasks', opaqueCursor),
    read('collection_outbox'),
    read('rpa_events', opaqueCursor),
    supabaseAdmin
      .from('rpa_sync_state')
      .select('cursor')
      .eq('credential_id', credentialId)
      .maybeSingle(),
  ]);
  if (state.error && opaqueCursor) throw new Error('failed to restore ToBeSeen cursor');
  const units = opaqueCursor
    ? allUnits
    : allUnits.filter((row) => !row.credential_id || row.credential_id === credentialId);
  const tasks = opaqueCursor
    ? allTasks
    : allTasks.filter((row) => !row.credential_id || row.credential_id === credentialId);
  const batchIds = new Set(units.map((row) => row.batch_id));
  const taskIds = new Set(tasks.map((row) => row.id));
  const batches = allBatches.filter((row) => batchIds.has(row.id));
  const outbox = allOutbox.filter((row) => taskIds.has(row.task_ref));
  const events = allEvents.filter((row) => taskIds.has(row.task_ref));
  for (const row of batches)
    store.insertBatch({
      id: row.id,
      organizationId: row.organization_id,
      brandId: row.brand_id,
      trackingRunId: row.tracking_run_id,
      clientRequestId: row.client_request_id,
      payloadHash: row.payload_hash,
      question: row.question,
      platforms: row.platforms,
      region: row.region,
      status: row.status,
      planDate: row.plan_date,
      createdAt: row.created_at,
    });
  for (const row of units)
    store.insertUnit({
      id: row.id,
      batchId: row.batch_id,
      organizationId: row.organization_id,
      brandId: row.brand_id,
      promptId: row.prompt_id,
      runId: row.run_id,
      platform: row.platform,
      region: row.requested_region,
      actualRegion: row.actual_region,
      status: row.status,
      retryable: row.retryable,
      retryCount: row.retry_count,
      slotKey: row.slot_key,
      slotDay: row.slot_day ?? row.plan_date,
      ordinal: row.ordinal ?? 0,
      eventId: row.event_id,
      resultId: row.prompt_result_id,
      error: row.error_message,
    });
  for (const row of tasks)
    store.insertTask({
      id: row.id,
      unitId: row.collection_unit_id,
      batchId: row.batch_id,
      organizationId: row.organization_id,
      promptId: row.prompt_id,
      requestedRegion: row.requested_region,
      instructionId: row.instruction_id,
      taskId: row.task_id,
      platform: row.platform,
      payload: row.request_payload,
      status: row.status,
      attempt: row.attempt,
      credentialId: row.credential_id,
      version: row.remote_version,
      activeVersion: row.active_version,
      nextRunAt: row.next_run_at,
      requestId: row.request_id,
    });
  for (const row of outbox)
    store.insertOutbox({
      id: row.id,
      taskId: row.task_ref,
      operation: row.operation,
      status: opaqueCursor && row.status === 'processing' ? 'unknown' : row.status,
      uniqueKey: row.unique_key,
      attempt: row.attempt,
      nextAttemptAt: row.next_attempt_at,
      leaseUntil: row.lease_until,
      error: row.last_error,
      deadLetter: row.dead_letter,
      recover: opaqueCursor && row.status === 'ready',
    });
  const currentVersions = new Map();
  const versionIds = events.map((row) => row.current_version_id).filter(Boolean);
  for (let offset = 0; opaqueCursor && offset < versionIds.length; offset += 200) {
    const { data: versions, error } = await supabaseAdmin
      .from('rpa_event_versions')
      .select('id, returned_at, result_hash')
      .in('id', versionIds.slice(offset, offset + 200));
    if (error) throw new Error('failed to restore ToBeSeen event versions');
    for (const version of versions ?? []) currentVersions.set(version.id, version);
  }
  for (const row of events) {
    const version = currentVersions.get(row.current_version_id);
    store.insertEvent({
      eventId: row.event_id,
      organizationId: row.organization_id,
      taskRef: row.task_ref,
      taskId: row.task_id,
      remoteTaskId: row.task_id,
      status: row.status,
      source: row.source,
      receivedAt: row.received_at,
      ...(version
        ? {
            resultHash: version.result_hash,
            returnedAt: version.returned_at,
            currentVersion: { id: version.id, returnedAt: version.returned_at, status: row.status },
          }
        : {}),
    });
  }
  const unitIds = units.map((row) => row.id);
  for (let offset = 0; offset < unitIds.length; offset += 200) {
    const { data: results, error: resultError } = await supabaseAdmin
      .from('prompt_results')
      .select(
        'id, brand_id, platform, response, citations, model_used, region, collection_unit_id, tracking_run_id, monitored_at, source_metadata',
      )
      .eq('provider', 'tobeseen')
      .in('collection_unit_id', unitIds.slice(offset, offset + 200));
    if (resultError) throw new Error(`failed to restore ToBeSeen results: ${resultError.message}`);
    for (const row of results ?? []) {
      store.results.set(row.id, {
        id: row.id,
        collectionUnitId: row.collection_unit_id,
        brandId: row.brand_id,
        platform: row.platform,
        text: row.response,
        citations: row.citations ?? [],
        model: row.model_used,
        actualRegion: row.region,
        sourceMetadata: row.source_metadata ?? {},
        createdAt: row.monitored_at,
      });
      const unit = store.getUnit(row.collection_unit_id);
      if (unit) unit.resultId = row.id;
    }
  }
  if (!state.error)
    store.cursor = opaqueCursor ? (state.data?.cursor ?? null) : Number(state.data?.cursor ?? 0);
  return store;
}

export async function restoreCollectionService(options = {}) {
  const store = await restoreCollectionStore(options);
  return makeCollectionService(store);
}

async function claimSupplierRetry(unit) {
  const { data, error } = await supabaseAdmin
    .from('collection_units')
    .update({ status: 'retry_unknown', retryable: false, retry_count: (unit.retryCount ?? 0) + 1 })
    .eq('id', unit.id)
    .eq('credential_id', config.credentialId)
    .eq('status', 'failed')
    .eq('retryable', true)
    .eq('retry_count', unit.retryCount ?? 0)
    .select('id')
    .maybeSingle();
  if (error) throw new Error('failed to claim ToBeSeen event retry');
  return Boolean(data);
}

async function claimSupplierCreate(outbox) {
  const { data, error } = await supabaseAdmin
    .from('collection_outbox')
    .update({ status: 'processing' })
    .eq('id', outbox.id)
    .eq('status', 'ready')
    .select('id')
    .maybeSingle();
  if (error) throw new Error('failed to claim ToBeSeen task creation');
  return Boolean(data);
}

function makeCollectionService(store) {
  return new CollectionService({
    ...config,
    store,
    admit: admitBatch,
    persist: persistBatchSnapshot,
    persistSync: persistSyncCursor,
    persistEvent,
    persistResult,
    ...(config.durableWrites
      ? { claimCreate: claimSupplierCreate, claimRetry: claimSupplierRetry }
      : {}),
  });
}

let collectionLifecycleTimer = null;
const recoveringSettlements = new Set();
async function recoverPendingSettlements() {
  const { data: runs, error } = await supabaseAdmin
    .from('tracking_runs')
    .select('id, brand_id, started_at, planned_tasks')
    .is('completed_at', null);
  if (error) throw new Error(`failed to restore tracking settlements: ${error.message}`);
  for (const run of runs ?? []) {
    if (recoveringSettlements.has(run.id)) continue;
    if (!Number.isInteger(run.planned_tasks) || run.planned_tasks < 0) {
      console.warn(
        `[tobeseen] tracking run ${run.id} has no durable complete plan; settlement paused. Drain untagged prompt_results and cloro_pending_tasks or assign them by a reliable task/run key before enabling settlement recovery.`,
      );
      continue;
    }
    recoveringSettlements.add(run.id);
    const settled = await settleTrackingRun({
      brandId: run.brand_id,
      runId: run.id,
      startedAt: run.started_at,
      plannedTasks: run.planned_tasks,
    }).catch(() => ({ lateStamp: null }));
    if (!settled.lateStamp) recoveringSettlements.delete(run.id);
    else settled.lateStamp.finally(() => recoveringSettlements.delete(run.id));
  }
}
export async function startCollectionLifecycle({ intervalMs = 60_000 } = {}) {
  if (!collectionService.enabled || collectionLifecycleTimer) return null;
  let restored = false;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (!restored) {
        collectionService.store = await restoreCollectionStore();
        collectionService.storeReady = restored = true;
      }
      for (const operation of [
        () => collectionService.dispatchReady(),
        () => collectionService.sync(),
        recoverPendingSettlements,
      ]) {
        try {
          await operation();
        } catch (error) {
          console.error('[tobeseen] lifecycle operation failed', error);
        }
      }
    } catch (error) {
      console.error('[tobeseen] restore failed', error);
    } finally {
      running = false;
    }
  };
  await tick();
  collectionLifecycleTimer = setInterval(tick, intervalMs);
  collectionLifecycleTimer.unref?.();
  return collectionLifecycleTimer;
}

export const collectionService = makeCollectionService();
collectionService.storeReady = !config.durableWrites;
