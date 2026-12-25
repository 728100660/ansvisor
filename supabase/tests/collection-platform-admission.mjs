// Run with Node from the repo, optionally passing the path to an existing
// directory with @electric-sql/pglite installed.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(process.argv[2] ? resolve(process.argv[2], 'package.json') : import.meta.url);
const { PGlite } = require('@electric-sql/pglite');
const db = new PGlite();
const query = async (sql, args) => (await db.query(sql, args)).rows;
const org = '00000000-0000-0000-0000-000000000001';
const brand = '00000000-0000-0000-0000-000000000002';
const set = '00000000-0000-0000-0000-000000000003';
const wenxin = 'wenxin-web';
const stamp = '2026-01-01T00:00:00.000Z';

await db.exec(`
  create role anon;
  create role authenticated;
  create role service_role bypassrls;
  create schema auth;
  create function auth.role() returns text language sql stable as $$ select current_setting('role') $$;
  create function public.can_access_brand(uuid) returns boolean language sql stable as $$ select true $$;
  create table organizations (
    id uuid primary key, plan text default 'growth', subscription_status text default 'active',
    plan_overrides jsonb, add_on_slots jsonb default '{}', add_on_prompts int default 0,
    trial_without_card bool default false, no_card_trial_plan text, weekly_tracking text
  );
  create table brands(id uuid primary key, organization_id uuid references organizations, is_demo bool default false);
  create table brand_platforms (
    id uuid default gen_random_uuid() primary key, brand_id uuid references brands, platform text not null,
    is_enabled bool not null default true, check_frequency text default 'daily', api_model text,
    unique(brand_id, platform)
  );
  create table prompt_sets(id uuid primary key, brand_id uuid references brands);
  create table prompts (
    id uuid default gen_random_uuid() primary key, prompt_set_id uuid references prompt_sets,
    platforms text[] not null default '{}', waiting_platforms text[] not null default '{}',
    regions text[] default '{}', models text[] default '{}', is_active bool not null default true,
    daily_runs smallint not null default 1, tracking_frequency text not null default 'daily',
    check (daily_runs between 1 and 4),
    check (tracking_frequency = 'daily' or daily_runs = 1),
    created_at timestamptz not null default now(), waiting_since timestamptz,
    check (not (platforms && waiting_platforms)), check (waiting_since is null or not is_active)
  );
  grant select, insert, update, delete on all tables in schema public to authenticated, service_role;
  alter table public.brand_platforms enable row level security;
  create policy brand_platform_access on public.brand_platforms to authenticated
    using (current_setting('test.brand_access', true) = 'yes');
`);
// Exercise the upstream eligibility and divisor definitions with this migration.
const weeklyMigration = await readFile(new URL('../migrations/00659_weekly_tracking.sql', import.meta.url), 'utf8');
for (const name of ['weekly_prompt_divisor', 'weekly_tracking_allowed']) {
  const start = weeklyMigration.indexOf(`create or replace function public.${name}(`);
  await db.exec(weeklyMigration.slice(start, weeklyMigration.indexOf('$$;', start) + 3));
}
await db.exec(await readFile(new URL('../migrations/00703_collection_platform_admission.sql', import.meta.url), 'utf8'));

const changeSlots = (count, enabled = true) => query(
  'update organizations set add_on_slots = $2, tobeseen_enabled = $3 where id = $1',
  [org, JSON.stringify(count ? { [wenxin]: count } : {}), enabled],
);
const addBrandPlatform = platform => query('insert into brand_platforms(brand_id, platform) values ($1, $2)', [brand, platform]);
const settings = async platform => (await query('select * from brand_tobeseen_platforms($1) where platform = $2', [brand, platform]))[0];
const revoke = platform => query(
  'update brand_platforms set is_enabled = false where brand_id = $1 and platform = $2 returning id',
  [brand, platform],
);
const addPrompt = async ({ at = stamp, regions = ['CN'], platforms = [], waiting = [], models = [], active = true, runs = 1, frequency = 'daily' } = {}) => (await query(
  `insert into prompts(prompt_set_id, created_at, regions, platforms, waiting_platforms, models, is_active, waiting_since, daily_runs, tracking_frequency)
   values ($1,$2,$3,$4,$5,$6,$7,case when $7 then null else $8::timestamptz end,$9,$10) returning id`,
  [set, at, regions, platforms, waiting, models, active, stamp, runs, frequency],
))[0].id;
const prompt = async id => (await query('select * from prompts where id = $1', [id]))[0];
const resume = ids => query('select * from allocate_prompt_batch($1)', [ids]);
const append = (ids, platforms) => query('select * from allocate_prompt_batch($1,$2)', [ids, platforms]);
const directResume = async id => (await query(
  'update prompts set is_active = true, waiting_since = null where id = $1 returning *', [id],
))[0];
const assertWaiting = (row, platform, since = stamp) => {
  assert.equal(row.is_active, false);
  assert.deepEqual(row.waiting_platforms, [platform]);
  assert.ok(row.waiting_since instanceof Date);
  if (since) assert.equal(row.waiting_since.toISOString(), since);
};

