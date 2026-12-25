# Tracking-run recovery

`tracking_runs.planned_tasks` is the durable, immutable total for a full run. The worker writes it together with the domestic, overseas RPA, and direct API breakdown before settling. A resumed worker reuses an existing persisted plan, and startup recovery reads that plan directly. Runs without a persisted plan stay open and are logged for manual drain instead of being guessed from collection-unit counts.

Stop new tracking dispatch first, then let the old service drain its active tracking runs and Cloro work. Run this check before applying 00704. Both counts must be zero:

```sql
select
  (select count(*) from public.tracking_runs
   where completed_at is null) as uncompleted_runs,
  (select count(*) from public.cloro_pending_tasks) as cloro_inflight;
```

This query only uses tables and columns present before 00704. Keep the old service running while the counts drain, then stop it and apply the migration before starting the new service. If an old run cannot drain, resolve its pending work or leave dispatch disabled until it does. Do not assign a run ID from brand and time.

Apply 00704 and the 00705 collection brand-access policies before enabling the new service and authenticated collection reads. Then run the post-migration gate:

```sql
select
  (select count(*) from public.tracking_runs
   where completed_at is null and planned_tasks is null) as planless_open_runs,
  (select count(*) from public.cloro_pending_tasks
   where tracking_run_id is null) as untagged_cloro_inflight;
```

Both counts must be zero. The gate deliberately ignores untagged `prompt_results`, since sealed historical results predate `tracking_run_id` and do not belong to an open run. A planless open run or untagged Cloro task blocks the switch until it is resolved by an existing reliable task/run key or drained. `supabase/tests/tobeseen-run-drain-check.mjs` runs the exact pre- and post-migration queries on a minimal old schema, applies the checked-in 00704 migration, and confirms a completed historical null-run result does not affect the post-migration zero gate.

The local PGlite regression applies the checked-in `00704_tobeseen_collection.sql`, imports the actual runtime and settlement modules, and uses a local-only Supabase adapter. From the repository root:

```powershell
$node="$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe"
$env:PGTEST="C:\Temp\ansvisor-pglite\node_modules\@electric-sql\pglite"
& $node supabase/tests/tobeseen-run-drain-check.mjs
foreach ($mode in 'normal','retry','mix') {
  & $node supabase/tests/collection-run-recovery.cjs $mode
}
```

`normal` verifies first projection and replay idempotency. `retry` injects a result projection failure and verifies that the cursor does not advance, then replays the same event version and gets one result. `mix` cold-starts recovery with a persisted 2-task mixed plan, verifies 1/2 does not settle, excludes another run's same-brand result, retains old untagged result and Cloro work without settling the planless legacy run, then verifies the domestic terminal result settles the mixed run once at 2/2.
