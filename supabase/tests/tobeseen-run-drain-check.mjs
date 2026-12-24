import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(process.argv[2] ? resolve(process.argv[2], 'package.json') : import.meta.url);
const { PGlite } = require(process.env.PGTEST ?? '@electric-sql/pglite');
const db = new PGlite();
const query = async (sql, args = []) => (await db.query(sql, args)).rows;

const beforeMigrationCheck = `
select
  (select count(*) from public.tracking_runs where completed_at is null) as uncompleted_runs,
  (select count(*) from public.cloro_pending_tasks) as cloro_inflight;
`;
const afterMigrationCheck = `
select
  (select count(*) from public.tracking_runs where completed_at is null and planned_tasks is null) as planless_open_runs,
  (select count(*) from public.cloro_pending_tasks where tracking_run_id is null) as untagged_cloro_inflight;
`;

try {
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create schema auth;
    create function auth.uid() returns uuid language sql as $$ select null::uuid $$;
    create table organizations(id uuid primary key);
    create table brands(id uuid primary key, organization_id uuid not null);
    create table profiles(id uuid, organization_id uuid);
    create table prompt_sets(id uuid primary key, brand_id uuid not null);
    create table prompts(id uuid primary key, prompt_set_id uuid not null);
    create table tracking_runs(
      id uuid primary key, brand_id uuid not null, completed_at timestamptz,
      result_count integer, started_at timestamptz not null default now()
    );
    create table cloro_pending_tasks(
      task_id text primary key, prompt_id uuid not null, brand_id uuid not null,
      scraper_id text not null, region text, submitted_at timestamptz not null default now()
    );
    create table prompt_results(
      id uuid primary key default gen_random_uuid(), brand_id uuid not null,
      created_at timestamptz not null default now(), response text
    );
  `);

  const organizationId = '00000000-0000-0000-0000-000000000001';
  const brandId = '00000000-0000-0000-0000-000000000002';
  const promptSetId = '00000000-0000-0000-0000-000000000003';
  const promptId = '00000000-0000-0000-0000-000000000004';
  const completedRunId = '00000000-0000-0000-0000-000000000005';
  const openRunId = '00000000-0000-0000-0000-000000000006';
  await query('insert into organizations values ($1)', [organizationId]);
  await query('insert into brands values ($1,$2)', [brandId, organizationId]);
  await query('insert into prompt_sets values ($1,$2)', [promptSetId, brandId]);
  await query('insert into prompts values ($1,$2)', [promptId, promptSetId]);
  await query(
    'insert into tracking_runs(id,brand_id,completed_at,result_count) values($1,$3,now(),1),($2,$3,null,null)',
    [completedRunId, openRunId, brandId],
  );
  await query('insert into cloro_pending_tasks(task_id,prompt_id,brand_id,scraper_id) values($1,$2,$3,$4)', [
    'legacy-cloro-task', promptId, brandId, 'chatgpt-web',
  ]);
  await query('insert into prompt_results(brand_id,response) values ($1,$2)', [brandId, 'sealed history']);

  const initial = (await query(beforeMigrationCheck))[0];
  assert.equal(Number(initial.uncompleted_runs), 1);
  assert.equal(Number(initial.cloro_inflight), 1);
  console.log('pre-00600 gate blocks one open run and one Cloro task');

  await query('update tracking_runs set completed_at=now(), result_count=0 where id=$1', [openRunId]);
  await query('delete from cloro_pending_tasks');
  const drained = (await query(beforeMigrationCheck))[0];
  assert.equal(Number(drained.uncompleted_runs), 0);
  assert.equal(Number(drained.cloro_inflight), 0);
  assert.equal(Number((await query('select count(*) from prompt_results'))[0].count), 1);

  await db.exec(await readFile(new URL('../migrations/00600_tobeseen_collection.sql', import.meta.url), 'utf8'));
  const after = (await query(afterMigrationCheck))[0];
  assert.equal(Number(after.planless_open_runs), 0);
  assert.equal(Number(after.untagged_cloro_inflight), 0);
  assert.equal(Number((await query('select count(*) from prompt_results where tracking_run_id is null'))[0].count), 1);
  console.log('post-00600 gate stays zero with one completed historical null-run result');

  await query('insert into tracking_runs(id,brand_id) values($1,$2)', ['00000000-0000-0000-0000-000000000007', brandId]);
  const openAfterMigration = (await query(afterMigrationCheck))[0];
  assert.equal(Number(openAfterMigration.planless_open_runs), 1);
  console.log('post-00600 gate blocks a planless open run');
} finally {
  await db.close();
}
