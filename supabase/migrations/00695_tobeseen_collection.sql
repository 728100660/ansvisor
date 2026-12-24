-- ToBeSeen WEB FAST collection lifecycle. This migration only adds local ledger
-- tables and nullable result provenance. No supplier credentials, prices, or
-- billing rows are created here.

alter table public.prompt_results
  add column if not exists collection_unit_id uuid,
  add column if not exists tracking_run_id uuid,
  add column if not exists provider text,
  add column if not exists monitored_at timestamptz,
  add column if not exists source_version_id uuid,
  add column if not exists source_metadata jsonb;

-- Full-run settlement must survive a worker restart. These counters are the
-- immutable plan written before execution starts, so recovery never guesses
-- from domestic collection_units or mixes another run's results by brand/time.
alter table public.tracking_runs
  add column if not exists planned_tasks integer,
  add column if not exists planned_domestic_tasks integer,
  add column if not exists planned_overseas_rpa_tasks integer,
  add column if not exists planned_api_tasks integer;

-- The runtime uses `on conflict (collection_unit_id)` for the first projection
-- and every replay.  A partial index cannot be inferred by that conflict
-- target, so keep the nullable column's ordinary unique index. PostgreSQL
-- permits multiple NULL values in a unique index, while every domestic result
-- remains one row per collection unit.
drop index if exists public.prompt_results_collection_unit_uidx;
create unique index if not exists prompt_results_collection_unit_uidx
  on public.prompt_results(collection_unit_id);

do $$
begin
  if to_regclass('public.cloro_pending_tasks') is not null then
    execute 'alter table public.cloro_pending_tasks add column if not exists tracking_run_id uuid references public.tracking_runs(id) on delete set null';
  end if;
end
$$;

create table if not exists public.rpa_batches (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  brand_id uuid not null references public.brands(id) on delete cascade,
  tracking_run_id uuid references public.tracking_runs(id) on delete set null,
  client_request_id text not null,
  payload_hash text not null,
  question text not null,
  platforms text[] not null,
  region text,
  plan_date date not null,
  status text not null default 'reserved' check (status in ('reserved','processing','completed','failed','cancelled')),
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(organization_id, client_request_id)
);

create table if not exists public.rpa_tasks (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  batch_id uuid not null references public.rpa_batches(id) on delete cascade,
  collection_unit_id uuid not null,
  credential_id text not null default 'local',
  instruction_id uuid not null,
  prompt_id uuid references public.prompts(id) on delete set null,
  prompt_version text,
  requested_region text,
  plan_date date,
  task_id text,
  platform text not null,
  request_payload jsonb not null,
  payload_hash text not null,
  status text not null default 'queued',
  remote_version integer,
  active_version integer,
  next_run_at timestamptz,
  request_id text,
  attempt integer not null default 1,
  error_code text,
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(credential_id, instruction_id),
  unique(credential_id, task_id)
);

create table if not exists public.collection_units (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  brand_id uuid not null references public.brands(id) on delete cascade,
  batch_id uuid not null references public.rpa_batches(id) on delete cascade,
  prompt_id uuid references public.prompts(id) on delete set null,
  run_id uuid references public.tracking_runs(id) on delete set null,
  provider text not null default 'tobeseen',
  platform text not null,
  requested_region text,
  actual_region text,
  plan_date date not null,
  slot_key text not null,
  slot_day date not null,
  ordinal integer not null default 0,
  status text not null default 'reserved',
  retryable boolean not null default false,
  retry_count integer not null default 0,
  deadline timestamptz,
  task_ref uuid,
  credential_id text not null default 'local',
  event_id text,
  prompt_result_id uuid,
  error_code text,
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(organization_id, brand_id, prompt_id, platform, requested_region, slot_day, ordinal),
  unique(organization_id, slot_key)
);

