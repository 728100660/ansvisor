-- ToBeSeen is an explicit workspace opt-in. Its included platforms have no
-- billing catalog rows. Wenxin keeps its existing purchased slots.
alter table public.organizations
  add column tobeseen_enabled boolean not null default false;

create function public.guard_tobeseen_enabled()
returns trigger language plpgsql set search_path = '' as $$
begin
  if not (select rolbypassrls from pg_catalog.pg_roles where rolname = current_user)
     and ((tg_op = 'INSERT' and new.tobeseen_enabled)
       or (tg_op = 'UPDATE' and new.tobeseen_enabled is distinct from old.tobeseen_enabled)) then
    raise exception 'organization column is managed server-side and cannot be set from the client'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger organizations_guard_tobeseen_enabled
  before insert or update on public.organizations
  for each row execute function public.guard_tobeseen_enabled();

create function public.domestic_included_platforms()
returns text[] language sql immutable set search_path = '' as $$
  select array['doubao-web', 'deepseek-web', 'kimi-web', 'qianwen-web', 'yuanbao-web'];
$$;

create function public.paid_wenxin_slot_limit(org public.organizations)
returns integer language sql immutable set search_path = '' as $$
  select case
    when org.plan in ('growth', 'enterprise') and org.subscription_status in ('active', 'trialing')
      and jsonb_typeof(org.add_on_slots -> 'wenxin-web') = 'number'
    then greatest((org.add_on_slots ->> 'wenxin-web')::integer, 0)
    else 0
  end;
$$;

-- These read the same limits as planFromOrgRow and runPlan, before any
-- platform purchase raises the workspace's aggregate maxPrompts.
create function public.tobeseen_slot_limit(org public.organizations, platform_id text)
returns integer language sql immutable set search_path = '' as $$
  select case
    when not org.tobeseen_enabled or org.plan not in ('growth', 'enterprise')
      or org.subscription_status not in ('active', 'trialing') then 0
    when platform_id = 'wenxin-web' then public.paid_wenxin_slot_limit(org)
    when org.subscription_status <> 'active' or org.trial_without_card
      or not (platform_id = any(public.domestic_included_platforms())) then 0
    when org.plan = 'growth' then 250 + greatest(org.add_on_prompts, 0)
    else coalesce((org.plan_overrides ->> 'maxPrompts')::integer, 3000)
  end;
$$;

create function public.collection_original_platform_limit(org public.organizations)
returns integer language sql immutable set search_path = '' as $$
  select case
    when org.subscription_status not in ('active', 'trialing') then 2
    when org.trial_without_card and org.no_card_trial_plan = 'growth' then 3
    when org.plan = 'growth' then 5
    when org.plan = 'enterprise'
      then coalesce((org.plan_overrides ->> 'maxPlatforms')::integer, 6)
    else 2
  end;
$$;

-- Brand edits and location allocations take the same workspace lock. Read
-- after taking it so concurrent edits see slots and configurations committed
-- by the previous transaction.
create function public.guard_brand_collection_platforms()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  org public.organizations;
  target_org_id uuid;
  target_demo boolean;
  original_count integer;
  original_limit integer;
  domestic boolean;
