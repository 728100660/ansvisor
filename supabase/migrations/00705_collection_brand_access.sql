-- Collection reads follow the existing Selected/All brands and team grants
-- (00672), including when authenticated clients query PostgREST directly.
-- Keep the organization check and inherit each answer's scope from its unit.
drop policy if exists rpa_batches_member_select on public.rpa_batches;
create policy rpa_batches_member_select on public.rpa_batches for select to authenticated using (
  brand_id in (select public.user_brand_ids())
  and exists (select 1 from public.profiles p where p.id = auth.uid() and p.organization_id = rpa_batches.organization_id)
);

drop policy if exists collection_units_member_select on public.collection_units;
create policy collection_units_member_select on public.collection_units for select to authenticated using (
  brand_id in (select public.user_brand_ids())
  and exists (select 1 from public.profiles p where p.id = auth.uid() and p.organization_id = collection_units.organization_id)
);

drop policy if exists rpa_events_member_select on public.rpa_events;
create policy rpa_events_member_select on public.rpa_events for select to authenticated using (
  exists (
    select 1 from public.collection_units u
    where u.task_ref = rpa_events.task_ref and u.organization_id = rpa_events.organization_id
  )
);

drop policy if exists rpa_event_versions_member_select on public.rpa_event_versions;
create policy rpa_event_versions_member_select on public.rpa_event_versions for select to authenticated using (
  event_row_id in (select e.id from public.rpa_events e)
);

drop policy if exists rpa_evidence_member_select on public.rpa_evidence;
create policy rpa_evidence_member_select on public.rpa_evidence for select to authenticated using (
  version_id in (select v.id from public.rpa_event_versions v)
);
