const assert = require("node:assert/strict"),
  { PGlite } = require(process.env.PGTEST),
  { pathToFileURL } = require("node:url"),
  fs = require("node:fs");
(async () => {
  const db = new PGlite(),
    q = async (sql, args = []) => (await db.query(sql, args)).rows,
    src = (p) => pathToFileURL(process.cwd() + "/server/src/" + p).href;
  await db.exec(
    "create role authenticated;create role anon;create role service_role;create schema auth;create function auth.uid() returns uuid language sql as 'select null::uuid';create table profiles(id uuid,organization_id uuid);create table brands(id uuid primary key,organization_id uuid,is_demo boolean default false);create table organizations(id uuid primary key);create table prompt_sets(id uuid primary key,brand_id uuid);create table prompts(id uuid primary key,prompt_set_id uuid,is_active boolean default true,platforms text[] default array['doubao-web']);create table tracking_runs(id uuid primary key,brand_id uuid,completed_at timestamptz,result_count int,started_at timestamptz default now());create table cloro_pending_tasks(task_id uuid,brand_id uuid,submitted_at timestamptz);create table prompt_results(id uuid primary key default gen_random_uuid(),brand_id uuid,prompt_id uuid,platform text,response text,citations jsonb,model_used text,region text,created_at timestamptz default now());",
  );
  const u = () => crypto.randomUUID(),
    org = u(),
    brand = u(),
    prompt = u(),
    run = u(),
    set = u(),
    old = u(),
    oldBrand = u(),
    startedAt = new Date(Date.now() - 30000).toISOString();
  await db.exec(
    "insert into organizations values('" +
      org +
      "');insert into brands values('" +
      brand +
      "','" +
      org +
      "');insert into prompt_sets values('" +
      set +
      "','" +
      brand +
      "');insert into prompts values('" +
      prompt +
      "','" +
      set +
      "');insert into tracking_runs values('" +
      run +
      "','" +
      brand +
      "'),('" +
      old +
      "','" +
      oldBrand +
      "');insert into cloro_pending_tasks values(gen_random_uuid(),'" +
      oldBrand +
      "',now());insert into prompt_results(brand_id) values('" +
      oldBrand +
      "')",
  );
  const catchUpMigration = fs.readFileSync("supabase/migrations/00692_tracking_catch_up.sql", "utf8");
  const missesStart = catchUpMigration.indexOf("create table if not exists public.tracking_cell_misses");
  await db.exec(catchUpMigration.slice(missesStart, catchUpMigration.indexOf("\n);", missesStart) + 3));
  for (const name of ["record_tracking_miss", "claim_tracking_retries"]) {
    const start = catchUpMigration.indexOf("create or replace function public." + name + "(");
    await db.exec(catchUpMigration.slice(start, catchUpMigration.indexOf("$$;", start) + 3));
  }
  await db.exec(
    fs.readFileSync(
      "supabase/migrations/00695_tobeseen_collection.sql",
      "utf8",
    ),
  );
  console.log("00695 OK");
  if (process.argv[2] === "durable") {
    const makeSnapshot = (planDate) => {
      const id = u(), unitId = u(), taskId = u(), instructionId = u();
      return { id, organizationId: org, brandId: brand, clientRequestId: u(), payloadHash: u(),
        credentialId: "fixture-credential", question: "测试", platforms: ["doubao-web"], planDate, status: "reserved",
        units: [{ id: unitId, promptId: prompt, platform: "doubao-web", slotKey: u(), status: "reserved",
          task: { id: taskId, instructionId, promptId: prompt, platform: "doubao-web", status: "queued", payload: { instructionId } } }],
        outbox: [{ id: u(), taskId, uniqueKey: u(), status: "ready", operation: "create" }] };
    };
    const persist = snapshot => q("select public.persist_rpa_batch_snapshot($1::jsonb)", [JSON.stringify(snapshot)]);
    const snapshot = makeSnapshot("2026-12-23");
    await persist(snapshot);
    const outboxId = snapshot.outbox[0].id;
    assert.equal((await q("update collection_outbox set status='processing' where id=$1 and status='ready' returning id", [outboxId])).length, 1);
    await persist(snapshot);
    assert.equal((await q("update collection_outbox set status='processing' where id=$1 and status='ready' returning id", [outboxId])).length, 0);
    const nextDay = makeSnapshot("2026-12-24");
    await assert.rejects(persist(nextDay), /previous collection submission.*unresolved/);
    snapshot.units[0].status = "accepted";
    Object.assign(snapshot.units[0].task, { status: "accepted", taskId: "mock-task", version: 2, activeVersion: 1, requestId: "mock-request" });
    snapshot.outbox[0].status = "done";
    await persist(snapshot);
    await persist(nextDay);
    assert.deepEqual((await q("select credential_id, task_id, remote_version, active_version, request_id from rpa_tasks where id=$1", [snapshot.units[0].task.id]))[0],
      { credential_id: "fixture-credential", task_id: "mock-task", remote_version: 2, active_version: 1, request_id: "mock-request" });
    console.log("durable create claim survives stale snapshots, unresolved submissions block the next day, and acceptance metadata persists");
    await db.close();
    return;
  }
  Object.assign(process.env, {
    SUPABASE_URL: "http://127.0.0.1:1",
    SUPABASE_SERVICE_ROLE_KEY: "test",
    SUPABASE_ANON_KEY: "test",
    IS_CLOUD: "false",
    TOBESEEN_ENABLED: "true",
    TOBESEEN_PROVIDER: "local",
    NODE_ENV: "development",
    LOG_LEVEL: "silent",
    CLORO_LATE_POLL_MS: "25",
  });
  global.fetch = () => {
    throw Error("no network");
  };
  const { default: admin } = await import(src("config/supabase.js"));
  let fail = "";
  admin.rpc = async (name, { p_snapshot, p_brand_id, p_now } = {}) => {
    if (name === "persist_rpa_batch_snapshot")
      await q("select public.persist_rpa_batch_snapshot($1::jsonb)", [
        JSON.stringify(p_snapshot),
      ]);
    if (name === "claim_tracking_retries") return { data: await q(
      "select * from public.claim_tracking_retries($1,$2)", [p_brand_id, p_now],
    ) };
    return { data: [] };
  };
  admin.from = (t) => {
    let where = [],
      args = [],
      stmt = "",
      cols = "*",
      ordering = "",
      paging = "",
      single = false;
    const a = {
      select(c) {
        cols = c;
        return a;
      },
      order(column) {
        ordering = " order by " + column;
        return a;
      },
      range(from, to) {
        paging = " limit " + (to - from + 1) + " offset " + from;
        return a;
      },
      single() {
        single = true;
        return a;
      },
      maybeSingle() {
        return a.single();
      },
      eq(c, v) {
        where.push(c + "=$" + args.push(v));
        return a;
      },
      in(c, v) {
        where.push(c + "=any($" + args.push(v) + ")");
        return a;
      },
      gte(c, v) {
        where.push(c + ">=$" + args.push(v));
        return a;
      },
      lte(c, v) {
        where.push(c + "<=$" + args.push(v));
        return a;
      },
      limit(count) {
        paging = " limit " + count;
        return a;
      },
      is(c, v) {
        where.push(c + " is null");
        return a;
      },
      delete() {
        stmt = "delete from " + t;
        return a;
      },
      update(r) {
        stmt =
          "update " +
          t +
          " set " +
          Object.keys(r)
            .map((k) => k + "=$" + args.push(r[k]))
            .join(",");
        return a;
      },
      upsert(r, o) {
        let k = Object.keys(r),
          key = o?.onConflict ?? "credential_id";
        args.push(JSON.stringify(r));
        stmt =
          "insert into " +
          t +
          " (" +
          k.join(",") +
          ") select " +
          k.join(",") +
          " from jsonb_populate_record(null::" +
          t +
          ",$1::jsonb) on conflict (" +
          key +
          ") do " +
          (o?.ignoreDuplicates
            ? "nothing"
            : "update set " + k.map((c) => c + "=excluded." + c).join(","));
        return a;
      },
      then(ok, bad) {
        if (fail === t && stmt) {
          fail = "";
          return ok({ error: { message: "injected " + t } });
        }
        let s =
          (stmt || "select " + cols + " from " + t) +
          (where.length ? " where " + where.join(" and ") : "") +
          (stmt ? " returning *" : ordering + paging);
        return q(s, args).then(
          (rows) => ok({ data: single ? rows[0] : rows, count: rows.length }),
          bad,
        );
      },
    };
    return a;
  };
  const path = src("lib/tobeseen/runtime.js"),
    rt = await import(path),
    s = rt.collectionService;
  const { settleTrackingRun } = await import(src("lib/run-settlement.js"));
  const input = {
    organizationId: org,
    brandId: brand,
    promptId: prompt,
    runId: run,
    clientRequestId: "k",
    question: "\u4e2d",
    platforms: ["kimi-web"],
  };
  const [{ day }] = await q(
    "select ((now() at time zone 'utc')::date)::text as day",
  );
  const tracking = { day, ordinal: 0 };
  const b = await s.createBatch(input, tracking);
  await s.dispatchBatch(b.id);
  const emit = () =>
    s.provider.emitResult(s.status(b.id, org).units[0].task.taskId, {
      conversation: { answer: "yes" },
    });
  const state = async () =>
    console.log(
      "cursor",
      s.store.cursor,
      await q(
        "select (select cursor from rpa_sync_state limit 1) as cursor,(select count(*) from rpa_event_versions) as versions,(select count(*) from prompt_results where collection_unit_id is not null) as results,(select status from collection_units limit 1) as status,(select result_count from tracking_runs where id=$1) as stamped",
        [run],
      ),
    );
  const mode = process.argv[2];
  if (mode === "catchup") {
    const unit = s.store.unitsForBatch(b.id)[0];
    const task = [...s.store.tasks.values()][0];
    const event = s.provider.emitResult(task.taskId, {}, { status: "MONITOR_EXCEPTION" });
    await s.sync();
    let misses = await q("select * from tracking_cell_misses");
    assert.equal(misses.length, 1);
    assert.equal(misses[0].reason, "failed");
    assert.equal(misses[0].attempts, 1);
    assert.ok(misses[0].next_retry_at);
    await s.flush(b.id);
    misses = await q("select * from tracking_cell_misses");
    assert.equal(misses[0].attempts, 1);
    await q("update tracking_cell_misses set next_retry_at=now()-interval '1 minute'");
    const { runRetryPass } = await import(src("lib/tracking-catch-up.js"));
    const stats = await runRetryPass({
      state: async () => "go",
      queue: async (brandId, catchUp, promptIds) => {
        assert.equal(brandId, brand);
        assert.deepEqual(promptIds, [prompt]);
        assert.deepEqual(catchUp, { kind: "retry", cells: [prompt + "|kimi-web||"] });
        await s.retryFailed(b.id);
      },
    });
    assert.equal(stats.queued, 1);
    assert.deepEqual(s.provider.calls.map(call => call.operation), ["create", "retry"]);
    assert.equal(s.store.unitsForBatch(b.id)[0].id, unit.id);
    s.provider.emitResult(task.taskId, { conversation: { answer: "caught up" } }, { eventId: event.eventId });
    await s.sync();
    assert.equal(s.status(b.id, org).units[0].status, "succeeded");
    console.log("00692 retry pass claimed the durable domestic miss and retried its original task without a second create");
  } else if (mode === "entry") {
    require("node:net").Socket.prototype.connect = function () {
      throw Error("offline");
    };
    const intervals = [],
      orig = global.setInterval;
    global.setInterval = (fn, ms, ...args) => {
      if (ms === 60000)
        intervals.push(new Error().stack.includes("tobeseen/runtime.js"));
      return orig(fn, ms, ...args);
    };
    require("node:http").Server.prototype.listen = function (p, cb) {
      cb();
      return this;
    };
    await import(src("server.js"));
    await new Promise((r) => setTimeout(r, 500));
    console.log("server timer", intervals);
    await state();
  } else if (mode === "mix") {
    await q(
      "insert into prompt_results(brand_id,platform,tracking_run_id) values($1,'chatgpt-web',$2),($1,'kimi-web',gen_random_uuid())",
      [brand, run],
    );
    await q(
      "update tracking_runs set planned_tasks=2,planned_domestic_tasks=1,planned_overseas_rpa_tasks=1,planned_api_tasks=0 where id=$1",
      [run],
    );
    const rt2 = await import(path + "?restart"),
      source = fs.readFileSync("server/src/server.js", "utf8"),
      start = source.indexOf("server.listen(PORT,"),
      listener = source.slice(start, source.indexOf("\n});", start) + 4);
    let startup;
    const runEntry = new Function(
      "server",
      "PORT",
      "logger",
      "startCollectionLifecycle",
      "isMetricsEnabled",
      listener,
    );
    runEntry(
      { listen: (p, cb) => cb() },
      0,
      { info() {} },
      () => (startup = rt2.startCollectionLifecycle()),
      () => false,
    );
    const timer = await startup;
    console.log("development timer", !!timer);
    clearInterval(timer);
    await new Promise((resolve) => setTimeout(resolve, 75));
    const before = await q(
      "select completed_at,result_count from tracking_runs where id=$1",
      [run],
    );
    const legacy = await q(
      "select completed_at,result_count from tracking_runs where id=$1",
      [old],
    );
    const legacyPending = await q(
      "select count(*) from cloro_pending_tasks where brand_id=$1 and tracking_run_id is null",
      [oldBrand],
    );
    const legacyResults = await q(
      "select count(*) from prompt_results where brand_id=$1 and tracking_run_id is null",
      [oldBrand],
    );
    console.log(
      "mixed first cold recovery",
      before,
      "legacy untagged retained",
      legacy,
      legacyPending,
      legacyResults,
    );
    const durablePlan = await q(
      "select planned_tasks,planned_domestic_tasks,planned_overseas_rpa_tasks,planned_api_tasks from tracking_runs where id=$1",
      [run],
    );
    assert.deepEqual(durablePlan[0], {
      planned_tasks: 2,
      planned_domestic_tasks: 1,
      planned_overseas_rpa_tasks: 1,
      planned_api_tasks: 0,
    });
    if (before[0].completed_at !== null || before[0].result_count !== null)
      throw Error("mixed run settled before domestic terminal state");
    if (
      legacy[0].completed_at !== null ||
      Number(legacyPending[0].count) !== 1 ||
      Number(legacyResults[0].count) !== 1
    )
      throw Error("legacy untagged run was consumed or settled");
    emit();
    await s.sync();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const after = await q(
      "select completed_at,result_count from tracking_runs where id=$1",
      [run],
    );
    console.log("mixed final settlement", after);
    if (!after[0].completed_at || after[0].result_count !== 2)
      throw Error("mixed run did not settle exactly two own results");
    await rt2.startCollectionLifecycle();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const once = await q(
      "select count(*) from tracking_runs where id=$1 and completed_at is not null and result_count=2",
      [run],
    );
    if (Number(once[0].count) !== 1)
      throw Error("mixed run was not stamped exactly once");
    console.log(
      "mixed assertions passed: 1/2 waits, legacy isolation, 2/2 stamps once",
    );
    await state();
  } else {
    emit();
    if (mode === "retry") fail = "prompt_results";
    let first;
    for (let i = 0; i < 2; i++) {
      try {
        await s.sync();
      } catch (e) {
        console.log(e.message);
      }
      await state();
      const persistedState = await q(
        "select (select cursor from rpa_sync_state limit 1) as cursor,(select count(*) from rpa_event_versions) as versions,(select count(*) from prompt_results where source_version_id is not null) as results,(select status from collection_units limit 1) as status",
      );
      if (mode === "retry" && i === 0) {
        assert.equal(s.store.cursor, 0);
        assert.equal(persistedState[0].cursor, null);
        assert.equal(Number(persistedState[0].versions), 1);
        assert.equal(Number(persistedState[0].results), 0);
        assert.equal(persistedState[0].status, "accepted");
      } else {
        assert.equal(s.store.cursor, 1);
        assert.equal(persistedState[0].cursor, "1");
        assert.equal(Number(persistedState[0].versions), 1);
        assert.equal(Number(persistedState[0].results), 1);
        assert.equal(persistedState[0].status, "succeeded");
      }
      const v = (await q("select current_version_id from rpa_events"))[0]
        ?.current_version_id;
      if (!i) first = v;
      else {
        assert.ok(v);
        assert.equal(v, first);
        assert.equal(
          Number(
            (
              await q(
                "select count(*) from prompt_results where source_version_id=$1",
                [first],
              )
            )[0].count,
          ),
          1,
        );
        console.log(
          "same version",
          !!v && v === first,
          await q(
            "select count(*) from prompt_results where source_version_id=$1",
            [first],
          ),
        );
      }
    }
    const restored = await rt.restoreCollectionStore();
    const restoredUnit = restored.getBatchView(b.id).units[0];
    assert.equal(restoredUnit.result.text, "yes");
    assert.deepEqual(restoredUnit.result.citations, []);
    console.log("00695 cold restore returned persisted answer and citations");
  }
  await db.close();
})()
  .then(() => process.exit(0))
  .catch((e) => {
    console.log(e.code, e.message, e.stack.slice(0, 300));
    process.exit(1);
  });