begin
  if not new.is_enabled or new.platform = 'chatgpt-shopping' then return new; end if;
  if tg_op = 'UPDATE' and old.is_enabled and old.platform = new.platform
      and old.brand_id = new.brand_id then return new; end if;

  if auth.role() = 'authenticated' and not public.can_access_brand(new.brand_id) then
    raise exception 'Brand not available' using errcode = '42501';
  end if;
  select organization_id, is_demo into target_org_id, target_demo
    from public.brands where id = new.brand_id;
  if target_org_id is null or target_demo then return new; end if;
  perform pg_advisory_xact_lock(hashtextextended('collection_admission:' || target_org_id, 0));
  select * into org from public.organizations where id = target_org_id for share;

  domestic := new.platform = any(public.domestic_included_platforms());
  if domestic or new.platform = 'wenxin-web' then
    if (case when new.platform = 'wenxin-web' then public.paid_wenxin_slot_limit(org)
        else public.tobeseen_slot_limit(org, new.platform) end) = 0 then
      raise exception 'This platform is unavailable on the current plan' using errcode = '23514';
    end if;
  end if;

  -- These five distinct IDs are limited by the existing (brand, platform)
  -- unique key. Every other enabled platform uses the original allowance.
  if org.tobeseen_enabled or new.platform = 'wenxin-web' then
    original_limit := public.collection_original_platform_limit(org);
    select count(distinct platform) into original_count
      from public.brand_platforms
      where brand_id = new.brand_id and is_enabled and id <> new.id
        and platform <> new.platform and platform <> 'chatgpt-shopping'
        and not (platform = any(public.domestic_included_platforms()));
    if original_limit >= 0 and original_count + (case when domestic then 0 else 1 end) > original_limit then
      raise exception 'Plan limit reached: maximum % for original platforms', original_limit
        using errcode = '23514';
    end if;
  end if;
  return new;
end;
$$;

create trigger brand_platforms_guard_collection
  before insert or update of is_enabled, platform, brand_id on public.brand_platforms
  for each row execute function public.guard_brand_collection_platforms();

-- Release active locations when a brand stops collecting on a platform.
-- Keep the prompt's choice waiting so enabling the brand cannot restart it.
create function public.wait_disabled_collection_platform()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  org_id uuid;
  workspace_enabled boolean;
begin
  if not old.is_enabled then return null; end if;
  if tg_op = 'UPDATE' and new.is_enabled and new.brand_id = old.brand_id
      and new.platform = old.platform then return null; end if;
  if not (old.platform = any(public.domestic_included_platforms()) or old.platform = 'wenxin-web')
    then return null; end if;
  if auth.role() = 'authenticated' and not public.can_access_brand(old.brand_id) then
    raise exception 'Brand not available' using errcode = '42501';
  end if;
  select b.organization_id, o.tobeseen_enabled into org_id, workspace_enabled from public.brands b
    join public.organizations o on o.id = b.organization_id
    where b.id = old.brand_id and not b.is_demo;
  if org_id is null then return null; end if;
  -- Legacy workspaces can delete Wenxin configurations as before. An explicit
  -- disable still revokes collection, including after switching off ToBeSeen.
  if old.platform = 'wenxin-web' and not workspace_enabled and tg_op = 'DELETE' then
    return null;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('collection_admission:' || org_id, 0));

  update public.prompts p
    set platforms = array_remove(p.platforms, old.platform),
        waiting_platforms = p.waiting_platforms || array[old.platform],
        is_active = case when p.platforms <@ array[old.platform, 'chatgpt-shopping']
          and coalesce(cardinality(p.models), 0) = 0 then false else p.is_active end,
        waiting_since = case when p.is_active
          and p.platforms <@ array[old.platform, 'chatgpt-shopping']
          and coalesce(cardinality(p.models), 0) = 0 then now() else p.waiting_since end
    from public.prompt_sets ps
    where p.prompt_set_id = ps.id and ps.brand_id = old.brand_id
      and old.platform = any(p.platforms);
  return null;
end;
$$;

create trigger brand_platforms_wait_disabled_collection
  after update of is_enabled, platform, brand_id or delete on public.brand_platforms
  for each row execute function public.wait_disabled_collection_platform();