-- Feed 00692's existing automatic retry pass atomically with a failed
-- collection unit. Replaying a snapshot cannot schedule another retry.
create function public.record_collection_unit_miss()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.status <> 'failed' or new.prompt_id is null
      or new.slot_day <> (now() at time zone 'utc')::date then return null; end if;
  if tg_op = 'UPDATE' and old.status = 'failed' then return null; end if;
  perform public.record_tracking_miss(
    new.brand_id, new.prompt_id, new.platform, new.requested_region, 'failed',
    interval '20 minutes', case when new.retryable then 2 else 0 end
  );
  return null;
end;
$$;

create trigger collection_units_record_miss
  after insert or update of status on public.collection_units
  for each row execute function public.record_collection_unit_miss();

alter table public.rpa_tasks add constraint rpa_tasks_unit_fk
  foreign key (collection_unit_id) references public.collection_units(id) on delete cascade;
alter table public.collection_units add constraint collection_units_task_fk
  foreign key (task_ref) references public.rpa_tasks(id) on delete set null;
alter table public.collection_units add constraint collection_units_result_fk
  foreign key (prompt_result_id) references public.prompt_results(id) on delete set null;

create table if not exists public.rpa_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  credential_id text not null default 'local',
  event_id text not null,
  task_ref uuid references public.rpa_tasks(id) on delete set null,
  task_id text,
  status text not null,
  source text not null,
  received_at timestamptz not null default now(),
  current_version_id uuid,
  unique(credential_id, event_id)
);

create table if not exists public.rpa_event_versions (
  id uuid primary key default gen_random_uuid(),
  event_row_id uuid not null references public.rpa_events(id) on delete cascade,
  source text not null,
  event_type text,
  scheduled_at timestamptz,
  returned_at timestamptz,
  result_ready_at timestamptz,
  result_hash text,
  normalized_text text,
  conversation_field text,
  error_code text,
  error_message text,
  raw_payload jsonb not null,
  received_at timestamptz not null default now(),
  unique(event_row_id, returned_at, result_hash)
);
alter table public.rpa_events add constraint rpa_events_current_version_fk
  foreign key (current_version_id) references public.rpa_event_versions(id) on delete set null;

create table if not exists public.rpa_evidence (
  id uuid primary key default gen_random_uuid(),
  version_id uuid not null references public.rpa_event_versions(id) on delete cascade,
  kind text not null,
  ordinal integer not null default 0,
  url text,
  title text,
  site text,
  published_at timestamptz,
  expires_at timestamptz,
  fetch_status text,
  unique(version_id, kind, ordinal)
);

create table if not exists public.rpa_sync_state (
  credential_id text primary key,
  cursor text,
  ready_watermark timestamptz,
  lease_until timestamptz,
  version integer not null default 0,
  updated_at timestamptz not null default now()
);

create table if not exists public.collection_outbox (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  batch_id uuid not null references public.rpa_batches(id) on delete cascade,
  task_ref uuid not null references public.rpa_tasks(id) on delete cascade,
  operation text not null check (operation in ('create','sync','project','retry')),
  unique_key text not null unique,
  status text not null default 'ready',
  attempt integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  lease_until timestamptz,
  last_error text,
  dead_letter boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.collection_budget_reservations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  credential_id text not null default 'local',
  plan_date date not null,
  batch_id uuid not null references public.rpa_batches(id) on delete cascade,
  units integer not null check (units > 0),
  status text not null default 'reserved' check (status in ('reserved','released','consumed')),
  created_at timestamptz not null default now(),
  unique(batch_id),
  unique(organization_id, credential_id, plan_date, batch_id)
);

create unique index if not exists collection_units_daily_target_uidx on public.collection_units(organization_id, brand_id, coalesce(prompt_id, '00000000-0000-0000-0000-000000000000'::uuid), platform, coalesce(requested_region, ''), slot_day, ordinal);