try {
  await query('insert into organizations(id) values ($1)', [org]);
  await query('insert into brands values ($1,$2,false)', [brand, org]);
  await query('insert into prompt_sets values ($1,$2)', [set, brand]);
  await changeSlots(2, false);
  assert.equal(await settings(wenxin), undefined);
  const legacy = await addPrompt({ waiting: [wenxin], active: false });
  assert.equal((await resume([legacy]))[0].is_active, true);
  assert.deepEqual((await prompt(legacy)).platforms, [wenxin]);
  await query('delete from prompts where id = $1', [legacy]);
  await changeSlots(2);
  await addBrandPlatform('doubao-web');
  for (const platform of ['chatgpt-web', 'gemini-web', 'copilot-web', 'google-aio', wenxin]) {
    await addBrandPlatform(platform);
  }

  // Canceling Wenxin leaves an enabled but unavailable row that still counts.
  await changeSlots(0);
  assert.deepEqual(await settings(wenxin), {
    platform: wenxin, enabled: true, admitted: false, slot_limit: 0, explicitly_disabled: false,
  });
  const optedInWaiting = await addPrompt({ waiting: [wenxin], active: false });
  assertWaiting(await directResume(optedInWaiting), wenxin);
  await assert.rejects(addBrandPlatform('google-aimode'), /maximum 5/);
  await db.exec("set role authenticated; set test.brand_access = 'no'");
  assert.equal((await revoke(wenxin)).length, 0);
  await db.exec("set test.brand_access = 'yes'");
  assert.equal((await revoke(wenxin)).length, 1);
  await addBrandPlatform('google-aimode');
  await db.exec('reset role');
  await changeSlots(2);
  assert.deepEqual(await settings(wenxin), {
    platform: wenxin, enabled: false, admitted: false, slot_limit: 2, explicitly_disabled: true,
  });
  await query("delete from brand_platforms where platform = 'google-aimode'");
  await query('update brand_platforms set is_enabled = true where platform = $1', [wenxin]);

  // A failed resume retains its original wait. The legacy route still needs
  // paid slots. An actual model can independently make the prompt runnable.
  const waiting = await addPrompt({ waiting: [wenxin], active: false });
  await changeSlots(0, false);
  assertWaiting(await directResume(waiting), wenxin);
  await db.exec('set role service_role');
  assert.equal((await resume([waiting]))[0].changed, false);
  assertWaiting(await prompt(waiting), wenxin);
  await db.exec('reset role');
  const model = await addPrompt({ waiting: [wenxin], models: ['gpt-4o'], active: false });
  assert.equal((await resume([model]))[0].is_active, true);
  assert.equal((await prompt(model)).waiting_since, null);
  await changeSlots(2, false);
  assert.equal((await resume([waiting]))[0].is_active, true);
  assert.deepEqual((await prompt(waiting)).platforms, [wenxin]);
  assert.equal((await prompt(waiting)).waiting_since, null);
  assert.deepEqual(await settings('doubao-web'), {
    platform: 'doubao-web', enabled: true, admitted: false, slot_limit: 0, explicitly_disabled: false,
  });
  assert.equal((await revoke('doubao-web')).length, 1);
  assert.equal(await settings('doubao-web'), undefined);
  const mixed = await addPrompt({ platforms: ['chatgpt-web', wenxin] });
  assert.equal((await revoke(wenxin)).length, 1);
  const revokedAt = (await prompt(waiting)).waiting_since;
  assert.equal((await resume([waiting]))[0].is_active, false);
  assert.deepEqual((await prompt(waiting)).waiting_since, revokedAt);
  assert.deepEqual(await settings(wenxin), {
    platform: wenxin, enabled: false, admitted: false, slot_limit: 2, explicitly_disabled: true,
  });
  await assert.rejects(addPrompt({ platforms: [wenxin] }), /unavailable for this brand/);
  await assert.rejects(query(
    "update prompts set platforms = $2, waiting_platforms = '{}' where id = $1",
    [mixed, ['chatgpt-web', wenxin]],
  ), /unavailable for this brand/);
  await assert.rejects(append([mixed], [wenxin]), /unavailable for this brand/);
  assert.equal((await prompt(mixed)).is_active, true);
  assert.deepEqual((await prompt(mixed)).platforms, ['chatgpt-web']);
  assert.deepEqual((await prompt(mixed)).waiting_platforms, [wenxin]);
  await query('select * from replace_brand_platforms($1,$2)', [brand, '[]']);
  assert.equal((await settings(wenxin)).explicitly_disabled, true);
  await query(`insert into brand_platforms(brand_id, platform, is_enabled) values ($1,$2,true)
    on conflict (brand_id, platform) do update set is_enabled = excluded.is_enabled`, [brand, wenxin]);
  assert.equal((await settings(wenxin)).admitted, true);
  assert.equal((await prompt(waiting)).is_active, false);
  assert.equal((await append([mixed], [wenxin]))[0].enabled, true);
  assert.equal((await resume([waiting]))[0].is_active, true);

  // Fixed allocation order beats reverse input. The earlier prompt needs
  // both remaining locations. Another save keeps its allocation after a cut.
  await query('delete from prompts');
  await changeSlots(3);
  await query('update brand_platforms set is_enabled = true where platform = $1', [wenxin]);
  const held = await addPrompt({ platforms: [wenxin] });
  const older = await addPrompt({ at: '2026-01-02', platforms: ['chatgpt-web'], regions: ['CN', 'HK'] });
  const newer = await addPrompt({ at: '2026-01-03', platforms: ['chatgpt-web'] });
  const added = await append([newer, held, older], [wenxin]);
  assert.equal(added.length, 3);
  assert.deepEqual(added.filter(row => row.enabled).map(row => row.id), [older]);
  assert.deepEqual(added.filter(row => row.waiting).map(row => row.id), [newer]);
  assert.equal(added.find(row => row.id === held).changed, false);
  const retry = await append([newer, held, older], [wenxin]);
  assert.equal(retry.some(row => row.changed), false);
  assert.equal(retry.find(row => row.id === newer).waiting, true);
  await changeSlots(2);
  await append([older], ['gemini-web']);
  assert.deepEqual((await prompt(older)).platforms, ['chatgpt-web', wenxin, 'gemini-web']);
  assert.deepEqual((await prompt(newer)).waiting_platforms, [wenxin]);

  // Multi-run changes must reallocate even when regions/platforms are stable.
  await query('delete from prompts');
  await changeSlots(3);
  const twice = await addPrompt({ platforms: [wenxin], runs: 2 });
  const lastSlot = await addPrompt({ platforms: [wenxin] });
  await query('update prompts set daily_runs = 3 where id = $1', [lastSlot]);
  assertWaiting(await prompt(lastSlot), wenxin, null);
  assert.equal((await prompt(twice)).is_active, true);
  await query('update prompts set daily_runs = 1 where id = $1', [lastSlot]);
  assert.equal((await resume([lastSlot]))[0].is_active, true);

  // Weekly fractions share a whole slot. Converting a weekly prompt back to
  // daily cannot retain a cheaper allocation, and staff's off override counts
  // every weekly prompt as daily, just as upstream's usage RPC does.
  await query('delete from prompts');
  await changeSlots(1);
  const weeklies = [];
  for (let i = 0; i < 5; i++) weeklies.push(await addPrompt({ platforms: [wenxin], frequency: 'weekly' }));
  const overflow = await addPrompt({ platforms: [wenxin], frequency: 'weekly' });
  assertWaiting(await prompt(overflow), wenxin, null);
  await query("update prompts set tracking_frequency = 'daily' where id = $1", [weeklies[0]]);
  assertWaiting(await prompt(weeklies[0]), wenxin, null);
  await query("update prompts set tracking_frequency = 'weekly' where id = $1", [weeklies[0]]);
  assert.equal((await resume([weeklies[0]]))[0].is_active, true);
  await query("update organizations set weekly_tracking = 'off' where id = $1", [org]);
  assertWaiting(await directResume(overflow), wenxin, null);
  await query("update organizations set weekly_tracking = null where id = $1", [org]);

  // Two simultaneously requested restorations share the remaining slot.
  // PGlite queues queries on a single connection, so this checks result
  // consistency and idempotency, not contention between PostgreSQL sessions.
  await query('delete from prompts');
  await changeSlots(1);
  await db.exec(`
    create function assert_batch_lock_held() returns trigger language plpgsql as $$
    begin
      if not exists (
        select 1 from pg_locks where locktype = 'advisory' and granted and pid = pg_backend_pid()
          and classid = (hashtextextended('collection_admission:${org}', 0) >> 32)::integer::oid
          and objid = hashtextextended('collection_admission:${org}', 0)::bit(32)::integer::oid
      ) then
        raise exception 'missing organization lock before batch write';
      end if;
      return new;
    end;
    $$;
    create trigger assert_batch_lock_held before update on prompts
      for each row execute function assert_batch_lock_held();
  `);
  const olderWaiting = await addPrompt({ at: '2026-01-02', waiting: [wenxin], active: false });
  const newerWaiting = await addPrompt({ at: '2026-01-03', waiting: [wenxin], active: false });
  const results = await Promise.all([resume([newerWaiting, olderWaiting]), resume([newerWaiting])]);
  assert.deepEqual(results.flat().filter(row => row.changed).map(row => row.id), [olderWaiting]);
  assertWaiting(await prompt(newerWaiting), wenxin);
  assert.equal((await prompt(olderWaiting)).waiting_since, null);
  console.log('Collection admission SQL passed: revocation, restoration, stable and idempotent allocation, location counts and downgrades.');
} finally {
  await db.close();
}