-- A replacement is atomic, including the existing brand_platforms RLS.
create function public.replace_brand_platforms(p_brand_id uuid, p_platforms jsonb)
returns setof public.brand_platforms language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(
    'collection_admission:' || (select organization_id from public.brands where id = p_brand_id), 0
  ));
  -- Omitting an explicitly disabled Wenxin row cannot restore legacy access.
  delete from public.brand_platforms bp where bp.brand_id = p_brand_id
    and (bp.platform <> 'wenxin-web' or bp.is_enabled)
    and not exists (
      select 1 from jsonb_to_recordset(p_platforms) as p(platform text)
      where p.platform = bp.platform
    );
  update public.brand_platforms bp set is_enabled = false
    from jsonb_to_recordset(p_platforms) as p(platform text, is_enabled boolean)
    where bp.brand_id = p_brand_id and bp.platform = p.platform and bp.is_enabled and not p.is_enabled;
  return query
    insert into public.brand_platforms(brand_id, platform, is_enabled, check_frequency, api_model)
      select p_brand_id, p.platform, p.is_enabled, p.check_frequency, p.api_model
        from jsonb_to_recordset(p_platforms)
          as p(platform text, is_enabled boolean, check_frequency text, api_model text)
    on conflict (brand_id, platform) do update
      set is_enabled = excluded.is_enabled,
          check_frequency = excluded.check_frequency,
          api_model = excluded.api_model
    returning *;
end;
$$;

-- Keep explicit legacy Wenxin settings visible with the switch off. A
-- missing brand setting leaves legacy paid Wenxin available.
create function public.brand_tobeseen_platforms(p_brand_id uuid)
returns table(platform text, enabled boolean, admitted boolean, slot_limit integer, explicitly_disabled boolean)
language sql stable set search_path = '' as $$
  select candidate.platform,
    coalesce(bp.is_enabled, false),
    coalesce(bp.is_enabled, false)
      and capacity.slots <> 0
      and (not o.tobeseen_enabled or public.collection_original_platform_limit(o) < 0
        or original.used <= public.collection_original_platform_limit(o)),
    capacity.slots,
    coalesce(not bp.is_enabled, false)
  from public.brands b
  join public.organizations o on o.id = b.organization_id
  cross join lateral unnest(public.domestic_included_platforms() || array['wenxin-web'])
    as candidate(platform)
  cross join lateral (
    select case when candidate.platform = 'wenxin-web'
      then public.paid_wenxin_slot_limit(o)
      else public.tobeseen_slot_limit(o, candidate.platform) end as slots
  ) capacity
  cross join lateral (
    select count(distinct p.platform) as used from public.brand_platforms p
    where p.brand_id = b.id and p.is_enabled and p.platform <> 'chatgpt-shopping'
      and not (p.platform = any(public.domestic_included_platforms()))
  ) original
  left join public.brand_platforms bp on bp.brand_id = b.id and bp.platform = candidate.platform
  where b.id = p_brand_id and not b.is_demo
    and (bp.is_enabled or (candidate.platform = 'wenxin-web' and bp.id is not null)
      or (o.tobeseen_enabled and capacity.slots <> 0));
$$;

revoke all on function public.replace_brand_platforms(uuid, jsonb) from public, anon;
grant execute on function public.replace_brand_platforms(uuid, jsonb) to authenticated, service_role;
revoke all on function public.brand_tobeseen_platforms(uuid) from public, anon;
grant execute on function public.brand_tobeseen_platforms(uuid) to authenticated, service_role;

create function public.allocate_tobeseen_prompt_slots()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  target_brand_id uuid;
  target_org_id uuid;
  target_demo boolean;
  guarded text[];
  candidates text[];
  platform_id text;
  slots integer;
  locations numeric;
  old_locations numeric;
  used numeric;
  weekly_allowed boolean;
  resuming boolean := false;
  restoring boolean := false;
  workspace_enabled boolean;
  wenxin_revoked boolean;
  org public.organizations;