-- Keep every cross-table write in one organization. Foreign keys protect row
-- existence, while these checks prevent a valid row from another tenant being
-- attached through a separately valid UUID.
create or replace function public.assert_rpa_organization()
returns trigger language plpgsql set search_path = '' as $$
declare parent_org uuid;
declare parent_brand uuid;
declare prompt_brand uuid;
begin
  if tg_table_name = 'rpa_tasks' then
    select organization_id into parent_org from public.rpa_batches where id = new.batch_id;
  elsif tg_table_name = 'collection_units' then
    select organization_id into parent_org from public.rpa_batches where id = new.batch_id;
  elsif tg_table_name = 'collection_outbox' then
    select organization_id into parent_org from public.rpa_batches where id = new.batch_id;
  elsif tg_table_name = 'rpa_events' then
    select organization_id into parent_org from public.rpa_tasks where id = new.task_ref;
  end if;
  if parent_org is not null and parent_org <> new.organization_id then
    raise exception 'RPA organization mismatch' using errcode = '42501';
  end if;
  if tg_table_name in ('rpa_batches', 'collection_units') then
    select organization_id into parent_org from public.brands where id = new.brand_id;
    if parent_org is null or parent_org <> new.organization_id then
      raise exception 'RPA brand organization mismatch' using errcode = '42501';
    end if;
  end if;
  if tg_table_name = 'rpa_tasks' then
    if new.prompt_id is not null then
      select b.brand_id into parent_brand from public.rpa_batches b where b.id = new.batch_id;
      select ps.brand_id into prompt_brand
        from public.prompts p join public.prompt_sets ps on ps.id = p.prompt_set_id
        where p.id = new.prompt_id;
      if prompt_brand is null or prompt_brand <> parent_brand then
        raise exception 'RPA prompt brand mismatch' using errcode = '42501';
      end if;
    end if;
  elsif tg_table_name = 'collection_units' then
    if new.prompt_id is not null then
      select ps.brand_id into prompt_brand
        from public.prompts p join public.prompt_sets ps on ps.id = p.prompt_set_id
        where p.id = new.prompt_id;
      if prompt_brand is null or prompt_brand <> new.brand_id then
        raise exception 'RPA prompt brand mismatch' using errcode = '42501';
      end if;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists rpa_tasks_organization_guard on public.rpa_tasks;
create constraint trigger rpa_tasks_organization_guard after insert or update on public.rpa_tasks
  deferrable initially immediate for each row execute function public.assert_rpa_organization();
drop trigger if exists rpa_batches_organization_guard on public.rpa_batches;
create constraint trigger rpa_batches_organization_guard after insert or update on public.rpa_batches
  deferrable initially immediate for each row execute function public.assert_rpa_organization();
drop trigger if exists collection_units_organization_guard on public.collection_units;
create constraint trigger collection_units_organization_guard after insert or update on public.collection_units
  deferrable initially immediate for each row execute function public.assert_rpa_organization();
drop trigger if exists collection_outbox_organization_guard on public.collection_outbox;
create constraint trigger collection_outbox_organization_guard after insert or update on public.collection_outbox
  deferrable initially immediate for each row execute function public.assert_rpa_organization();
drop trigger if exists rpa_events_organization_guard on public.rpa_events;
create constraint trigger rpa_events_organization_guard after insert or update on public.rpa_events
  deferrable initially immediate for each row execute function public.assert_rpa_organization();

-- A worker claims ready intents with SKIP LOCKED, making dispatch safe across
-- processes and allowing an expired lease to be recovered after a restart.
create or replace function public.claim_collection_outbox(p_batch_id uuid, p_limit integer default 50)
returns setof public.collection_outbox language plpgsql security definer set search_path = '' as $$
begin
  return query
    with picked as (
      select id from public.collection_outbox
      where batch_id = p_batch_id and status = 'ready'
        and next_attempt_at <= now()
        and (lease_until is null or lease_until < now())
      order by created_at, id
      for update skip locked limit greatest(p_limit, 1)
    )
    update public.collection_outbox o
      set status = 'processing', lease_until = now() + interval '2 minutes',
          attempt = o.attempt + 1, updated_at = now()
      from picked where o.id = picked.id
      returning o.*;
end;
$$;

revoke all on function public.claim_collection_outbox(uuid, integer) from public, anon, authenticated;
grant execute on function public.claim_collection_outbox(uuid, integer) to service_role;

