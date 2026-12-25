// Run with Node, optionally passing an existing PGlite installation directory.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(
  process.argv[2] ? resolve(process.argv[2], 'package.json') : import.meta.url,
);
const { PGlite } = require(process.env.PGTEST ?? '@electric-sql/pglite');
const db = new PGlite();
const query = async (sql, args = []) => (await db.query(sql, args)).rows;
const migration = (name) => readFile(new URL('../migrations/' + name, import.meta.url), 'utf8');
const organization = randomUUID();
const foreignOrganization = randomUUID();
const user = randomUUID();
const otherUser = randomUUID();
const team = randomUUID();
const tables = [
  'rpa_batches',
  'collection_units',
  'rpa_events',
  'rpa_event_versions',
  'rpa_evidence',
];

try {
  await db.exec(
    [
      'create role anon',
      'create role authenticated',
      'create role service_role bypassrls',
      'create schema auth',
      "create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$",
      'create function auth.role() returns text language sql stable as $$ select current_user::text $$',
      'grant usage on schema auth to authenticated, service_role',
      'create table organizations(id uuid primary key)',
      'create table brands(id uuid primary key, organization_id uuid not null, is_demo boolean default false)',
      'create table profiles(id uuid primary key, organization_id uuid, role text, brand_scope text)',
      'create table member_brands(user_id uuid, brand_id uuid)',
      'create table teams(id uuid primary key, organization_id uuid, brand_scope text)',
      'create table team_members(team_id uuid, organization_id uuid, user_id uuid)',
      'create table team_brands(team_id uuid, brand_id uuid)',
      'create table prompt_sets(id uuid primary key, brand_id uuid)',
      'create table prompts(id uuid primary key, prompt_set_id uuid)',
      'create table tracking_runs(id uuid primary key)',
      'create table prompt_results(id uuid primary key)',
      'alter table profiles enable row level security',
      'create policy own_profile on profiles for select to authenticated using (id = auth.uid())',
      'grant select on profiles to authenticated',
    ].join(';'),
  );
  // Exercise the authoritative helper, including its actual team/demo rules.
  await db.exec(await migration('00672_team_brand_access.sql'));
  await db.exec(await migration('00704_tobeseen_collection.sql'));
  await db.exec(await migration('00705_collection_brand_access.sql'));

  await query('insert into organizations values ($1),($2)', [organization, foreignOrganization]);
  await query(
    "insert into profiles values ($1,$3,'member','selected'),($2,$3,'member','selected')",
    [user, otherUser, organization],
  );
  const fixtures = [];
  for (const [label, org] of [
    ['A', organization],
    ['B', organization],
    ['foreign', foreignOrganization],
  ]) {
    const fixture = { label, org, brand: randomUUID(), task: randomUUID() };
    for (const table of tables) fixture[table] = randomUUID();
    fixtures.push(fixture);
    await query('insert into brands(id,organization_id) values ($1,$2)', [fixture.brand, org]);
    await query(
      "insert into rpa_batches(id,organization_id,brand_id,client_request_id,payload_hash,question,platforms,plan_date) values ($1::uuid,$2,$3,($1::uuid)::text,'fixture',$4,array['doubao-web'],'2026-12-25')",
      [fixture.rpa_batches, org, fixture.brand, 'question ' + label],
    );
    await query(
      "insert into collection_units(id,organization_id,brand_id,batch_id,platform,plan_date,slot_key,slot_day) values ($1::uuid,$2,$3,$4,'doubao-web','2026-12-25',($1::uuid)::text,'2026-12-25')",
      [fixture.collection_units, org, fixture.brand, fixture.rpa_batches],
    );
    await query(
      "insert into rpa_tasks(id,organization_id,batch_id,collection_unit_id,instruction_id,platform,request_payload,payload_hash) values ($1,$2,$3,$4,$1,'doubao-web','{}','fixture')",
      [fixture.task, org, fixture.rpa_batches, fixture.collection_units],
    );
    await query('update collection_units set task_ref = $1 where id = $2', [
      fixture.task,
      fixture.collection_units,
    ]);
    await query(
      "insert into rpa_events(id,organization_id,event_id,task_ref,status,source) values ($1::uuid,$2,($1::uuid)::text,$3,'COMPLETED','poll')",
      [fixture.rpa_events, org, fixture.task],
    );
    await query(
      "insert into rpa_event_versions(id,event_row_id,source,normalized_text,raw_payload) values ($1,$2,'poll',$3,$4)",
      [
        fixture.rpa_event_versions,
        fixture.rpa_events,
        'answer ' + label,
        JSON.stringify({ answer: label }),
      ],
    );
    await query('update rpa_events set current_version_id = $1 where id = $2', [
      fixture.rpa_event_versions,
      fixture.rpa_events,
    ]);
    await query("insert into rpa_evidence(id,version_id,kind,url) values ($1,$2,'citation',$3)", [
      fixture.rpa_evidence,
      fixture.rpa_event_versions,
      'https://example.com/' + label,
    ]);
  }
  const [a, b] = fixtures;
  await query('insert into member_brands values ($1,$2),($3,$4)', [
    user,
    a.brand,
    otherUser,
    b.brand,
  ]);
  const orphanEvent = randomUUID();
  await query(
    "insert into rpa_events(id,organization_id,event_id,status,source) values ($1::uuid,$2,($1::uuid)::text,'COMPLETED','poll')",
    [orphanEvent, organization],
  );
  await query(
    "insert into rpa_event_versions(event_row_id,source,normalized_text,raw_payload) values ($1,'poll','unlinked answer','{}')",
    [orphanEvent],
  );

  const asUser = async (id) => {
    await db.exec('reset role');
    await query("select set_config('request.jwt.claim.sub',$1,false)", [id]);
    await db.exec('set role authenticated');
  };
  const expectVisible = async (allowed) => {
    for (const table of tables) {
      const rows = await query('select id from public.' + table + ' order by id');
      assert.deepEqual(
        rows.map((row) => row.id),
        allowed.map((fixture) => fixture[table]).sort(),
        table,
      );
    }
    const answers = await query(
      'select normalized_text,raw_payload from rpa_event_versions order by normalized_text',
    );
    const expected = allowed
      .map(({ label }) => ({ normalized_text: 'answer ' + label, raw_payload: { answer: label } }))
      .sort((left, right) => left.normalized_text.localeCompare(right.normalized_text));
    assert.deepEqual(answers, expected);
  };

  await asUser(user);
  await expectVisible([a]);
  for (const table of tables) {
    assert.deepEqual(
      await query('select * from public.' + table + ' where id = $1', [b[table]]),
      [],
      table + ': explicit brand B ID stays hidden',
    );
  }
  await asUser(otherUser);
  await expectVisible([b]);
  console.log(
    'Selected brand A and selected brand B each read only their batch, unit, answer, version and evidence.',
  );

  await db.exec('reset role');
  await query("insert into teams values ($1,$2,'selected')", [team, organization]);
  await query('insert into team_members values ($1,$2,$3)', [team, organization, user]);
  await query('insert into team_brands values ($1,$2)', [team, b.brand]);
  await asUser(user);
  await expectVisible([a, b]);
  await db.exec('reset role');
  await query('delete from team_brands where team_id = $1', [team]);
  await asUser(user);
  await expectVisible([a]);

  for (const [role, scope] of [
    ['admin', 'selected'],
    ['member', 'all'],
  ]) {
    await db.exec('reset role');
    await query('update profiles set role = $1, brand_scope = $2 where id = $3', [
      role,
      scope,
      user,
    ]);
    await asUser(user);
    await expectVisible([a, b]);
  }
  await db.exec('reset role');
  await query("update profiles set role = 'member', brand_scope = 'selected' where id = $1", [
    user,
  ]);
  await query('update brands set is_demo = true where id = $1', [b.brand]);
  await asUser(user);
  await expectVisible([a, b]);
  await db.exec('reset role');
  await query('update brands set is_demo = false where id = $1', [b.brand]);
  await query('delete from member_brands where user_id = $1', [user]);
  await asUser(user);
  await expectVisible([]);
  console.log(
    'Team grants, revocation, admin, All brands and demo access follow 00672; foreign and unlinked answers stay hidden.',
  );

  await db.exec('reset role; set role service_role');
  assert.equal((await query('select id from collection_units')).length, 3);
  assert.equal((await query('select id from rpa_event_versions')).length, 4);
  console.log(
    'Collection brand RLS passed under authenticated; service_role retains recovery access.',
  );
} finally {
  await db.close();
}