begin
  guarded := public.domestic_included_platforms() || array['wenxin-web'];
  if tg_op = 'UPDATE' then
    resuming := not old.is_active and new.is_active;
    restoring := resuming and new.platforms <@ array['chatgpt-shopping']
      and coalesce(cardinality(new.models), 0) = 0;
  end if;
  if not (new.platforms && guarded) and not resuming then return new; end if;
  if tg_op = 'UPDATE' and new.platforms is not distinct from old.platforms
      and not ('wenxin-web' = any(new.platforms))
      and new.is_active is not distinct from old.is_active
      and new.regions is not distinct from old.regions
      and new.daily_runs is not distinct from old.daily_runs
      and new.tracking_frequency is not distinct from old.tracking_frequency
      and new.prompt_set_id = old.prompt_set_id then return new; end if;

  select b.id, b.organization_id, b.is_demo into target_brand_id, target_org_id, target_demo
    from public.prompt_sets ps join public.brands b on b.id = ps.brand_id
    where ps.id = new.prompt_set_id;
  if target_org_id is null or target_demo then return new; end if;

  if auth.role() = 'authenticated' and not public.can_access_brand(target_brand_id) then
    raise exception 'Brand not available' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('collection_admission:' || target_org_id, 0));
  select * into org from public.organizations where id = target_org_id for share;
  workspace_enabled := org.tobeseen_enabled;
  weekly_allowed := public.weekly_tracking_allowed(org.plan, org.weekly_tracking);
  locations := greatest(coalesce(cardinality(new.regions), 0), 1)
    * case when new.tracking_frequency = 'weekly' and weekly_allowed
        then 1::numeric / public.weekly_prompt_divisor() else new.daily_runs end;
  if tg_op = 'UPDATE' then
    old_locations := greatest(coalesce(cardinality(old.regions), 0), 1)
      * case when old.tracking_frequency = 'weekly' and weekly_allowed
          then 1::numeric / public.weekly_prompt_divisor() else old.daily_runs end;
  end if;
  candidates := new.platforms || (case when restoring then new.waiting_platforms else '{}' end);

  for platform_id in select distinct p
    from unnest(candidates) p where p = any(guarded)
  loop
    if platform_id = 'wenxin-web' and not workspace_enabled then
      select eligible.explicitly_disabled into wenxin_revoked
        from public.brand_tobeseen_platforms(target_brand_id) eligible
        where eligible.platform = platform_id;
      if wenxin_revoked then
        if not resuming and (tg_op = 'INSERT' or not (platform_id = any(old.platforms))
            or new.prompt_set_id <> old.prompt_set_id) then
          raise exception 'Platform % is unavailable for this brand', platform_id
            using errcode = '23514';
        end if;
        slots := 0;
      elsif resuming then
        slots := public.paid_wenxin_slot_limit(org);
      else
        -- Keep the ordinary legacy route's existing save and slot behavior.
        continue;
      end if;
    else
      select eligible.slot_limit into slots
        from public.brand_tobeseen_platforms(target_brand_id) eligible
        where eligible.platform = platform_id and eligible.admitted;
    end if;
    if coalesce(slots, 0) = 0 then
      -- Keep a previously selected platform recoverable after a downgrade or
      -- switch-off. A newly selected platform requires explicit admission.
      if tg_op = 'INSERT' or not (platform_id = any(old.platforms || old.waiting_platforms))
          or new.prompt_set_id <> old.prompt_set_id then
        raise exception 'Platform % is unavailable for this brand', platform_id
          using errcode = '23514';
      end if;
    else
      -- A repeated save or a weighted usage reduction keeps an allocation,
      -- even while a separate plan-change pass settles a reduced allowance.
      if tg_op = 'UPDATE' and old.is_active and new.is_active
          and old.prompt_set_id = new.prompt_set_id and platform_id = any(old.platforms)
          and locations <= old_locations then
        continue;
      end if;
      if slots >= 0 and new.is_active then
        -- Match 00659's daily runs and weekly fractions. Comparing their sum
        -- to the integer limit also enforces its final ceiling exactly.
        select coalesce(sum(greatest(coalesce(cardinality(p.regions), 0), 1)
          * case when p.tracking_frequency = 'weekly' and weekly_allowed
              then 1::numeric / public.weekly_prompt_divisor() else p.daily_runs end), 0)
          into used
          from public.prompts p
          join public.prompt_sets ps on ps.id = p.prompt_set_id
          join public.brands b on b.id = ps.brand_id
          where b.organization_id = target_org_id and not b.is_demo and p.is_active
            and platform_id = any(p.platforms) and p.id <> new.id;
      else
        used := 0;
      end if;
      if slots < 0 or not new.is_active or used + locations <= slots then
        if restoring and not (platform_id = any(new.platforms)) then
          new.platforms := array_append(new.platforms, platform_id);
        end if;
        new.waiting_platforms := array_remove(new.waiting_platforms, platform_id);
        continue;
      end if;
    end if;

    new.platforms := array_remove(new.platforms, platform_id);
    if not (platform_id = any(new.waiting_platforms)) then
      new.waiting_platforms := array_append(new.waiting_platforms, platform_id);
    end if;
  end loop;

  if new.is_active and new.platforms <@ array['chatgpt-shopping']
      and coalesce(cardinality(new.models), 0) = 0
      and (resuming or new.waiting_platforms && guarded) then
    new.is_active := false;
    if tg_op = 'UPDATE' then new.waiting_since := old.waiting_since; end if;
    new.waiting_since := coalesce(new.waiting_since, now());
  elsif resuming then
    new.waiting_since := null;
  end if;
  return new;