create or replace function public.reserve_collection_budget(
  p_batch_id uuid, p_organization_id uuid, p_credential_id text, p_plan_date date,
  p_units integer, p_limit integer
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare already integer;
begin
  if p_units <= 0 or p_limit < 0 then return false; end if;
  perform pg_advisory_xact_lock(hashtextextended(
    'collection_budget:' || p_organization_id || ':' || p_credential_id || ':' || p_plan_date, 0));
  if exists (select 1 from public.collection_budget_reservations where batch_id = p_batch_id and status = 'reserved') then
    return true;
  end if;
  select coalesce(sum(units), 0) into already
    from public.collection_budget_reservations
    where organization_id = p_organization_id and credential_id = p_credential_id
      and plan_date = p_plan_date and status = 'reserved';
  if already + p_units > p_limit then return false; end if;
  insert into public.collection_budget_reservations(organization_id, credential_id, plan_date, batch_id, units)
    values (p_organization_id, p_credential_id, p_plan_date, p_batch_id, p_units)
    on conflict (batch_id) do update set status = 'reserved';
  return true;
end;
$$;

revoke all on function public.reserve_collection_budget(uuid, uuid, text, date, integer, integer) from public, anon, authenticated;
grant execute on function public.reserve_collection_budget(uuid, uuid, text, date, integer, integer) to service_role;

create or replace function public.persist_rpa_batch_snapshot(p_snapshot jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare unit jsonb; task jsonb; outbox jsonb;
  credential text := coalesce(nullif(p_snapshot->>'credentialId',''), 'local');
begin
  if credential <> 'local' then
    perform pg_advisory_xact_lock(hashtextextended('collection-intent:' || (p_snapshot->>'organizationId'), 0));
  end if;
  insert into public.rpa_batches(
    id, organization_id, brand_id, tracking_run_id, client_request_id, payload_hash,
    question, platforms, region, plan_date, status, created_at, updated_at
  ) values (
    (p_snapshot->>'id')::uuid, (p_snapshot->>'organizationId')::uuid,
    (p_snapshot->>'brandId')::uuid, nullif(p_snapshot->>'trackingRunId','')::uuid,
    p_snapshot->>'clientRequestId', p_snapshot->>'payloadHash', p_snapshot->>'question',
    array(select jsonb_array_elements_text(p_snapshot->'platforms')),
    nullif(p_snapshot->>'region',''), (p_snapshot->>'planDate')::date,
    p_snapshot->>'status', coalesce((p_snapshot->>'createdAt')::timestamptz, now()), now()
  ) on conflict (id) do update set status = excluded.status, updated_at = now();
  for unit in select * from jsonb_array_elements(coalesce(p_snapshot->'units','[]'::jsonb)) loop
    if credential <> 'local' and not exists (
      select 1 from public.collection_units where id = (unit->>'id')::uuid
    ) and exists (
      select 1 from public.collection_units previous
      join public.rpa_batches previous_batch on previous_batch.id = previous.batch_id
      where previous.organization_id = (p_snapshot->>'organizationId')::uuid
        and previous.brand_id = (p_snapshot->>'brandId')::uuid
        and previous.platform = unit->>'platform'
        and previous.requested_region is not distinct from nullif(unit->>'region','')
        and previous.prompt_id is not distinct from nullif(unit->>'promptId','')::uuid
        and (previous.prompt_id is not null or previous_batch.question = p_snapshot->>'question')
        and previous.credential_id <> 'local'
        and previous.status in ('reserved','submission_unknown')
    ) then
      raise exception 'a previous collection submission for this target is still unresolved' using errcode = '23505';
    end if;
    insert into public.collection_units(
      id, organization_id, brand_id, batch_id, prompt_id, provider, platform,
      run_id, requested_region, actual_region, plan_date, slot_key, slot_day, ordinal, status, retryable, retry_count,
      task_ref, event_id, prompt_result_id, error_message, credential_id, updated_at
    ) values (
      (unit->>'id')::uuid, (p_snapshot->>'organizationId')::uuid, (p_snapshot->>'brandId')::uuid,
      (p_snapshot->>'id')::uuid, nullif(unit->>'promptId','')::uuid, 'tobeseen',
      unit->>'platform', nullif(unit->>'runId','')::uuid, nullif(unit->>'region',''),
      nullif(unit->>'actualRegion',''), (p_snapshot->>'planDate')::date,
      unit->>'slotKey', coalesce(nullif(unit->>'slotDay', '')::date, (p_snapshot->>'planDate')::date),
      coalesce((unit->>'ordinal')::integer, 0), unit->>'status', coalesce((unit->>'retryable')::boolean,false),
      coalesce((unit->>'retryCount')::integer,0), nullif(unit->>'taskRef','')::uuid,
      unit->>'eventId', nullif(unit->>'resultId','')::uuid,
      unit->>'error', credential, now()
    ) on conflict (id) do update set status = excluded.status, event_id = excluded.event_id,
      prompt_result_id = excluded.prompt_result_id, error_message = excluded.error_message,
      actual_region = excluded.actual_region, retryable = excluded.retryable, retry_count = excluded.retry_count, updated_at = now()
      where collection_units.credential_id = excluded.credential_id
        and collection_units.retry_count <= excluded.retry_count
        and (credential = 'local' or collection_units.status <> 'succeeded' or excluded.status = 'succeeded');
  end loop;
  for task in select * from jsonb_array_elements(coalesce(p_snapshot->'units','[]'::jsonb)) loop
    if task ? 'task' and task->'task' is not null then
      insert into public.rpa_tasks(
      id, organization_id, batch_id, collection_unit_id, instruction_id, task_id,
        prompt_id, requested_region, plan_date, platform, request_payload, payload_hash, status, attempt,
        credential_id, remote_version, active_version, next_run_at, request_id, updated_at
      ) values (
        (task->'task'->>'id')::uuid, (p_snapshot->>'organizationId')::uuid, (p_snapshot->>'id')::uuid,
        (task->>'id')::uuid, (task->'task'->>'instructionId')::uuid, task->'task'->>'taskId',
        nullif(task->'task'->>'promptId','')::uuid, nullif(task->'task'->>'requestedRegion','') ,
        (p_snapshot->>'planDate')::date,
        task->'task'->>'platform', task->'task'->'payload', md5(task->'task'->>'instructionId'),
        task->'task'->>'status', coalesce((task->'task'->>'attempt')::integer,1), credential,
        (task->'task'->>'version')::integer, (task->'task'->>'activeVersion')::integer,
        (task->'task'->>'nextRunAt')::timestamptz, task->'task'->>'requestId', now()
      ) on conflict (id) do update set task_id = excluded.task_id, status = excluded.status,
        remote_version = excluded.remote_version, active_version = excluded.active_version,
        next_run_at = excluded.next_run_at, request_id = excluded.request_id, updated_at = now()
        where rpa_tasks.credential_id = excluded.credential_id
          and (rpa_tasks.task_id is null or rpa_tasks.task_id = excluded.task_id);
      update public.collection_units set task_ref = (task->'task'->>'id')::uuid, updated_at = now()
        where id = (task->>'id')::uuid;
    end if;
  end loop;
  for outbox in select * from jsonb_array_elements(coalesce(p_snapshot->'outbox','[]'::jsonb)) loop
    insert into public.collection_outbox(
      id, organization_id, batch_id, task_ref, operation, unique_key, status,
      attempt, next_attempt_at, lease_until, last_error, dead_letter, updated_at
    ) values (
      (outbox->>'id')::uuid, (p_snapshot->>'organizationId')::uuid, (p_snapshot->>'id')::uuid,
      (outbox->>'taskId')::uuid, outbox->>'operation', outbox->>'uniqueKey',
      outbox->>'status', coalesce((outbox->>'attempt')::integer,0),
      coalesce((outbox->>'nextAttemptAt')::timestamptz, now()),
      nullif(outbox->>'leaseUntil','')::timestamptz, outbox->>'error',
      coalesce((outbox->>'deadLetter')::boolean,false), now()
    ) on conflict (unique_key) do update set status = excluded.status,
      attempt = excluded.attempt, lease_until = excluded.lease_until,
      last_error = excluded.last_error, updated_at = now()
      where credential = 'local' or (
        (excluded.status <> 'ready' or collection_outbox.status = 'ready')
        and (collection_outbox.status <> 'done' or excluded.status = 'done')
      );
  end loop;
end;
$$;

revoke all on function public.persist_rpa_batch_snapshot(jsonb) from public, anon, authenticated;
grant execute on function public.persist_rpa_batch_snapshot(jsonb) to service_role;

create or replace function public.claim_rpa_sync_lease(p_credential_id text, p_seconds integer default 60)
returns public.rpa_sync_state language plpgsql security definer set search_path = '' as $$
declare state public.rpa_sync_state;
begin
  insert into public.rpa_sync_state(credential_id, lease_until)
    values (p_credential_id, now() + make_interval(secs => greatest(p_seconds, 1)))
    on conflict (credential_id) do update
      set lease_until = now() + make_interval(secs => greatest(p_seconds, 1)),
          updated_at = now()
      where public.rpa_sync_state.lease_until is null or public.rpa_sync_state.lease_until < now()
    returning * into state;
  if state.credential_id is null then
    select * into state from public.rpa_sync_state where credential_id = p_credential_id;
  end if;
  return state;
end;
$$;

revoke all on function public.claim_rpa_sync_lease(text, integer) from public, anon, authenticated;
grant execute on function public.claim_rpa_sync_lease(text, integer) to service_role;

create index if not exists collection_units_batch_status_idx on public.collection_units(batch_id, status);
create index if not exists collection_units_org_day_idx on public.collection_units(organization_id, plan_date);
create index if not exists rpa_events_task_idx on public.rpa_events(task_ref, received_at);
create index if not exists collection_outbox_due_idx on public.collection_outbox(status, next_attempt_at);

alter table public.rpa_batches enable row level security;
alter table public.collection_units enable row level security;
alter table public.rpa_tasks enable row level security;
alter table public.rpa_events enable row level security;
alter table public.rpa_event_versions enable row level security;
alter table public.rpa_evidence enable row level security;
alter table public.rpa_sync_state enable row level security;
alter table public.collection_outbox enable row level security;
alter table public.collection_budget_reservations enable row level security;

create policy rpa_batches_member_select on public.rpa_batches for select to authenticated using (
  exists (select 1 from public.profiles p where p.id = auth.uid() and p.organization_id = rpa_batches.organization_id)
);
create policy collection_units_member_select on public.collection_units for select to authenticated using (
  exists (select 1 from public.profiles p where p.id = auth.uid() and p.organization_id = collection_units.organization_id)
);
create policy rpa_events_member_select on public.rpa_events for select to authenticated using (
  exists (select 1 from public.profiles p where p.id = auth.uid() and p.organization_id = rpa_events.organization_id)
);
create policy rpa_event_versions_member_select on public.rpa_event_versions for select to authenticated using (
  exists (
    select 1 from public.rpa_events e
    join public.profiles p on p.organization_id = e.organization_id
    where e.id = rpa_event_versions.event_row_id and p.id = auth.uid()
  )
);
create policy rpa_evidence_member_select on public.rpa_evidence for select to authenticated using (
  exists (
    select 1 from public.rpa_event_versions v
    join public.rpa_events e on e.id = v.event_row_id
    join public.profiles p on p.organization_id = e.organization_id
    where v.id = rpa_evidence.version_id and p.id = auth.uid()
  )
);

grant select on public.rpa_batches, public.collection_units, public.rpa_events, public.rpa_event_versions, public.rpa_evidence to authenticated;
grant all on public.rpa_batches, public.collection_units, public.rpa_tasks, public.rpa_events, public.rpa_event_versions, public.rpa_evidence, public.rpa_sync_state, public.collection_outbox to service_role;
grant all on public.collection_budget_reservations to service_role;