end;
$$;

create trigger prompts_allocate_tobeseen_slots
  before insert or update of platforms, regions, is_active, prompt_set_id, daily_runs, tracking_frequency on public.prompts
  for each row execute function public.allocate_tobeseen_prompt_slots();

-- Apply an entire selection under one organization lock. The invoker's
-- prompts policies still decide which rows it can update. Input order and
-- executor plans cannot give a newer prompt priority over an older one.
create function public.allocate_prompt_batch(p_prompt_ids uuid[], p_add_platforms text[] default null)
returns table(id uuid, is_active boolean, changed boolean, enabled boolean, waiting boolean, prompt jsonb)
language plpgsql set search_path = '' as $$
declare
  org_id uuid;
  org_count integer;
  prior public.prompts;
  saved public.prompts;
begin
  select count(distinct b.organization_id), min(b.organization_id::text)::uuid
    into org_count, org_id
    from public.prompts p join public.prompt_sets ps on ps.id = p.prompt_set_id
    join public.brands b on b.id = ps.brand_id
    where p.id = any(p_prompt_ids);
  if org_count = 0 then return; end if;
  if org_count <> 1 then
    raise exception 'Selected prompts must be in one organization' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('collection_admission:' || org_id, 0));

  for prior in
    select p.* from public.prompts p join public.prompt_sets ps on ps.id = p.prompt_set_id
    join public.brands b on b.id = ps.brand_id
    where p.id = any(p_prompt_ids) and b.organization_id = org_id
    order by p.created_at, p.id
  loop
    if p_add_platforms is null then
      if prior.is_active then
        return query select prior.id, true, false, false, false, to_jsonb(prior);
        continue;
      end if;
      return query
        update public.prompts p set is_active = true, waiting_since = null
        where p.id = prior.id and not p.is_active
        returning p.id, p.is_active, p.is_active, p.is_active, p.waiting_since is not null, to_jsonb(p);
      continue;
    end if;
    if p_add_platforms <@ prior.platforms then
      return query select prior.id, prior.is_active, false, false, false, null::jsonb;
      continue;
    end if;
    update public.prompts p
      set platforms = p.platforms || array(
        select distinct added from unnest(p_add_platforms) added where not (added = any(p.platforms))
      ),
      waiting_platforms = array(
        select item from unnest(p.waiting_platforms) item where not (item = any(p_add_platforms))
      )
    where p.id = prior.id returning p.* into saved;
    if not found then continue; end if;
    return query select saved.id, saved.is_active,
      saved.platforms is distinct from prior.platforms
        or not (saved.waiting_platforms <@ prior.waiting_platforms),
      exists (select 1 from unnest(p_add_platforms) item
        where item = any(saved.platforms) and not (item = any(prior.platforms))),
      saved.waiting_platforms && p_add_platforms, null::jsonb;
  end loop;
end;
$$;

revoke all on function public.allocate_prompt_batch(uuid[], text[]) from public, anon;
grant execute on function public.allocate_prompt_batch(uuid[], text[]) to authenticated, service_role;

notify pgrst, 'reload schema';
