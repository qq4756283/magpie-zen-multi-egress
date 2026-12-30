import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EgressPool, OPENCODE_TOOLS, normalizeExits, redactSpec, redactText, validateOptions, writeStateFile } from "../lib/egress.mjs";
import { DEFAULT_TOOL_ALIASING, DEFAULT_TOOL_CALL_RETRY_MAX, DIRECT_TOOL_MAP, guardToolResponse, inspectToolResponse, repairJsonText, repairToolResponse, resolveToolAliasing, rewriteToolRequest, transformBufferedToolResponse, collectToolCalls, unwrapToolCalls, unwrapToolResponse } from "../lib/tool-aliasing.mjs";
import { fetchWithHeaderTimeout, resolveEnvExits, envExitProxy, selfCheckBody, attemptSessionID, attemptSessionHeaders } from "../index.mjs";
import { buildStatus, startUiServer } from "../ui.mjs";

const reply = (status, { retryAfter, body = "{}" } = {}) => new Response(body, {
  status,
  headers: {
    "content-type": "application/json",
    ...(retryAfter == null ? {} : { "retry-after": String(retryAfter) }),
  },
});

const TRACE = "http://epg.example:1080";

test("a fresh exit retries on 429 and returns the 200", async () => {
  const pool = new EgressPool([{ spec: TRACE, fresh: true, retries: 2 }]);
  const seen = [];
  const res = await pool.run(async (exit) => {
    seen.push(exit.label);
    return seen.length === 1 ? reply(429, { retryAfter: 30 }) : reply(200);
  });
  assert.equal(res.status, 200);
  assert.deepEqual(seen, [TRACE, TRACE]);
  const s = pool.snapshot();
  assert.equal(s.stats.total, 1);
  assert.equal(s.stats.ok, 1);
  assert.equal(s.stats.attempts, 2);
  assert.equal(s.stats.fallbacks, 1);
  assert.equal(s.exits[0].ok, 1);
  assert.equal(s.exits[0].quota429, 1);
  assert.equal(s.exits[0].cooldownUntil, null);
});

test("a direct 429 cools direct and the same request fails over to the next exit", async () => {
  const pool = new EgressPool(["direct", { spec: TRACE, fresh: true, retries: 0 }]);
  const seen = [];
  const send = async (exit) => {
    seen.push(exit.label);
    return exit.spec === "direct" ? reply(429, { retryAfter: 60 }) : reply(200);
  };
  const first = await pool.run(send);
  assert.equal(first.status, 200);
  assert.deepEqual(seen, ["direct", TRACE]);
  assert.equal(pool.snapshot().stats.fallbacks, 1);
  assert.ok(pool.snapshot().exits[0].cooldownUntil);

  seen.length = 0;
  const second = await pool.run(send);
  assert.equal(second.status, 200);
  assert.deepEqual(seen, [TRACE], "cooled direct is skipped on the next request");
  assert.equal(pool.snapshot().stats.attempts, 3);
});

test("all exits 429 returns the last 429, not a 502", async () => {
  const pool = new EgressPool(["direct", { spec: TRACE, fresh: true, retries: 2 }], { maxAttempts: 6, freshDrawMax: 0 });
  const seen = [];
  const res = await pool.run(async (exit) => {
    seen.push(exit.label);
    return reply(429, { retryAfter: 45 });
  });
  assert.equal(res.status, 429);
  assert.equal(seen.length, 4, "direct once + three attempts on the fresh exit");
  assert.equal(pool.snapshot().stats.failed, 1);
  assert.equal(pool.snapshot().stats.attempts, 4);
  assert.ok(pool.snapshot().exits[0].cooldownUntil);
  assert.ok(pool.snapshot().exits[1].cooldownUntil);
});

test("a non-retryable 400 is returned at once without failing over", async () => {
  const pool = new EgressPool([{ spec: TRACE, fresh: true }, "direct"]);
  let calls = 0;
  const res = await pool.run(async () => {
    calls++;
    return reply(400, { body: "bad request" });
  });
  assert.equal(res.status, 400);
  assert.equal(calls, 1);
  assert.equal(pool.snapshot().stats.failed, 1);
});

test("a transport error fails over and cools the dead exit", async () => {
  const pool = new EgressPool([{ spec: "http://127.0.0.1:1", fresh: true }, TRACE], { retriesPerExit: 0, freshDrawMax: 0 });
  const seen = [];
  const res = await pool.run(async (exit) => {
    seen.push(exit.label);
    if (exit.spec.startsWith("http://127.0.0.1")) throw new Error("ECONNREFUSED");
    return reply(200);
  });
  assert.equal(res.status, 200);
  assert.deepEqual(seen, ["http://127.0.0.1:1", TRACE]);
  assert.ok(pool.snapshot().exits[0].cooldownUntil);
  assert.equal(pool.snapshot().exits[0].transport, 1);
});

test("round-robin starts each request on the next healthy exit", async () => {
  const pool = new EgressPool(
    [{ spec: "http://a:1", fresh: true }, { spec: "http://b:1", fresh: true }, { spec: "http://c:1", fresh: true }],
    { strategy: "round-robin" },
  );
  const starts = [];
  for (let i = 0; i < 3; i++) {
    await pool.run(async (exit) => {
      starts.push(exit.label);
      return reply(200);
    });
  }
  assert.deepEqual(starts, ["http://a:1", "http://b:1", "http://c:1"]);
});

test("maxAttempts caps the walk and returns the last upstream 429", async () => {
  const pool = new EgressPool(
    [{ spec: "http://a:1", fresh: true, retries: 5 }, { spec: "http://b:1", fresh: true, retries: 5 }],
    { maxAttempts: 3 },
  );
  let calls = 0;
  const res = await pool.run(async () => {
    calls++;
    return reply(429, { retryAfter: 10 });
  });
  assert.equal(res.status, 429);
  assert.equal(calls, 3);
});

test("all-cooling exits return a 429 without dialing upstream", async () => {
  const pool = new EgressPool(["direct"]);
  let calls = 0;
  const send = async () => {
    calls++;
    return reply(429, { retryAfter: 3600 });
  };
  assert.equal((await pool.run(send)).status, 429);
  const second = await pool.run(send);
  assert.equal(second.status, 429);
  assert.equal(calls, 1, "the second request did not dial a cooling-down exit");
  assert.match((await second.json()).error.message, /cooling down/);
});

test("exit specs and labels never leak proxy credentials in snapshots", () => {
  const spec = "http://user:secret@proxy.example:8080/?token=also-secret";
  const pool = new EgressPool([{ spec, fresh: true }]);
  const snap = pool.snapshot();
  assert.equal(redactSpec(spec), "http://***:***@proxy.example:8080/?***");
  assert.equal(snap.exits[0].spec, "http://***:***@proxy.example:8080/?***");
  assert.doesNotMatch(JSON.stringify(snap), /secret/);
});

test("normalizeExits keeps explicit fresh/retries and defaults proxies to fresh", () => {
  const exits = normalizeExits([
    "direct",
    "http://p:1",
    { spec: "http://q:2", label: "Q", fresh: false, retries: 0 },
  ]);
  assert.deepEqual(exits.map((e) => [e.spec, e.fresh, e.retries]), [
    ["direct", false, null],
    ["http://p:1", true, null],
    ["http://q:2", false, 0],
  ]);
  assert.equal(exits[2].label, "Q");
  assert.equal(normalizeExits([])[0].spec, "direct");
});

test("403 fails over and cools the first exit", async () => {
  const pool = new EgressPool(
    [{ spec: "http://a:1", fresh: true, retries: 0 }, { spec: "http://b:1", fresh: true, retries: 0 }],
    { freshDrawMax: 0 },
  );
  const seen = [];
  const res = await pool.run(async (exit) => {
    seen.push(exit.label);
    return exit.label === "http://a:1" ? reply(403) : reply(200);
  });
  assert.equal(res.status, 200);
  assert.deepEqual(seen, ["http://a:1", "http://b:1"]);
  const s = pool.snapshot();
  assert.equal(s.exits[0].forbidden403, 1);
  assert.ok(s.exits[0].cooldownUntil, "403 cools the exit");
});

test("5xx fails over to the next exit", async () => {
  const pool = new EgressPool(
    [{ spec: "http://a:1", fresh: true, retries: 0 }, { spec: "http://b:1", fresh: true, retries: 0 }],
    { freshDrawMax: 0 },
  );
  const seen = [];
  const res = await pool.run(async (exit) => {
    seen.push(exit.label);
    return exit.label === "http://a:1" ? reply(503) : reply(200);
  });
  assert.equal(res.status, 200);
  assert.deepEqual(seen, ["http://a:1", "http://b:1"]);
  assert.equal(pool.snapshot().exits[0].server5xx, 1);
});

test("a 429 puts the exit in the 5-min self-check cooldown (selfCheckSecs)", async () => {
  const now = Date.now();
  const pool = new EgressPool(["direct"], { selfCheckSecs: 300 });
  await pool.run(async () => reply(429, { retryAfter: 45 }));
  const directSecs = (Date.parse(pool.snapshot().exits[0].cooldownUntil) - now) / 1000;
  assert.ok(directSecs >= 297 && directSecs <= 301, `direct cooldown ${directSecs}s`);
  assert.equal(pool.snapshot().exits[0].cooling, true);

  const now2 = Date.now();
  const fresh = new EgressPool([{ spec: TRACE, fresh: true, retries: 2 }]);
  await fresh.run(async () => reply(429, { retryAfter: 3600 }));
  const freshSecs = (Date.parse(fresh.snapshot().exits[0].cooldownUntil) - now2) / 1000;
  assert.ok(freshSecs >= 297 && freshSecs <= 301, `fresh cooldown ${freshSecs}s`);
  assert.equal(fresh.snapshot().exits[0].cooling, true);
});

test("explicit labels and transport errors never leak credentials", async () => {
  const spec = "http://user:secret@proxy.example:8080/?token=also-secret";
  const pool = new EgressPool([{
    spec,
    label: "http://user:secret@label.example:1/?token=also-secret",
    fresh: true,
    retries: 0,
  }]);
  await pool.run(async () => {
    throw new Error("connect ECONNREFUSED http://user:secret@proxy.example:8080/?token=also-secret");
  });
  const text = JSON.stringify(pool.snapshot());
  assert.doesNotMatch(text, /secret/);
  assert.doesNotMatch(text, /also-secret/);
});

test("the header timeout does not cut a streaming body", async () => {
  let aborted = false;
  const previous = (input, init) => {
    init.signal?.addEventListener("abort", () => { aborted = true; });
    const body = new ReadableStream({
      start(controller) {
        setTimeout(() => {
          controller.enqueue(new TextEncoder().encode("late"));
          controller.close();
        }, 120);
      },
    });
    return Promise.resolve(new Response(body, { status: 200 }));
  };
  const res = await fetchWithHeaderTimeout(previous, "http://example.test/stream", {}, 30);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "late", "body still completes after the header timeout window");
  assert.equal(aborted, false);
});

test("the header timeout aborts a request that never returns headers", async () => {
  let aborted = false;
  const previous = (input, init) => new Promise((resolve, reject) => {
    init.signal?.addEventListener("abort", () => {
      aborted = true;
      reject(init.signal.reason ?? new DOMException("aborted", "AbortError"));
    });
  });
  await assert.rejects(fetchWithHeaderTimeout(previous, "http://example.test/hang", {}, 30));
  assert.equal(aborted, true);
});

test("exhausted pool's 429 retry-after is the earliest exit cooldown, not the last upstream window", async () => {
  const pool = new EgressPool(
    [{ spec: "http://a:1", fresh: true, retries: 0 }, { spec: "http://b:1", fresh: true, retries: 0 }],
    { freshDrawMax: 0 },
  );
  const res = await pool.run(async () => reply(429, { retryAfter: 3600 }));
  assert.equal(res.status, 429);
  const ra = Number(res.headers.get("retry-after"));
  assert.ok(ra >= 297 && ra <= 300, `retry-after must be the 5-min self-check window, got ${ra}`);
  const body = await res.json();
  assert.match(body.error.message, /all egresses exhausted/);
});

test("all-cooling pool answers 429 with retry-after = time to the next healthy exit", async () => {
  const pool = new EgressPool(["direct"], { selfCheckSecs: 45 });
  await pool.run(async () => reply(429, { retryAfter: 45 }));
  const res = await pool.run(async () => { throw new Error("must not dial a cooling exit"); });
  assert.equal(res.status, 429);
  const ra = Number(res.headers.get("retry-after"));
  assert.ok(ra >= 43 && ra <= 45, `retry-after=${ra}`);
  assert.match((await res.json()).error.message, /cooling down/);
});

test("nextAvailableIn is 0 while an exit is healthy, else the soonest cooldown", () => {
  const pool = new EgressPool(["direct", { spec: "http://a:1", fresh: true, retries: 0 }]);
  assert.equal(pool.nextAvailableIn(), 0);
  const now = Date.now();
  pool.exits[0].cooldownUntil = now + 5000; pool.exits[0].cooling = true;
  pool.exits[1].cooldownUntil = now + 9000; pool.exits[1].cooling = true;
  assert.equal(pool.nextAvailableIn(now), 5);
});

test("release() puts a cooled exit at the end of its own group, not the global end", () => {
  const pool = new EgressPool([
    { spec: "http://a:1", label: "EPG-SG-A", fresh: true },
    { spec: "http://b:1", label: "EPG-SG-B", fresh: true },
    { spec: "http://c:1", label: "UR-1-2-3-4", fresh: false },
    { spec: "http://d:1", label: "UR-5-6-7-8", fresh: false },
    { spec: "http://e:1", label: "pool-a", fresh: true },
    "direct",
  ]);
  const ex = (l) => pool.exits.find((e) => e.label === l);
  pool.cool(ex("EPG-SG-A"), 300);
  assert.equal(pool.ordered().length, 5, "cooled exit is out of ordered()");
  pool.release(ex("EPG-SG-A"));
  assert.deepEqual(pool.exits.map((e) => e.label), ["EPG-SG-B", "EPG-SG-A", "UR-1-2-3-4", "UR-5-6-7-8", "pool-a", "direct"]);
  pool.cool(ex("UR-1-2-3-4"), 300);
  pool.release(ex("UR-1-2-3-4"));
  assert.deepEqual(pool.exits.map((e) => e.label), ["EPG-SG-B", "EPG-SG-A", "UR-5-6-7-8", "UR-1-2-3-4", "pool-a", "direct"]);
  assert.equal(pool.snapshot().exits.find((e) => e.label === "UR-1-2-3-4").cooling, false);
});

test("per-group budget skips the rest of a dead group and jumps to the next group", async () => {
  const pool = new EgressPool([
    { spec: "http://e1:1", label: "EPG-SG-A", fresh: false, retries: 0 },
    { spec: "http://u1:1", label: "UR-1-1-1-1", fresh: false, retries: 0 },
    { spec: "http://u2:1", label: "UR-2-2-2-2", fresh: false, retries: 0 },
    { spec: "http://u3:1", label: "UR-3-3-3-3", fresh: false, retries: 0 },
    { spec: "http://p:1", label: "pool-a", fresh: false, retries: 0 },
    "direct",
  ], { maxAttemptsPerGroup: 2, maxAttempts: 0 });
  const seen = [];
  const res = await pool.run(async (exit) => { seen.push(exit.label); return reply(429, { retryAfter: 1 }); });
  assert.equal(res.status, 429);
  assert.deepEqual(seen, ["EPG-SG-A", "UR-1-1-1-1", "UR-2-2-2-2", "pool-a", "direct"],
    "after the UR group budget (2) the rest of UR is skipped and the next group is tried");
});

test("self-check 429 is a quota answer: cooldown stays at selfCheckSecs and never grows", () => {
  const pool = new EgressPool([{ spec: "http://e1:1", label: "EPG-SG-A", fresh: true, retries: 1 }], { selfCheckSecs: 300, cooldownSecs: 300 });
  const exit = pool.exits[0];
  const t = 1_000_000;
  pool.cool(exit, 300, t);
  assert.equal(exit.cooling, true);
  for (let i = 1; i <= 6; i++) {
    const now = t + i * 60_000;
    pool.noteSelfCheckFail(exit, now, 429);
    assert.equal(exit.selfCheckFails, i);
    const left = exit.cooldownUntil - now;
    assert.ok(left <= 300_000, `quota 429 cooldown must stay <= selfCheckSecs, got ${left}ms`);
    assert.equal(left, 300_000, "flat, not exponential: no growth with selfCheckFails");
  }
  assert.ok(exit.cooldownUntil - t <= 300_000 + 6 * 60_000);
  pool.release(exit);
  assert.equal(exit.cooling, false);
  assert.equal(exit.selfCheckFails, 0);
  assert.ok(pool.ordered(t + 7 * 60_000).some((e) => e.label === "EPG-SG-A"), "a 200 self-check releases it for the next request");
});

test("self-check non-429 failure keeps the exponential backoff for EPG/UR", () => {
  const pool = new EgressPool([{ spec: "http://e1:1", label: "EPG-SG-A", fresh: true, retries: 1 }], { selfCheckSecs: 300, selfCheckBackoffSecs: [300, 900, 3600] });
  const exit = pool.exits[0];
  const t = 1_000_000;
  pool.cool(exit, 300, t);
  pool.noteSelfCheckFail(exit, t, 503);
  assert.ok(exit.cooldownUntil - t >= 900_000, "a 5xx still grows to the 15 min rung");
  pool.noteSelfCheckFail(exit, t, 503);
  assert.ok(exit.cooldownUntil - t >= 3_600_000, "and then to the 60 min rung");
});

test("a long-term 429 exit is not probed every self-check tick (probe backoff grows)", () => {
  const pool = new EgressPool(["direct"], { selfCheckSecs: 300, selfCheckProbeBackoffSecs: [300, 600, 1200, 3600] });
  const exit = pool.exits[0];
  const t = 1_000_000;
  pool.cool(exit, 300, t);
  assert.deepEqual(pool.selfCheckDue(t + 60_000), [], "still in the 300s cooldown");
  assert.deepEqual(pool.selfCheckDue(t + 300_000).map((e) => e.label), ["direct"]);

  pool.noteSelfCheckFail(exit, t + 300_000, 429);
  assert.equal(exit.selfCheckAt - (t + 300_000), 300_000, "first probe backoff = selfCheckSecs");
  assert.deepEqual(pool.selfCheckDue(t + 360_000), [], "not probed on the next tick");
  assert.deepEqual(pool.selfCheckDue(t + 600_000).map((e) => e.label), ["direct"]);

  pool.noteSelfCheckFail(exit, t + 600_000, 429);
  assert.equal(exit.selfCheckAt - (t + 600_000), 600_000, "backoff grows with the failure count");
  assert.deepEqual(pool.selfCheckDue(t + 660_000), []);
  assert.deepEqual(pool.selfCheckDue(t + 1_200_000).map((e) => e.label), ["direct"]);

  // one hour of ticks: a bounded number of probes (it was one per 60s tick before the fix)
  const p2 = new EgressPool(["direct"], { selfCheckSecs: 300, selfCheckProbeBackoffSecs: [300, 600, 1200, 3600] });
  const e2 = p2.exits[0];
  p2.cool(e2, 300, t);
  let probes = 0;
  for (let now = t; now <= t + 3_600_000; now += 60_000) {
    if (p2.selfCheckDue(now).includes(e2)) { probes++; p2.noteSelfCheckFail(e2, now, 429); }
  }
  assert.ok(probes > 0 && probes <= 10, `probes in one hour: ${probes} (was 60)`);
});

test("failover budget: pool-a 429/transport reaches the EPG group by attempt 3", async () => {
  const egress = [
    { spec: "http://p:1", label: "pool-a", fresh: true, retries: 1 },
    { spec: "http://e1:1", label: "EPG-SG-A", fresh: true, retries: 1 },
    { spec: "http://e2:1", label: "EPG-SG-B", fresh: true, retries: 1 },
    "direct",
  ];
  const opts = { maxAttempts: 16, maxAttemptsPerGroup: 8, freshDrawMax: 0 };

  const pool = new EgressPool(egress, opts);
  const seen = [];
  const res = await pool.run(async (exit) => { seen.push(exit.label); return exit.label === "pool-a" ? reply(429, { retryAfter: 60 }) : reply(200); });
  assert.equal(res.status, 200);
  assert.deepEqual(seen, ["pool-a", "pool-a", "EPG-SG-A"]);
  assert.ok(seen.indexOf("EPG-SG-A") < 3, "EPG reached within 3 attempts (not after the old 5 on pool-a)");

  const pool2 = new EgressPool(egress, opts);
  const seen2 = [];
  const res2 = await pool2.run(async (exit) => { seen2.push(exit.label); if (exit.label === "pool-a") throw new Error("connect ECONNRESET"); return reply(200); });
  assert.equal(res2.status, 200);
  assert.deepEqual(seen2, ["pool-a", "pool-a", "EPG-SG-A"]);

  const pool3 = new EgressPool(egress, opts);
  const seen3 = [];
  const res3 = await pool3.run(async (exit) => { seen3.push(exit.label); return reply(200); });
  assert.equal(res3.status, 200);
  assert.deepEqual(seen3, ["pool-a"], "a healthy first pool-a attempt still returns directly");
});

test("quota recovery: an EPG quota-429 exit is usable again within selfCheckSecs + one tick", () => {
  const pool = new EgressPool([{ spec: "http://e1:1", label: "EPG-SG-B", fresh: true, retries: 1 }], { selfCheckSecs: 300 });
  const exit = pool.exits[0];
  const t0 = 2_000_000;
  pool.cool(exit, 300, t0);
  const recoverAt = t0 + 3_600_000 + 17_000;
  let releasedAt = null;
  for (let t = t0; t <= recoverAt + 600_000; t += 60_000) {
    if (!pool.selfCheckDue(t).includes(exit)) continue;
    if (t < recoverAt) pool.noteSelfCheckFail(exit, t, 429);
    else { pool.release(exit); releasedAt = t; break; }
  }
  assert.ok(releasedAt, "the exit was released after the quota came back");
  assert.ok(releasedAt - recoverAt <= 300_000 + 60_000, `recovery took ${releasedAt - recoverAt}ms`);
  assert.ok(exit.selfCheckFails <= 20, `only ${exit.selfCheckFails} quota failures, no exponential blow-up`);
});

test("self-check backoff grows 5 -> 15 -> 60 min and resets on release", () => {
  const pool = new EgressPool([{ spec: "http://a:1", label: "UR-1", fresh: false, retries: 0 }]);
  const exit = pool.exits[0];
  const t = 1000000;
  pool.cool(exit, 0, t); // secs<=0: no cool -> use default via cool(300)
  pool.cool(exit, 300, t);
  assert.equal(exit.cooling, true);
  assert.ok(exit.cooldownUntil - t >= 299000);
  pool.noteSelfCheckFail(exit, t);
  assert.equal(exit.selfCheckFails, 1);
  assert.ok(exit.cooldownUntil - t >= 900000);
  pool.noteSelfCheckFail(exit, t);
  assert.ok(exit.cooldownUntil - t >= 3600000);
  pool.release(exit);
  assert.equal(exit.cooling, false);
  assert.equal(exit.selfCheckFails, 0);
});

test("self-check fail never extends the pool-a fresh cooldown beyond freshCooldownSecs", () => {
  const pool = new EgressPool(
    [{ spec: "http://p:1", label: "pool-a", fresh: true, retries: 2 }],
    { freshCooldownSecs: 30 },
  );
  const exit = pool.exits[0];
  const t = 1000000;
  pool.cool(exit, 300, t); // fresh non-EPG/UR group: freshCooldownSecs only
  assert.equal(exit.cooldownUntil - t, 30000);
  for (let i = 1; i <= 5; i++) pool.noteSelfCheckFail(exit, t + i * 1000);
  assert.equal(exit.selfCheckFails, 5);
  assert.equal(exit.cooldownUntil - t, 30000, "self-check fails must not extend the cooldown");
  assert.deepEqual(pool.ordered(t + 30001).map((e) => e.label), ["pool-a"],
    "after the 30s fresh rest the next request can try the pool again");
});

test("repeated self-check fails no longer lock the fresh pool: a request 30s later takes it again", async () => {
  const pool = new EgressPool(
    [{ spec: TRACE, label: "pool-a", fresh: true, retries: 1 }],
    { freshCooldownSecs: 30, quotaRetryThresholdSecs: 0 },
  );
  const first = await pool.run(async () => reply(429, { retryAfter: 3600 }));
  assert.equal(first.status, 429);
  const exit = pool.exits[0];
  const end = exit.cooldownUntil;
  for (let i = 0; i < 5; i++) pool.noteSelfCheckFail(exit);
  assert.equal(exit.cooldownUntil, end, "5 self-check fails did not extend the 30s rest");
  exit.cooldownUntil = Date.now() - 1; // the 30s rest is over
  const seen = [];
  const second = await pool.run(async (e) => { seen.push(e.label); return reply(200); });
  assert.equal(second.status, 200);
  assert.deepEqual(seen, ["pool-a"]);
  assert.equal(pool.snapshot().exits[0].cooling, false);
});

test("self-check body carries a fresh nonce so every probe gets a new session", () => {
  const a = JSON.parse(selfCheckBody());
  const b = JSON.parse(selfCheckBody());
  assert.notEqual(a.messages[0].content, b.messages[0].content);
  assert.equal(a.model, "deepseek-v4.1-flash-free");
  assert.equal(a.max_tokens, 1);
});

test("attemptSessionID is a valid realSessionID-shaped ses_ and differs per attempt", () => {
  const a = attemptSessionID(1790000000000);
  const b = attemptSessionID(1790000000000);
  for (const v of [a, b]) {
    const m = /^ses_[0-9a-f]{9}([0-9a-f]{3})[0-9A-Za-z]{14}$/.exec(v);
    assert.ok(m, `shape: ${v}`);
    assert.ok(0xfff - Number.parseInt(m[1], 16) < 16, `counter check: ${v}`);
  }
  assert.notEqual(a, b, "a fresh ses_ for every attempt");
});

test("attemptSessionHeaders overwrites all four session headers with one attempt's ses_", () => {
  const original = new Headers({
    "x-session-id": "session-00000000-0000-4000-8000-000000000000",
    "x-opencode-session": "session-00000000-0000-4000-8000-000000000000",
    "x-session-affinity": "session-00000000-0000-4000-8000-000000000000",
  });
  const a = attemptSessionHeaders(original, attemptSessionID());
  const b = attemptSessionHeaders(original, attemptSessionID());
  for (const name of ["x-opencode-session", "x-opencode-session-id", "x-session-affinity", "x-session-id"]) {
    assert.equal(a.get(name), a.get("x-opencode-session"), name);
    assert.notEqual(a.get(name), b.get(name), `${name} differs per attempt`);
  }
  assert.equal(original.get("x-session-id"), "session-00000000-0000-4000-8000-000000000000",
    "the caller's headers are not mutated");
});

test("fresh pool short rest expires: the next request retries it without a self-check", async () => {
  const pool = new EgressPool([{ spec: TRACE, fresh: true, retries: 1 }], { freshCooldownSecs: 30, quotaRetryThresholdSecs: 0, freshDrawMax: 0 });
  let calls = 0;
  const first = await pool.run(async () => { calls++; return reply(429, { retryAfter: 3600 }); });
  assert.equal(first.status, 429);
  assert.equal(calls, 2, "fresh exit exhausted its retries");
  const ex = pool.exits[0];
  assert.equal(ex.cooling, true);
  const secs = (ex.cooldownUntil - Date.now()) / 1000;
  assert.ok(secs > 29 && secs <= 31, `short fresh cooldown, got ${secs}s`);
  assert.equal(pool.ordered().length, 0, "still resting right after the failed request");
  assert.equal(pool.nextAvailableIn(Date.now() + 31000), 0, "no 5-min wait");

  ex.cooldownUntil = Date.now() - 1; // the short rest is over
  const seen = [];
  const second = await pool.run(async (exit) => { seen.push(exit.label); return reply(200); });
  assert.equal(second.status, 200);
  assert.deepEqual(seen, [TRACE], "next request retried the fresh pool without a self-check tick");
  assert.equal(pool.snapshot().exits[0].cooling, false);
});

test("freshCooldownSecs leaves EPG/UR cooling at selfCheckSecs", () => {
  const pool = new EgressPool([
    { spec: TRACE, label: "EPG-SG-A", fresh: true, retries: 1 },
    { spec: TRACE, label: "UR-1-2-3-4", fresh: true, retries: 1 },
    { spec: TRACE, label: "pool-a", fresh: true, retries: 1 },
  ], { freshCooldownSecs: 30 });
  const t = Date.now();
  for (const e of pool.exits) pool.cool(e, 1, t);
  const [epg, ur, pool60] = pool.exits.map((e) => Math.round((e.cooldownUntil - t) / 1000));
  assert.ok(epg >= 299 && epg <= 300, `EPG ${epg}s`);
  assert.ok(ur >= 299 && ur <= 300, `UR ${ur}s`);
  assert.ok(pool60 >= 29 && pool60 <= 30, `pool-a ${pool60}s`);
});

test("a URnetwork token subdomain is redacted in snapshots", () => {
  const token = "a1b2c3".repeat(10) + "de";
  const url = `https://${token}.edge.example:7167`;
  const pool = new EgressPool([{ spec: url, label: "UR-1-2-3-4", fresh: false, retries: 0 }]);
  const text = JSON.stringify(pool.snapshot());
  assert.ok(!text.includes(token.slice(0, 8)), "token subdomain leaked");
  assert.match(pool.snapshot().exits[0].spec, /\*\*\*/);
});

test("env exit resolves every backend address into sorted A/B exits", async () => {
  const lookup = async () => [{ address: "10.0.0.2", family: 4 }, { address: "10.0.0.1", family: 4 }];
  const exits = await resolveEnvExits(
    [{ spec: "env:HTTPS_PROXY", label: "EPG-SG", fresh: true, retries: 1 }, "direct"],
    { env: { HTTPS_PROXY: "http://epg.example:1080" }, lookup },
  );
  assert.deepEqual(exits.map((e) => (typeof e === "string" ? [e, e] : [e.label, e.spec])), [
    ["EPG-SG-A", "http://10.0.0.1:1080"],
    ["EPG-SG-B", "http://10.0.0.2:1080"],
    ["direct", "direct"],
  ]);
  assert.deepEqual(exits[0].env, { url: "http://epg.example:1080/", slot: 0 });
  assert.equal(exits[1].env.slot, 1);
  assert.equal(exits[0].fresh, true);
  assert.equal(exits[0].retries, 1);
});

test("env exit reads MAGPIE_ prefixed vars and skips a missing proxy", async () => {
  const lookup = async () => [{ address: "10.0.0.1" }];
  const fromHost = await resolveEnvExits([{ spec: "env", label: "EPG-SG" }], {
    env: { MAGPIE_HTTPS_PROXY: "http://epg.example:1080" },
    lookup,
  });
  assert.deepEqual(fromHost.map((e) => [e.label, e.spec]), [["EPG-SG-A", "http://10.0.0.1:1080"]]);
  const missing = await resolveEnvExits([{ spec: "env", label: "EPG-SG" }, "direct"], { env: {}, lookup });
  assert.deepEqual(missing, ["direct"]);
});

test("env exit keeps the hostname when DNS fails and re-resolves per attempt", async () => {
  const exit = (await resolveEnvExits([{ spec: "env:HTTPS_PROXY", label: "EPG-SG" }], {
    env: { HTTPS_PROXY: "http://epg.example:1080" },
    lookup: async () => { throw new Error("dns down"); },
  }))[0];
  assert.equal(exit.spec, "http://epg.example:1080");
  assert.equal(exit.env.slot, 0);
  const moved = await envExitProxy(exit, { lookup: async () => [{ address: "10.0.0.9" }] });
  assert.equal(moved, "http://10.0.0.9:1080");
  assert.equal(exit.spec, "http://10.0.0.9:1080");
  const kept = await envExitProxy(exit, { lookup: async () => { throw new Error("dns down"); } });
  assert.equal(kept, "http://10.0.0.9:1080");
});

test("env exit re-resolves its slot and clamps when a backend disappears", async () => {
  const exits = await resolveEnvExits([{ spec: "env:HTTPS_PROXY", label: "EPG-SG" }], {
    env: { HTTPS_PROXY: "http://epg.example:1080" },
    lookup: async () => [{ address: "10.0.0.1" }, { address: "10.0.0.2" }],
  });
  const second = exits[1];
  assert.equal(await envExitProxy(second, { lookup: async () => [{ address: "10.0.0.7" }, { address: "10.0.0.8" }] }), "http://10.0.0.8:1080");
  assert.equal(await envExitProxy(second, { lookup: async () => [{ address: "10.0.0.7" }] }), "http://10.0.0.7:1080");
  assert.equal(await envExitProxy({ spec: "http://a:1" }), "http://a:1");
});

test("normalizeExits keeps env metadata for the pool", () => {
  const [e] = normalizeExits([{ spec: "http://10.0.0.1:1080", label: "EPG-SG-A", env: { url: "http://epg.example:1080/", slot: 0 } }]);
  assert.deepEqual(e.env, { url: "http://epg.example:1080/", slot: 0 });
});

test("redactText covers URL userinfo, query/fragment tokens, bearer and key shapes", () => {
  const sk = "sk" + "-abcdefgh12345678";
  const ghp = "ghp" + "_0123456789abcdefghij";
  const pat = "github_pat" + "_" + "a".repeat(24);
  const s = "see https://user:pass@proxy.example:8080/x?token=abc123&sig=zzz#access_token=frag "
    + `Bearer eyJhbGciOi.abc.def ${sk} ${ghp} ${pat}`;
  const out = redactText(s);
  for (const leak of ["pass@", "abc123", "zzz", "frag", "eyJhbGciOi", sk.slice(0, 11), ghp.slice(0, 12), pat.slice(0, 20)]) {
    assert.ok(!out.includes(leak), `leaked ${leak}: ${out}`);
  }
  assert.match(out, /https:\/\/\*\*\*:\*\*\*@proxy\.example:8080/);
  assert.match(out, /Bearer \*\*\*/);
});

test("redactText redacts a long token subdomain (URnetwork-style)", () => {
  const token = "abcdef0123".repeat(6) + "abcd";
  const out = redactText(`https://${token}.edge.example:8443`);
  assert.ok(!out.includes(token.slice(0, 16)), out);
  assert.match(out, /https:\/\/\*\*\*\.edge\.example:8443/);
});

test("redactSpec covers URL credentials, query and fragment secrets and token subdomains", () => {
  assert.equal(redactSpec("http://user:pw@host:1/p?x=1#frag"), "http://***:***@host:1/p?***#***");
  assert.equal(redactSpec(`https://${"a".repeat(24)}.edge.example:1`), "https://***.edge.example:1/");
  assert.equal(redactSpec("direct"), "direct");
});

test("validateOptions accepts a sane config and reports bad egress/numeric values without echoing the spec", () => {
  const good = {
    egress: [
      { spec: "direct" },
      { spec: "http://192.0.2.1:8080", label: "p1", fresh: true, retries: 2 },
      { spec: "env:HTTPS_PROXY", label: "EPG-SG" },
    ],
    strategy: "failover",
    maxAttempts: 16,
    maxAttemptsPerGroup: 8,
    cooldownSecs: 300,
    selfCheckSecs: 300,
    selfCheckMs: 60000,
    selfCheckSample: 3,
    selfCheckBackoffSecs: [300, 900, 3600],
    selfCheckProbeBackoffSecs: [300, 600, 1200, 3600],
    freshCooldownSecs: 30,
    timeoutMs: 60000,
  };
  assert.deepEqual(validateOptions(good), []);
  assert.deepEqual(validateOptions({}), []);
  assert.deepEqual(validateOptions({ egress: ["direct", "env", "env:MY_PROXY"] }), []);

  const bad = validateOptions({
    egress: [{ spec: "socks5://x:1" }, { spec: "http://x:1", label: "a" }, { spec: "http://y:1", label: "a" }, { spec: "http://z:1", fresh: "yes", retries: -1 }],
    strategy: "random",
    maxAttempts: 0,
    freshCooldownSecs: -1,
    selfCheckBackoffSecs: [1, -2],
    selfCheckProbeBackoffSecs: "not-an-array",
  });
  assert.ok(bad.length >= 5, `expected several problems: ${bad.join(" | ")}`);
  assert.ok(!bad.join(" ").includes("socks5://x:1"), "must not echo the raw spec");
  assert.match(bad.join(" "), /egress\[0\].*http\(s\) URL/);
  assert.match(bad.join(" "), /duplicate label/);
  assert.match(bad.join(" "), /strategy must be/);
  assert.match(bad.join(" "), /selfCheckProbeBackoffSecs must be an array of numbers/);
  assert.match(validateOptions({ selfCheckProbeBackoffSecs: [1, -2] }).join(" "), /selfCheckProbeBackoffSecs must be an array of numbers/);
});

test("writeStateFile writes atomically with 0600 permissions (also on an existing file)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zen-multi-state-"));
  try {
    const file = path.join(dir, "state.json");
    fs.writeFileSync(file, "old", { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    await writeStateFile(file, { a: 1 });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { a: 1 });
    assert.deepEqual(fs.readdirSync(dir), ["state.json"], "no temp file left behind");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("status UI: GET / plus /api/status, redacted payload, no write route, localhost-only CORS", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zen-multi-ui-"));
  const statePath = path.join(dir, "zen-multi-egress-state.json");
  const skA = "s" + "k-verysecrettoken12345";
  const skB = "s" + "k-secret129381923";
  fs.writeFileSync(statePath, JSON.stringify({
    startedAt: "2026-01-01T00:00:00.000Z",
    strategy: "failover",
    stats: { total: 2, ok: 1, failed: 1, attempts: 3, fallbacks: 1 },
    last: { at: "2026-01-01T00:00:01.000Z", ms: 5, attempts: 2, ok: false, status: 429, fallback: true, exits: ["pool-a"], error: "Bearer " + skA },
    exits: [{
      label: "pool-a", spec: "http://user:pw@proxy.example:1/?token=abc", fresh: true, retries: 2,
      attempts: 3, ok: 1, quota429: 1, forbidden403: 0, server5xx: 0, transport: 0, other: 0,
      cooling: false, cooldownUntil: null, selfCheckFails: 0, lastStatus: 429,
      lastError: "https://x.example/?token=secretvalue Bearer " + skB, lastAt: "2026-01-01T00:00:01.000Z",
    }],
  }));
  const options = {
    strategy: "failover", maxAttempts: 16, cooldownSecs: 300, selfCheckMs: 60000, freshCooldownSecs: 30,
    egress: [{ spec: "http://user:secret@proxy.example:1", label: "pool-a", fresh: true, retries: 2 }],
  };
  const svc = await startUiServer({ port: 0, statePath, options });
  const base = `http://127.0.0.1:${svc.port}`;
  try {
    const page = await fetch(base + "/");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    const html = await page.text();
    assert.ok(!html.includes("https://"), "page must not reference external URLs");

    const api = await fetch(base + "/api/status");
    assert.equal(api.status, 200);
    const data = await api.json();
    assert.equal(data.readOnly, true);
    assert.equal(data.config.strategy, "failover");
    assert.equal(data.config.maxAttempts, 16);
    assert.equal(data.config.freshCooldownSecs, 30);
    assert.equal(data.stats.total, 2);
    assert.equal(data.stats.fallbacks, 1);
    assert.equal(data.exits[0].label, "pool-a");
    assert.match(data.exits[0].lastError, /\*\*\*/);
    const text = JSON.stringify(data);
    for (const leak of ["secret", "secretvalue", "verysecrettoken", "pw@", "token=abc"]) assert.ok(!text.includes(leak), `leaked ${leak}`);
    assert.match(data.exits[0].spec, /\*\*\*/);

    const post = await fetch(base + "/api/status", { method: "POST" });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET, HEAD");
    assert.equal((await fetch(base + "/nope")).status, 404);

    const evil = await fetch(base + "/api/status", { headers: { origin: "https://evil.example" } });
    assert.equal(evil.headers.get("access-control-allow-origin"), null);
    const local = await fetch(base + "/api/status", { headers: { origin: "http://localhost:1234" } });
    assert.equal(local.headers.get("access-control-allow-origin"), "http://localhost:1234");
  } finally {
    await new Promise((r) => svc.server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("quotaRetryThresholdSecs/quotaRetryBudgetMs: defaults and validateOptions range", () => {
  const pool = new EgressPool(["direct"]);
  assert.equal(pool.options.quotaRetryThresholdSecs, 45);
  assert.equal(pool.options.quotaRetryBudgetMs, 120000);
  assert.deepEqual(validateOptions({ quotaRetryThresholdSecs: 45, quotaRetryBudgetMs: 120000 }), []);
  assert.match(validateOptions({ quotaRetryThresholdSecs: -1 }).join(" "), /quotaRetryThresholdSecs must be a number in \[0, 3600\]/);
  assert.match(validateOptions({ quotaRetryBudgetMs: 600001 }).join(" "), /quotaRetryBudgetMs must be a number in \[0, 600000\]/);
});

test("bounded quota wait: all 429, fresh pool cooling 30s -> wait -> retry -> 200", async () => {
  const slept = [];
  const pool = new EgressPool(
    [{ spec: TRACE, label: "pool-a", fresh: true, retries: 1 }],
    { freshCooldownSecs: 30, quotaRetryThresholdSecs: 45, quotaRetryBudgetMs: 60000, freshDrawMax: 0, sleep: async (ms) => slept.push(ms) },
  );
  let calls = 0;
  const res = await pool.run(async () => (++calls <= 2 ? reply(429, { retryAfter: 60 }) : reply(200)));
  assert.equal(res.status, 200);
  assert.equal(calls, 3, "2 first-round attempts + 1 wait-retry");
  assert.equal(slept.length, 1);
  assert.ok(slept[0] >= 29000 && slept[0] <= 30000, `waited for the cooldown, got ${slept[0]}ms`);
  const s = pool.snapshot();
  assert.equal(s.stats.attempts, 3);
  assert.equal(s.stats.ok, 1);
  assert.equal(s.last.waitedMs, slept[0]);
  assert.equal(s.exits[0].ok, 1);
  assert.equal(s.exits[0].cooling, false);
});

test("bounded quota wait boundaries: cooldown beyond threshold or no fresh exit -> no wait, immediate 429 with next-retry", async () => {
  const slept = [];
  const short = new EgressPool([{ spec: TRACE, label: "pool-a", fresh: true, retries: 0 }], {
    freshCooldownSecs: 30, quotaRetryThresholdSecs: 5, quotaRetryBudgetMs: 60000, sleep: async (ms) => slept.push(ms),
  });
  const r1 = await short.run(async () => reply(429, { retryAfter: 60 }));
  assert.equal(r1.status, 429);
  assert.equal(slept.length, 0, "a 30s cooldown is beyond the 5s threshold: no wait");
  const ra1 = Number(r1.headers.get("retry-after"));
  assert.ok(ra1 >= 28 && ra1 <= 30, `retry-after ${ra1}`);
  assert.match((await r1.json()).error.message, /all egresses exhausted/);

  const direct = new EgressPool(["direct"], { quotaRetryThresholdSecs: 45, quotaRetryBudgetMs: 60000, sleep: async (ms) => slept.push(ms) });
  const r2 = await direct.run(async () => reply(429, { retryAfter: 60 }));
  assert.equal(r2.status, 429);
  assert.equal(slept.length, 0, "no fresh exit: no wait");
});

test("bounded quota wait: a short budget is not waited; multi-round waits stop at the budget with 429", async () => {
  const slept = [];
  const noBudget = new EgressPool([{ spec: TRACE, label: "pool-a", fresh: true, retries: 1 }], {
    freshCooldownSecs: 30, quotaRetryThresholdSecs: 45, quotaRetryBudgetMs: 1000, freshDrawMax: 0, sleep: async (ms) => slept.push(ms),
  });
  let a = 0;
  const r1 = await noBudget.run(async () => { a++; return reply(429, { retryAfter: 60 }); });
  assert.equal(r1.status, 429);
  assert.equal(a, 2);
  assert.equal(slept.length, 0, "the 30s wait does not fit the 1s budget");

  const realNow = Date.now;
  let clock = 1_800_000_000_000;
  Date.now = () => clock;
  try {
    const waited = [];
    const p = new EgressPool([{ spec: TRACE, label: "pool-a", fresh: true, retries: 1 }], {
      freshCooldownSecs: 30, quotaRetryThresholdSecs: 45, quotaRetryBudgetMs: 60000, freshDrawMax: 0,
      sleep: async (ms) => { waited.push(ms); clock += ms; },
    });
    let b = 0;
    const r2 = await p.run(async () => { b++; return reply(429, { retryAfter: 60 }); });
    assert.equal(r2.status, 429);
    assert.equal(waited.length, 2, "two 30s waits fit the 60s budget, then it stops");
    assert.equal(b, 4, "2 first-round attempts + 2 wait-retries");
    const ra = Number(r2.headers.get("retry-after"));
    assert.ok(ra >= 28 && ra <= 30, `retry-after ${ra}`);
    assert.match((await r2.json()).error.message, /all egresses exhausted/);
    assert.equal(p.snapshot().stats.attempts, 4);
    assert.equal(p.snapshot().last.waits, 2);
  } finally {
    Date.now = realNow;
  }
});

test("quota-429 deweight: a sticky fixed exit gets one attempt and the fresh pool gets the wait-retry", async () => {
  const egress = [
    { spec: "http://p:1", label: "pool-a", fresh: true, retries: 1 },
    { spec: "http://e1:1", label: "EPG-SG-A", fresh: true, retries: 1 },
    { spec: "http://e2:1", label: "EPG-SG-B", fresh: true, retries: 1 },
    "direct",
  ];
  const slept = [];
  const pool = new EgressPool(egress, {
    freshCooldownSecs: 30, quotaRetryThresholdSecs: 45, quotaRetryBudgetMs: 60000,
    maxAttempts: 16, maxAttemptsPerGroup: 8, freshDrawMax: 0, sleep: async (ms) => slept.push(ms),
  });
  const ex = (l) => pool.exits.find((e) => e.label === l);
  for (const [label, n] of [["EPG-SG-A", 6], ["EPG-SG-B", 6], ["direct", 3], ["pool-a", 4]]) ex(label).quota429Streak = n;
  ex("pool-a").lastOkAt = Date.now() - 60_000;

  const seen = [];
  let pFresh = 0;
  const res = await pool.run(async (exit) => {
    seen.push(exit.label);
    if (exit.label === "pool-a") { pFresh++; if (pFresh > 2) return reply(200); }
    return reply(429, { retryAfter: 60 });
  });
  assert.equal(res.status, 200);
  assert.deepEqual(seen, ["pool-a", "pool-a", "EPG-SG-A", "EPG-SG-B", "direct", "pool-a"]);
  assert.equal(slept.length, 1, "the fresh pool is retried after the bounded wait");
  assert.deepEqual(
    Object.fromEntries(pool.exits.map((e) => [e.label, e.attempts])),
    { "pool-a": 3, "EPG-SG-A": 1, "EPG-SG-B": 1, direct: 1 },
    "sticky fixed exits are deweighted to one attempt",
  );
});

test("05:06 shape: 7 attempts 22.8s all 429 -> deweight + bounded wait -> 200 within the 60s budget", async () => {
  const realNow = Date.now;
  let clock = 1_800_000_000_000;
  Date.now = () => clock;
  try {
    const egress = [
      { spec: "http://p:1", label: "pool-a", fresh: true, retries: 1 },
      { spec: "http://e1:1", label: "EPG-SG-A", fresh: true, retries: 1 },
      { spec: "http://e2:1", label: "EPG-SG-B", fresh: true, retries: 1 },
      "direct",
    ];
    const slept = [];
    const pool = new EgressPool(egress, {
      freshCooldownSecs: 30, quotaRetryThresholdSecs: 45, quotaRetryBudgetMs: 60000,
      maxAttempts: 16, maxAttemptsPerGroup: 8, freshDrawMax: 0, sleep: async (ms) => { slept.push(ms); clock += ms; },
    });
    const ex = (l) => pool.exits.find((e) => e.label === l);
    for (const [label, n] of [["EPG-SG-A", 6], ["EPG-SG-B", 6], ["direct", 3], ["pool-a", 4]]) ex(label).quota429Streak = n;
    ex("pool-a").lastOkAt = clock - 60_000;

    const started = clock;
    let pFresh = 0;
    const res = await pool.run(async (exit) => {
      clock += 3262; // 22.8s / 7 attempts at 05:06
      if (exit.label === "pool-a") { pFresh++; if (pFresh > 2) return reply(200); }
      return reply(429, { retryAfter: 60 });
    });
    const elapsed = clock - started;
    assert.equal(res.status, 200);
    assert.ok(slept.length === 1, "one bounded wait happened");
    assert.ok(elapsed <= 60000, `total ${elapsed}ms <= 60000ms budget`);
  } finally {
    Date.now = realNow;
  }
});

test("healthy: the first pool-a attempt still returns at once and never waits", async () => {
  const slept = [];
  const pool = new EgressPool(
    [{ spec: "http://p:1", label: "pool-a", fresh: true, retries: 1 }, "direct"],
    { freshCooldownSecs: 30, quotaRetryThresholdSecs: 45, quotaRetryBudgetMs: 60000, sleep: async (ms) => slept.push(ms) },
  );
  let calls = 0;
  const res = await pool.run(async () => { calls++; return reply(200); });
  assert.equal(res.status, 200);
  assert.equal(calls, 1);
  assert.equal(slept.length, 0);
});

test("all-cooling entry: a fresh pool cooling 30s is waited for, then the request returns 200", async () => {
  const realNow = Date.now;
  let clock = 1_800_000_000_000;
  Date.now = () => clock;
  try {
    const slept = [];
    const pool = new EgressPool(
      [{ spec: "http://p:1", label: "pool-a", fresh: true, retries: 1 }, "direct"],
      { freshCooldownSecs: 30, quotaRetryThresholdSecs: 45, quotaRetryBudgetMs: 120000,
        sleep: async (ms) => { slept.push(ms); clock += ms; } },
    );
    pool.exits[0].cooling = true;
    pool.exits[0].cooldownUntil = clock + 30000;
    pool.exits[1].cooling = true;
    pool.exits[1].cooldownUntil = clock + 300000;
    let calls = 0;
    const res = await pool.run(async () => { calls++; return reply(200); });
    assert.equal(res.status, 200, "not an immediate 429 while a fresh pool is about to be available");
    assert.equal(calls, 1);
    assert.deepEqual(slept, [30000]);
    assert.equal(pool.snapshot().last.waitedMs, 30000);
    assert.equal(pool.snapshot().last.waits, 1);
  } finally {
    Date.now = realNow;
  }
});

test("all-cooling entry boundaries: no fresh exit / beyond threshold / short budget -> immediate 429 with next-retry", async () => {
  const realNow = Date.now;
  let clock = 1_800_000_000_000;
  Date.now = () => clock;
  try {
    const slept = [];
    const direct = new EgressPool(["direct"], {
      quotaRetryThresholdSecs: 45, quotaRetryBudgetMs: 120000, sleep: async (ms) => slept.push(ms),
    });
    direct.exits[0].cooling = true;
    direct.exits[0].cooldownUntil = clock + 300000;
    const r1 = await direct.run(async () => { throw new Error("must not dial a cooling exit"); });
    assert.equal(r1.status, 429);
    assert.equal(slept.length, 0);
    const ra1 = Number(r1.headers.get("retry-after"));
    assert.ok(ra1 >= 298 && ra1 <= 300, `retry-after ${ra1}`);
    assert.match((await r1.json()).error.message, /cooling down/);

    const far = new EgressPool([{ spec: "http://p:1", label: "pool-a", fresh: true, retries: 1 }, "direct"], {
      freshCooldownSecs: 30, quotaRetryThresholdSecs: 45, quotaRetryBudgetMs: 120000, sleep: async (ms) => slept.push(ms),
    });
    far.exits[0].cooling = true;
    far.exits[0].cooldownUntil = clock + 50000;
    far.exits[1].cooling = true;
    far.exits[1].cooldownUntil = clock + 300000;
    const r2 = await far.run(async () => { throw new Error("must not dial a cooling exit"); });
    assert.equal(r2.status, 429);
    assert.equal(slept.length, 0, "a 50s cooldown is beyond the 45s threshold");
    const ra2 = Number(r2.headers.get("retry-after"));
    assert.ok(ra2 >= 48 && ra2 <= 50, `retry-after ${ra2}`);
    assert.match((await r2.json()).error.message, /cooling down/);

    const noBudget = new EgressPool([{ spec: "http://p:1", label: "pool-a", fresh: true, retries: 1 }, "direct"], {
      freshCooldownSecs: 30, quotaRetryThresholdSecs: 45, quotaRetryBudgetMs: 1000, sleep: async (ms) => slept.push(ms),
    });
    noBudget.exits[0].cooling = true;
    noBudget.exits[0].cooldownUntil = clock + 30000;
    noBudget.exits[1].cooling = true;
    noBudget.exits[1].cooldownUntil = clock + 300000;
    const r3 = await noBudget.run(async () => { throw new Error("must not dial a cooling exit"); });
    assert.equal(r3.status, 429);
    assert.equal(slept.length, 0, "the 30s wait does not fit the 1s budget");
    const ra3 = Number(r3.headers.get("retry-after"));
    assert.ok(ra3 >= 28 && ra3 <= 30, `retry-after ${ra3}`);
  } finally {
    Date.now = realNow;
  }
});

test("multi-round quota wait: two short cooldowns are waited through and the request returns 200", async () => {
  const realNow = Date.now;
  let clock = 1_800_000_000_000;
  Date.now = () => clock;
  try {
    const slept = [];
    const pool = new EgressPool([{ spec: TRACE, label: "pool-a", fresh: true, retries: 1 }], {
      freshCooldownSecs: 30, quotaRetryThresholdSecs: 45, quotaRetryBudgetMs: 120000, freshDrawMax: 0,
      sleep: async (ms) => { slept.push(ms); clock += ms; },
    });
    let calls = 0;
    const res = await pool.run(async () => (++calls <= 3 ? reply(429, { retryAfter: 60 }) : reply(200)));
    assert.equal(res.status, 200);
    assert.equal(calls, 4, "2 first-round attempts + 2 wait-retries");
    assert.deepEqual(slept, [30000, 30000]);
    assert.equal(pool.snapshot().last.waits, 2);
    assert.equal(pool.snapshot().last.waitedMs, 60000);
  } finally {
    Date.now = realNow;
  }
});

test("quota wait responds to AbortSignal: an aborted wait rejects with AbortError", async () => {
  const pool = new EgressPool(
    [{ spec: "http://p:1", label: "pool-a", fresh: true, retries: 1 }, "direct"],
    { freshCooldownSecs: 0.2, quotaRetryThresholdSecs: 45, quotaRetryBudgetMs: 120000 },
  );
  pool.exits[0].cooling = true;
  pool.exits[0].cooldownUntil = Date.now() + 200;
  pool.exits[1].cooling = true;
  pool.exits[1].cooldownUntil = Date.now() + 300000;
  let calls = 0;
  await assert.rejects(
    pool.run(async () => { calls++; return reply(200); }, { signal: AbortSignal.timeout(20) }),
    (e) => e?.name === "AbortError",
  );
  assert.equal(calls, 0, "the abort happened while waiting, before any upstream attempt");
  assert.equal(pool.snapshot().stats.failed, 1);
  assert.match(pool.snapshot().last.error, /abort/i);
});

test("2026-12-29 06:54 shape: pool-a 429 cycles until 06:56:21 recovery -> 200 within the default 120s budget", async () => {
  const realNow = Date.now;
  const t0 = 1_800_000_000_000;
  let clock = t0;
  const recoveryAt = t0 + 103000; // 06:54:38 -> 06:56:21
  Date.now = () => clock;
  try {
    const egress = [
      { spec: "http://p:1", label: "pool-a", fresh: true, retries: 1 },
      { spec: "http://e1:1", label: "EPG-SG-A", fresh: true, retries: 1 },
      { spec: "http://e2:1", label: "EPG-SG-B", fresh: true, retries: 1 },
      "direct",
    ];
    const slept = [];
    const pool = new EgressPool(egress, {
      freshCooldownSecs: 30, quotaRetryThresholdSecs: 45,
      maxAttempts: 16, maxAttemptsPerGroup: 8, freshDrawMax: 0,
      sleep: async (ms) => { slept.push(ms); clock += ms; },
    });
    const ex = (l) => pool.exits.find((e) => e.label === l);
    // EPG had served successes before, so it was not deweighted: the 06:54 round had 7 attempts.
    for (const l of ["EPG-SG-A", "EPG-SG-B"]) ex(l).lastOkAt = t0 - 60000;
    const started = clock;
    const res = await pool.run(async (exit) => {
      clock += 2857;
      if (exit.label === "pool-a" && clock >= recoveryAt) return reply(200);
      return reply(429, { retryAfter: 60 });
    });
    const elapsed = clock - started;
    assert.equal(res.status, 200);
    assert.ok(slept.length >= 2, `multiple bounded waits: ${slept.length}`);
    assert.ok(elapsed <= 120000, `total ${elapsed}ms <= default 120000ms budget`);
    assert.ok(elapsed >= 103000, "it only succeeded after the 06:56:21 recovery");
  } finally {
    Date.now = realNow;
  }
});

test("2026-12-29 06:55:30 shape: all exits cooling, pool-a back at 06:56:21 -> 200 (was a 2ms 429)", async () => {
  const realNow = Date.now;
  const t0 = 1_800_000_000_000;
  let clock = t0;
  const recoveryAt = t0 + 51000; // 06:55:30 -> 06:56:21
  Date.now = () => clock;
  try {
    const egress = [
      { spec: "http://p:1", label: "pool-a", fresh: true, retries: 1 },
      { spec: "http://e1:1", label: "EPG-SG-A", fresh: true, retries: 1 },
      { spec: "http://e2:1", label: "EPG-SG-B", fresh: true, retries: 1 },
      "direct",
    ];
    const slept = [];
    const pool = new EgressPool(egress, {
      freshCooldownSecs: 30, quotaRetryThresholdSecs: 45, quotaRetryBudgetMs: 120000,
      sleep: async (ms) => { slept.push(ms); clock += ms; },
    });
    for (const e of pool.exits) {
      e.cooling = true;
      e.cooldownUntil = clock + (e.label === "pool-a" ? 26880 : 300000);
    }
    const started = clock;
    let calls = 0;
    const res = await pool.run(async (exit) => {
      calls++;
      clock += 1000;
      if (exit.label === "pool-a" && clock >= recoveryAt) return reply(200);
      return reply(429, { retryAfter: 60 });
    });
    const elapsed = clock - started;
    assert.equal(res.status, 200);
    assert.ok(slept.length >= 1);
    assert.ok(elapsed <= 120000, `total ${elapsed}ms <= 120000ms budget`);
    assert.ok(elapsed >= 51000, "it waited through the 06:55:56 cooldown and only succeeded after recovery");
    assert.ok(calls >= 2, "it did not return a 2ms 429");
  } finally {
    Date.now = realNow;
  }
});


const dshTool = (name) => ({
  type: "function",
  function: {
    name,
    description: `DSH ${name} tool`,
    parameters: { type: "object", properties: { value: { type: "string" } } },
  },
});

test("tool aliasing: default 51 agent tools collapse into one execute (direct mapping off)", () => {
  const tools = Array.from({ length: 51 }, (_, i) => dshTool(`agent_tool_${i}`));
  tools[3] = { type: "function", function: { name: "edit", description: "Edit", parameters: { type: "object", properties: { file_path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } } } } };
  tools[7] = { type: "function", function: { name: "read", description: "Read", parameters: { type: "object", properties: { file_path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } } } } };
  const body = {
    model: "deepseek-v4.1-flash-free",
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      { role: "assistant", content: null, tool_calls: [
        { id: "call_1", type: "function", function: { name: "grep", arguments: '{"pattern":"x"}' } },
        { id: "call_2", type: "function", function: { name: "read", arguments: '{"file_path":"a","offset":1,"limit":2}' } },
      ] },
      { role: "tool", tool_call_id: "call_1", content: "ok" },
      { role: "tool", tool_call_id: "call_2", content: "ok" },
    ],
    tools,
    tool_choice: { type: "function", function: { name: "grep" } },
  };
  const out = rewriteToolRequest(JSON.stringify(body), DEFAULT_TOOL_ALIASING);
  assert.equal(out.aliased, true);
  assert.equal(out.toolCount, 51);
  assert.equal(out.directToolCount, 0);
  assert.equal(out.wrappedToolCount, 51);
  const rewritten = JSON.parse(out.body);
  assert.deepEqual(rewritten.tools.map((tool) => tool.function.name), ["execute"]);
  assert.ok(OPENCODE_TOOLS.has(rewritten.tools[0].function.name));
  const exec = rewritten.tools[0];
  assert.deepEqual(Object.keys(exec.function.parameters.properties).sort(), ["arguments", "tool"]);
  assert.equal(exec.function.parameters.properties.tool.enum.length, 51);
  assert.ok(exec.function.parameters.properties.tool.enum.includes("edit"));
  assert.ok(exec.function.parameters.properties.tool.enum.includes("read"));
  assert.match(exec.function.description, /agent_tool_50/);
  assert.equal(rewritten.tool_choice.function.name, "execute");
  const [call1, call2] = rewritten.messages[2].tool_calls;
  assert.equal(call1.id, "call_1");
  assert.equal(call1.function.name, "execute");
  assert.deepEqual(JSON.parse(call1.function.arguments), { tool: "grep", arguments: { pattern: "x" } });
  assert.equal(call2.id, "call_2");
  assert.equal(call2.function.name, "execute");
  assert.deepEqual(JSON.parse(call2.function.arguments), { tool: "read", arguments: { file_path: "a", offset: 1, limit: 2 } });
  assert.equal(rewritten.messages[3].content, "ok");
  assert.equal(rewritten.messages[4].tool_call_id, "call_2");
  assert.match(out.body, /agent_tool_50/);
});

test("tool aliasing: no tools leaves the request body byte-for-byte unchanged", () => {
  const body = JSON.stringify({ model: "m", messages: [{ role: "user", content: "ping" }], max_tokens: 1 });
  const out = rewriteToolRequest(body, DEFAULT_TOOL_ALIASING);
  assert.equal(out.aliased, false);
  assert.equal(out.body, body);
});

test("tool aliasing: non-stream response calls are unwrapped to the agent name and args", async () => {
  const value = {
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "execute", arguments: '{"tool":"read","arguments":{"file_path":"a","offset":1,"limit":2}}' } },
          { id: "c2", type: "function", function: { name: "execute", arguments: '{"tool":"grep","arguments":{"pattern":"x"}}' } },
          { id: "c3", type: "function", function: { name: "shell", arguments: '{"command":"pwd"}' } },
        ],
      },
      finish_reason: "tool_calls",
    }],
  };
  const res = await unwrapToolResponse(new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } }), "execute");
  const out = await res.json();
  const calls = out.choices[0].message.tool_calls;
  assert.equal(calls[0].function.name, "read");
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { file_path: "a", offset: 1, limit: 2 });
  assert.equal(calls[1].function.name, "grep");
  assert.deepEqual(JSON.parse(calls[1].function.arguments), { pattern: "x" });
  assert.equal(calls[2].function.name, "shell");
  assert.equal(calls[2].function.arguments, '{"command":"pwd"}');
});

test("tool aliasing: SSE tool calls are unwrapped and content events pass through", async () => {
  const content = { choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }] };
  const toolEvent = {
    choices: [{
      index: 0,
      delta: {
        tool_calls: [
          { index: 0, id: "c1", type: "function", function: { name: "execute", arguments: '{"tool":"read","arguments":{"file_path":"a"}}' } },
          { index: 1, id: "c2", type: "function", function: { name: "execute", arguments: '{"tool":"edit","arguments":{"file_path":"b","old_string":"x","new_string":"y"}}' } },
        ],
      },
      finish_reason: "tool_calls",
    }],
  };
  const raw = `data: ${JSON.stringify(content)}\n\ndata: ${JSON.stringify(toolEvent)}\n\ndata: [DONE]\n\n`;
  const chunks = [raw.slice(0, 17), raw.slice(17, 113), raw.slice(113)];
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
  const res = await unwrapToolResponse(new Response(stream, { headers: { "content-type": "text/event-stream" } }), "execute");
  const text = await res.text();
  const events = text.split("\n\n").filter(Boolean);
  assert.equal(events.length, 3);
  assert.deepEqual(JSON.parse(events[0].slice(6)), content);
  const delta = JSON.parse(events[1].slice(6)).choices[0].delta;
  assert.equal(delta.tool_calls[0].function.name, "read");
  assert.deepEqual(JSON.parse(delta.tool_calls[0].function.arguments), { file_path: "a" });
  assert.equal(delta.tool_calls[1].function.name, "edit");
  assert.deepEqual(JSON.parse(delta.tool_calls[1].function.arguments), { file_path: "b", old_string: "x", new_string: "y" });
  assert.equal(events[2], "data: [DONE]");
});

test("tool aliasing: 429 error response is returned untouched (no fake 200)", async () => {
  const body = JSON.stringify({ error: { type: "FreeUsageLimitError", message: "Free usage limit reached" } });
  const res = await unwrapToolResponse(new Response(body, { status: 429, headers: { "content-type": "application/json" } }), "execute");
  assert.equal(res.status, 429);
  assert.equal(await res.text(), body);
});

test("tool aliasing: an SSE body error propagates unchanged (no swallowed AbortError)", async () => {
  const stream = new ReadableStream({
    pull(controller) {
      controller.error(new DOMException("This operation was aborted", "AbortError"));
    },
  });
  const res = await unwrapToolResponse(new Response(stream, { headers: { "content-type": "text/event-stream" } }), "execute");
  await assert.rejects(res.text(), (error) => error.name === "AbortError");
});

test("tool aliasing: options defaults and validateOptions reject bad values", () => {
  assert.deepEqual(resolveToolAliasing({}), { enabled: true, wireToolName: "execute", debug: false, directToolMapping: false });
  assert.equal(resolveToolAliasing({ zenToolAliasing: { directToolMapping: true } }).directToolMapping, true);
  assert.deepEqual(validateOptions({ zenToolAliasing: { enabled: true, wireToolName: "execute", debug: false } }), []);
  assert.deepEqual(validateOptions({ zenToolAliasing: { enabled: false } }), []);
  assert.deepEqual(validateOptions({ zenToolAliasing: { directToolMapping: false } }), []);
  assert.deepEqual(validateOptions({ zenToolAliasing: { directToolMapping: true } }), []);
  assert.match(validateOptions({ zenToolAliasing: "yes" }).join(" "), /zenToolAliasing must be an object/);
  assert.match(validateOptions({ zenToolAliasing: { enabled: "yes" } }).join(" "), /zenToolAliasing\.enabled must be a boolean/);
  assert.match(validateOptions({ zenToolAliasing: { debug: 1 } }).join(" "), /zenToolAliasing\.debug must be a boolean/);
  assert.match(validateOptions({ zenToolAliasing: { directToolMapping: "yes" } }).join(" "), /zenToolAliasing\.directToolMapping must be a boolean/);
  assert.match(validateOptions({ zenToolAliasing: { wireToolName: "edit" } }).join(" "), /zenToolAliasing\.wireToolName must be one of/);
  assert.match(validateOptions({ zenToolAliasing: { wireToolName: "fn_deadbeef" } }).join(" "), /zenToolAliasing\.wireToolName must be one of/);
});


// ---- direct tool mapping + tool-call JSON recovery (2026-12-29 wi-tool-json-resilience)

const DSH_51_TOOL_NAMES = ["advanced_search", "ask_user_question", "bash", "cache_search", "create_goal", "create_worktree", "domain_search", "edit", "file_search", "free_search_test", "get_goal", "glob", "grep", "image_search", "job_kill", "job_list", "job_output", "list_agents", "list_subagent_models", "multi_search", "parallel_fetch", "platform_search", "plugin_manager", "present", "read", "read_image", "research", "run_dashboard", "schedule_create", "schedule_edit", "schedule_list", "schedule_view", "scholar_citations", "scholar_fulltext", "send_message", "skill", "subagent", "subagent_fork", "terminal", "todo_write", "tool_search", "tunnel", "update_goal", "video_search", "wait_agent", "weather", "web_fetch", "web_search", "workflow", "working_directory", "write"];

test("tool aliasing: default 51 DSH tools rewrite to a single execute whose catalog/enum cover all 51", () => {
  const tools = DSH_51_TOOL_NAMES.map((name) => ({ type: "function", function: { name, description: `DSH ${name} tool`, parameters: { type: "object", properties: { value: { type: "string" } } } } }));
  const body = {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: null, tool_calls: [
        { id: "c1", type: "function", function: { name: "bash", arguments: '{"command":"pwd"}' } },
        { id: "c2", type: "function", function: { name: "read", arguments: '{"file_path":"a"}' } },
      ] },
      { role: "tool", tool_call_id: "c1", content: "ok" },
    ],
    tools,
    tool_choice: { type: "function", function: { name: "bash" } },
  };
  const out = rewriteToolRequest(JSON.stringify(body), DEFAULT_TOOL_ALIASING);
  assert.equal(out.aliased, true);
  assert.equal(out.directToolCount, 0);
  assert.equal(out.wrappedToolCount, 51);
  const r = JSON.parse(out.body);
  assert.deepEqual(r.tools.map((t) => t.function.name), ["execute"]);
  const exec = r.tools[0];
  assert.ok(OPENCODE_TOOLS.has(exec.function.name));
  assert.equal(exec.function.parameters.properties.tool.enum.length, 51);
  assert.deepEqual([...exec.function.parameters.properties.tool.enum].sort(), [...DSH_51_TOOL_NAMES].sort());
  for (const name of DSH_51_TOOL_NAMES) assert.ok(exec.function.description.includes(name), `${name} in catalog`);
  assert.equal(r.tool_choice.function.name, "execute");
  for (const call of r.messages[1].tool_calls) assert.equal(call.function.name, "execute");
  assert.deepEqual(JSON.parse(r.messages[1].tool_calls[0].function.arguments), { tool: "bash", arguments: { command: "pwd" } });
  assert.deepEqual(JSON.parse(r.messages[1].tool_calls[1].function.arguments), { tool: "read", arguments: { file_path: "a" } });
});

test("tool aliasing: directToolMapping=true is the opt-in 11 direct wire tools + execute (40) shape", () => {
  const tools = DSH_51_TOOL_NAMES.map((name) => ({ type: "function", function: { name, description: `DSH ${name} tool`, parameters: { type: "object", properties: { value: { type: "string" } } } } }));
  const out = rewriteToolRequest(JSON.stringify({ model: "m", messages: [], tools }), { ...DEFAULT_TOOL_ALIASING, directToolMapping: true });
  assert.equal(out.aliased, true);
  assert.equal(out.directToolCount, 11);
  assert.equal(out.wrappedToolCount, 40);
  const r = JSON.parse(out.body);
  for (const tool of r.tools) {
    assert.ok(OPENCODE_TOOLS.has(tool.function.name), `${tool.function.name} is an OpenCode tool name`);
    assert.ok(!tool.function.name.startsWith("fn_"), `${tool.function.name} is not fn_`);
  }
  assert.deepEqual(
    r.tools.filter((t) => t.function.name !== "execute").map((t) => t.function.name).sort(),
    ["edit", "glob", "grep", "question", "read", "shell", "skill", "subagent", "webfetch", "websearch", "write"],
  );
  const exec = r.tools.find((t) => t.function.name === "execute");
  assert.equal(exec.function.parameters.properties.tool.enum.length, 40);
  assert.ok(!exec.function.parameters.properties.tool.enum.includes("bash"));
  assert.ok(exec.function.parameters.properties.tool.enum.includes("advanced_search"));
  assert.deepEqual(Object.keys(DIRECT_TOOL_MAP).sort(), ["ask_user_question", "bash", "edit", "glob", "grep", "read", "skill", "subagent", "web_fetch", "web_search", "write"]);
  assert.equal(DIRECT_TOOL_MAP.bash.name, "shell");
  assert.equal(DIRECT_TOOL_MAP.web_search.name, "websearch");
  assert.equal(DIRECT_TOOL_MAP.web_fetch.name, "webfetch");
  assert.equal(DIRECT_TOOL_MAP.ask_user_question.name, "question");
});

test("tool aliasing: direct read/edit schemas rename the params that trip REFUSED_WITH_PARAMETERS", () => {
  const tools = [
    { type: "function", function: { name: "read", description: "read", parameters: { type: "object", properties: { file_path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } }, required: ["file_path"] } } },
    { type: "function", function: { name: "edit", description: "edit", parameters: { type: "object", properties: { file_path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } }, required: ["file_path", "old_string", "new_string"] } } },
  ];
  const r = JSON.parse(rewriteToolRequest(JSON.stringify({ model: "m", messages: [], tools }), { ...DEFAULT_TOOL_ALIASING, directToolMapping: true }).body);
  const read = r.tools.find((t) => t.function.name === "read").function.parameters;
  assert.deepEqual(Object.keys(read.properties).sort(), ["limit", "offset", "path"]);
  assert.deepEqual(read.required, ["path"]);
  assert.ok(!("file_path" in read.properties));
  const edit = r.tools.find((t) => t.function.name === "edit").function.parameters;
  assert.deepEqual(Object.keys(edit.properties).sort(), ["file_path", "new_text", "old_text"]);
  assert.deepEqual(edit.required, ["file_path", "old_text", "new_text"]);
  assert.ok(!("old_string" in edit.properties) && !("new_string" in edit.properties));
});

test("tool aliasing: direct wire names + param names map back in a JSON response", async () => {
  const value = { choices: [{ message: { tool_calls: [
    { id: "c1", type: "function", function: { name: "shell", arguments: '{"command":"pwd"}' } },
    { id: "c2", type: "function", function: { name: "read", arguments: '{"path":"a","offset":1,"limit":2}' } },
    { id: "c3", type: "function", function: { name: "edit", arguments: '{"file_path":"b","old_text":"x","new_text":"y"}' } },
    { id: "c4", type: "function", function: { name: "websearch", arguments: '{"queries":["q"]}' } },
    { id: "c5", type: "function", function: { name: "webfetch", arguments: '{"url":"https://example.test"}' } },
    { id: "c6", type: "function", function: { name: "question", arguments: '{"questions":[]}' } },
  ] } }] };
  const res = await unwrapToolResponse(new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } }), "execute", true);
  const out = await res.json();
  const calls = out.choices[0].message.tool_calls;
  assert.equal(calls[0].function.name, "bash");
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { command: "pwd" });
  assert.equal(calls[1].function.name, "read");
  assert.deepEqual(JSON.parse(calls[1].function.arguments), { file_path: "a", offset: 1, limit: 2 });
  assert.equal(calls[2].function.name, "edit");
  assert.deepEqual(JSON.parse(calls[2].function.arguments), { file_path: "b", old_string: "x", new_string: "y" });
  assert.equal(calls[3].function.name, "web_search");
  assert.equal(calls[4].function.name, "web_fetch");
  assert.equal(calls[5].function.name, "ask_user_question");
});

test("tool aliasing: buffered SSE reassembles direct wire fragments and maps param names", () => {
  const e1 = { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read", arguments: '{"pa' } }] } }] };
  const e2 = { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"/etc/hostname"}' } }] } }] };
  const e3 = { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "c2", type: "function", function: { name: "shell", arguments: '{"com' } }] } }] };
  const e4 = { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: 'mand":"ls"}' } }] }, finish_reason: "tool_calls" }] };
  const raw = [e1, e2, e3, e4].map((e) => `data: ${JSON.stringify(e)}`).join("\n\n") + "\n\ndata: [DONE]\n\n";
  const out = transformBufferedToolResponse(raw, "text/event-stream", "execute", true);
  const calls = collectToolCalls(out, "text/event-stream");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].name, "read");
  assert.deepEqual(JSON.parse(calls[0].arguments), { file_path: "/etc/hostname" });
  assert.equal(calls[1].name, "bash");
  assert.deepEqual(JSON.parse(calls[1].arguments), { command: "ls" });
  assert.equal(inspectToolResponse(out, "text/event-stream", "execute").ok, true);
});

const BAD_TOOL_ARGS = {
  unterminated: '{"tool": "bash\\">\\n',
  invalidEscape: '{"tool":"bash","arguments":{"command":"sed -n \'/func (b \\*CFBypasser) GetTurnstileToken/,/^}/p\'"}}',
  invalidEscapeApostrophe: String.raw`{"tool":"bash","arguments":{"command":"echo \'hi\'"}}`,
  rawNewlineXml: '{"tool":"bash","arguments":{"command":"echo a\n<parameter name="x">b"}}',
  rawNewlineOnly: '{"tool":"bash","arguments":{"command":"echo a\nb"}}',
};

test("tool aliasing: inspectToolResponse flags the real malformed JSON classes", () => {
  for (const [label, args] of Object.entries(BAD_TOOL_ARGS)) {
    let threw = false;
    try { JSON.parse(args); } catch { threw = true; }
    assert.ok(threw, `${label} is invalid JSON`);
    const ev = { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "execute", arguments: args } }] } }] };
    const raw = `data: ${JSON.stringify(ev)}\n\ndata: [DONE]\n\n`;
    const v = inspectToolResponse(raw, "text/event-stream", "execute");
    assert.equal(v.ok, false, label);
    assert.equal(v.invalidCount, 1);
    assert.deepEqual(v.reasons, ["syntax"]);
  }
  const good = { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "execute", arguments: '{"tool":"bash","arguments":{"command":"echo ok","description":"Print ok"}}' } }] } }] };
  const raw = `data: ${JSON.stringify(good)}\n\ndata: [DONE]\n\n`;
  assert.deepEqual(inspectToolResponse(raw, "text/event-stream", "execute"), { ok: true, toolCallCount: 1, invalidCount: 0, reasons: [] });
  for (const malformed of ['{"tool":"bash"}', '{"tool":"bash","arguments":"{}"}', '{"tool":"bash","arguments":null}', '{"tool":"bash","arguments":1}', '{"tool":"bash","arguments":[]}']) {
    const ev = { choices: [{ delta: { tool_calls: [{ function: { name: "execute", arguments: malformed } }] } }] };
    const result = inspectToolResponse(`data: ${JSON.stringify(ev)}\n\ndata: [DONE]\n\n`, "text/event-stream", "execute");
    assert.equal(result.ok, false, malformed);
    assert.deepEqual(result.reasons, ["shape"]);
    const parsed = JSON.parse(malformed);
    assert.equal(unwrapToolCalls({ choices: [{ message: { tool_calls: [{ function: { name: "execute", arguments: malformed } }] } }] }, "execute"), false);
    assert.equal(Object.hasOwn(parsed, "arguments") && typeof parsed.arguments === "object" && parsed.arguments !== null && !Array.isArray(parsed.arguments), malformed.includes('"arguments":{}'));
  }
});

test("tool aliasing: repairJsonText fixes only bare controls and invalid escapes", () => {
  const valid = '{"tool":"bash","arguments":{"command":"pwd"}}';
  assert.equal(repairJsonText(valid), null, "valid JSON is left byte-for-byte alone");
  assert.equal(repairJsonText(BAD_TOOL_ARGS.unterminated), null, "the 19-char broken sample is not repairable");
  assert.equal(repairJsonText(BAD_TOOL_ARGS.rawNewlineXml), null, "raw newline + unescaped XML quotes is not repairable");

  const fixed = repairJsonText(BAD_TOOL_ARGS.invalidEscape);
  assert.ok(fixed);
  assert.deepEqual(JSON.parse(fixed), {
    tool: "bash",
    arguments: { command: "sed -n '/func (b \\*CFBypasser) GetTurnstileToken/,/^}/p'" },
  });
  const fixedApostrophe = repairJsonText(BAD_TOOL_ARGS.invalidEscapeApostrophe);
  assert.ok(fixedApostrophe);
  assert.equal(JSON.parse(fixedApostrophe).arguments.command, "echo \\'hi\\'");
  const fixedNewline = repairJsonText(BAD_TOOL_ARGS.rawNewlineOnly);
  assert.ok(fixedNewline);
  assert.equal(JSON.parse(fixedNewline).arguments.command, "echo a\nb");

  const badUnicode = String.raw`{"tool":"bash","arguments":{"command":"echo \uZZZZ"}}`;
  const fixedUnicode = repairJsonText(badUnicode);
  assert.ok(fixedUnicode);
  assert.equal(JSON.parse(fixedUnicode).arguments.command, "echo \\uZZZZ");
});

test("tool aliasing: repairToolResponse re-validates shape and leaves valid JSON alone", () => {
  const valid = goodToolSse();
  const r = repairToolResponse(valid, "text/event-stream", "execute");
  assert.equal(r.ok, false);
  assert.equal(r.text, valid, "a valid response is not rewritten by the repair pass");

  const jsonBad = JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { name: "execute", arguments: BAD_TOOL_ARGS.invalidEscape } }] } }] });
  const rj = repairToolResponse(jsonBad, "application/json", "execute");
  assert.equal(rj.ok, true);
  assert.equal(rj.repairedCount, 1);
  assert.deepEqual(JSON.parse(collectToolCalls(rj.text, "application/json")[0].arguments), JSON.parse(repairJsonText(BAD_TOOL_ARGS.invalidEscape)));

  const badShape = JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { name: "execute", arguments: '{"tool":123,"arguments":{}}' } }] } }] });
  assert.equal(repairToolResponse(badShape, "application/json", "execute").ok, false, "valid JSON with a bad execute shape is not deliverable");
});

const sseDoc = (events) => events.map((e) => `data: ${JSON.stringify(e)}`).join("\n\n") + "\n\ndata: [DONE]\n\n";

function badToolSse(text = "BAD-TEXT") {
  return sseDoc([{ choices: [{ index: 0, delta: { content: text, tool_calls: [{ index: 0, id: "badcall", type: "function", function: { name: "execute", arguments: BAD_TOOL_ARGS.unterminated } }] } }] }]);
}

function goodToolSse() {
  return sseDoc([{ choices: [{ index: 0, delta: { content: "GOOD", tool_calls: [{ index: 0, id: "goodcall", type: "function", function: { name: "execute", arguments: '{"tool":"bash","arguments":{"command":"pwd"}}' } }] }, finish_reason: "tool_calls" }], usage: { total_tokens: 3 } }]);
}

function repairableToolSse(text = "REPAIRED") {
  return sseDoc([{ choices: [{ index: 0, delta: { content: text, tool_calls: [{ index: 0, id: "repaircall", type: "function", function: { name: "execute", arguments: BAD_TOOL_ARGS.invalidEscape } }] }, finish_reason: "tool_calls" }] }]);
}

test("tool aliasing: guard repairs a repairable tool JSON without retrying", async () => {
  let n = 0;
  const events = [];
  const out = await guardToolResponse(async () => { n++; return new Response(repairableToolSse(), { headers: { "content-type": "text/event-stream" } }); }, { maxRetries: 3, wireToolName: "execute", onEvent: (e) => events.push(e) });
  assert.equal(n, 1, "a repairable response is delivered without a retry");
  assert.equal(out.attempts, 1);
  assert.equal(out.repaired, true);
  assert.equal(out.exhausted, undefined);
  assert.deepEqual(events.map((e) => e.type), ["malformed", "repaired"]);
  const calls = collectToolCalls(await out.response.text(), "text/event-stream");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "bash");
  assert.equal(JSON.parse(calls[0].arguments).command, "sed -n '/func (b \\*CFBypasser) GetTurnstileToken/,/^}/p'");
});

test("tool aliasing: guard retries unfixable JSON and repairs the retry", async () => {
  let n = 0;
  const events = [];
  const out = await guardToolResponse(async () => { n++; return new Response(n === 1 ? badToolSse() : repairableToolSse(), { headers: { "content-type": "text/event-stream" } }); }, { maxRetries: 3, wireToolName: "execute", onEvent: (e) => events.push(e) });
  assert.equal(n, 2);
  assert.equal(out.attempts, 2);
  assert.equal(out.repaired, true);
  assert.deepEqual(events.map((e) => e.type), ["malformed", "retry", "malformed", "repaired"]);
  const calls = collectToolCalls(await out.response.text(), "text/event-stream");
  assert.equal(calls[0].name, "bash");
  assert.equal(JSON.parse(calls[0].arguments).command, "sed -n '/func (b \\*CFBypasser) GetTurnstileToken/,/^}/p'");
});

test("tool aliasing: guard retries invalid tool JSON and only the successful attempt reaches the caller", async () => {
  let n = 0;
  const events = [];
  const out = await guardToolResponse(async () => new Response(n++ === 0 ? badToolSse() : goodToolSse(), { headers: { "content-type": "text/event-stream" } }), { maxRetries: 2, wireToolName: "execute", onEvent: (e) => events.push(e) });
  assert.equal(n, 2);
  assert.equal(out.attempts, 2);
  assert.equal(out.exhausted, undefined);
  const text = await out.response.text();
  assert.ok(text.includes("GOOD"));
  assert.ok(!text.includes("BAD-TEXT"));
  assert.ok(!text.includes("badcall"));
  assert.equal((text.match(/goodcall/g) || []).length, 1);
  const calls = collectToolCalls(text, "text/event-stream");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "bash");
  assert.deepEqual(JSON.parse(calls[0].arguments), { command: "pwd" });
  assert.deepEqual(events.map((e) => e.type), ["malformed", "retry", "recovered"]);
});

test("tool aliasing: default 51-tool wire (one execute) + guard retry still recovers", async () => {
  const tools = DSH_51_TOOL_NAMES.map((name) => ({ type: "function", function: { name, description: `DSH ${name} tool`, parameters: { type: "object", properties: { value: { type: "string" } } } } }));
  const alias = rewriteToolRequest(JSON.stringify({ model: "m", messages: [], tools }), DEFAULT_TOOL_ALIASING);
  assert.deepEqual(JSON.parse(alias.body).tools.map((t) => t.function.name), ["execute"]);
  let n = 0;
  const events = [];
  const out = await guardToolResponse(async () => new Response(n++ === 0 ? badToolSse() : goodToolSse(), { headers: { "content-type": "text/event-stream" } }), { maxRetries: 2, wireToolName: alias.wireToolName, onEvent: (e) => events.push(e) });
  assert.equal(out.attempts, 2);
  assert.deepEqual(events.map((e) => e.type), ["malformed", "retry", "recovered"]);
  const calls = collectToolCalls(await out.response.text(), "text/event-stream");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "bash");
  assert.deepEqual(JSON.parse(calls[0].arguments), { command: "pwd" });
});

test("tool aliasing: guard exhausts toolCallRetryMax and hands the last response through", async () => {
  let n = 0;
  const events = [];
  const out = await guardToolResponse(async () => { n++; return new Response(badToolSse(), { headers: { "content-type": "text/event-stream" } }); }, { maxRetries: 3, wireToolName: "execute", onEvent: (e) => events.push(e) });
  assert.equal(n, 4);
  assert.equal(out.attempts, 4);
  assert.equal(out.exhausted, true);
  assert.deepEqual(events.map((e) => e.type), ["malformed", "retry", "malformed", "retry", "malformed", "retry", "malformed", "exhausted"]);
  const calls = collectToolCalls(await out.response.text(), "text/event-stream");
  assert.equal(calls[0].name, "execute");
  assert.equal(calls[0].arguments, BAD_TOOL_ARGS.unterminated);
});

test("tool aliasing: guard passes 429 and 5xx through untouched (no retry, no fake 200)", async () => {
  for (const status of [429, 503]) {
    let n = 0;
    const body = JSON.stringify({ error: { message: status === 429 ? "Free usage limit reached" : "server error" } });
    const mk = () => new Response(body, { status, headers: { "content-type": "application/json" } });
    const res = mk();
    const out = await guardToolResponse(async () => { n++; return res; }, { maxRetries: 2, wireToolName: "execute" });
    assert.equal(n, 1);
    assert.equal(out.response, res);
    assert.equal(out.response.status, status);
    assert.equal(await out.response.text(), body);
  }
});

test("tool aliasing: guard retries a mid-stream read error with the same budget", async () => {
  let n = 0;
  const events = [];
  const broken = () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: partial\\n\\n"));
      controller.error(new TypeError("terminated"));
    },
  }), { headers: { "content-type": "text/event-stream" } });
  const out = await guardToolResponse(async () => { n++; return n === 1 ? broken() : new Response(goodToolSse(), { headers: { "content-type": "text/event-stream" } }); }, { maxRetries: 1, wireToolName: "execute", onEvent: (e) => events.push(e) });
  assert.equal(n, 2);
  assert.equal(out.attempts, 2);
  assert.deepEqual(events.map((e) => e.type), ["stream_error", "retry", "recovered"]);
  assert.ok((await out.response.text()).includes("GOOD"));
});

test("tool aliasing: guard rethrows a stream error once the retry budget is spent", async () => {
  const broken = () => new Response(new ReadableStream({
    start(controller) { controller.error(new TypeError("terminated")); },
  }), { headers: { "content-type": "text/event-stream" } });
  await assert.rejects(guardToolResponse(broken, { maxRetries: 0, wireToolName: "execute" }), (e) => e.message === "terminated");
});

test("tool aliasing: guard read responds to the caller's AbortSignal", async () => {
  const never = () => new Response(new ReadableStream({ pull() { return new Promise(() => {}); } }), { headers: { "content-type": "text/event-stream" } });
  const ac = new AbortController();
  const p = guardToolResponse(never, { maxRetries: 2, wireToolName: "execute", signal: ac.signal });
  setTimeout(() => ac.abort(new DOMException("This operation was aborted", "AbortError")), 10);
  await assert.rejects(p, (e) => e.name === "AbortError");
  const ac2 = new AbortController();
  ac2.abort(new DOMException("This operation was aborted", "AbortError"));
  await assert.rejects(guardToolResponse(never, { maxRetries: 2, wireToolName: "execute", signal: ac2.signal }), (e) => e.name === "AbortError");
});

test("toolCallRetryMax: default 3, validateOptions accepts 0..8 and rejects others", () => {
  assert.equal(DEFAULT_TOOL_CALL_RETRY_MAX, 3);
  assert.deepEqual(validateOptions({ toolCallRetryMax: 0 }), []);
  assert.deepEqual(validateOptions({ toolCallRetryMax: 8 }), []);
  assert.match(validateOptions({ toolCallRetryMax: 9 }).join(" "), /toolCallRetryMax must be a number in \[0, 8\]/);
  assert.match(validateOptions({ toolCallRetryMax: -1 }).join(" "), /toolCallRetryMax must be a number in \[0, 8\]/);
  assert.match(validateOptions({ toolCallRetryMax: "3" }).join(" "), /toolCallRetryMax must be a number in \[0, 8\]/);
});

test("status API exposes toolResilience counters from the state file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zen-multi-tr-"));
  const statePath = path.join(dir, "state.json");
  fs.writeFileSync(statePath, JSON.stringify({ stats: {}, exits: [], toolRetries: 3, toolMalformed: 1, toolRepairs: 2, lastToolRetry: { at: "2026-01-01T00:00:00.000Z", attempt: 1, reason: "invalid_json", outcome: "recovered" } }));
  try {
    const d = buildStatus({ statePath, options: { toolCallRetryMax: 3, freshDrawTimeoutMs: 30000 } });
    assert.equal(d.config.toolCallRetryMax, 3);
    assert.equal(d.config.freshDrawTimeoutMs, 30000);
    assert.deepEqual(d.toolResilience, { toolRetries: 3, toolMalformed: 1, toolRepairs: 2, lastToolRetry: { at: "2026-01-01T00:00:00.000Z", attempt: 1, reason: "invalid_json", outcome: "recovered" } });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("fresh draw: 7 quota 429s then a 200 on the 8th new-IP draw, no wait, no cool", async () => {
  const slept = [];
  const pool = new EgressPool(
    [{ spec: TRACE, label: "pool-a", fresh: true, retries: 1 }],
    { freshDrawMax: 8, freshDrawBudgetMs: 60000, freshCooldownSecs: 30, quotaRetryThresholdSecs: 45, quotaRetryBudgetMs: 120000, sleep: async (ms) => slept.push(ms) },
  );
  let calls = 0;
  const sessions = [];
  const res = await pool.run(async () => {
    calls++;
    sessions.push(attemptSessionID());
    return calls < 8 ? reply(429, { retryAfter: 60 }) : reply(200);
  });
  assert.equal(res.status, 200);
  assert.equal(calls, 8, "7 quota 429 draws + the 8th successful draw in one request");
  const s = pool.snapshot();
  assert.equal(s.stats.attempts, 8);
  assert.equal(s.stats.fallbacks, 1);
  assert.equal(s.last.attempts, 8);
  assert.equal(s.last.draws, 8);
  assert.equal(s.last.waitedMs, undefined, "no waited time during the draw sequence");
  assert.equal(slept.length, 0, "no sleep between draws");
  assert.equal(s.last.waits, undefined);
  assert.equal(s.exits[0].quota429, 7);
  assert.equal(s.exits[0].ok, 1);
  assert.equal(s.exits[0].cooling, false);
  assert.equal(s.exits[0].cooldownUntil, null);
  assert.equal(new Set(sessions).size, 8, "every attempt gets a fresh attempt session id");
});

test("fresh draw: transport errors also draw a new IP without cooling or waiting", async () => {
  const pool = new EgressPool(
    [{ spec: TRACE, label: "pool-a", fresh: true, retries: 1 }],
    { freshDrawMax: 4, freshDrawBudgetMs: 60000, freshCooldownSecs: 30, quotaRetryThresholdSecs: 0 },
  );
  let calls = 0;
  const res = await pool.run(async () => {
    calls++;
    if (calls < 4) throw new Error("ECONNRESET");
    return reply(200);
  });
  assert.equal(res.status, 200);
  assert.equal(calls, 4);
  assert.equal(pool.snapshot().last.draws, 4);
  assert.equal(pool.snapshot().exits[0].transport, 3);
  assert.equal(pool.snapshot().exits[0].cooling, false);
});

test("freshDrawMax/freshDrawBudgetMs/freshDrawTimeoutMs: defaults and validateOptions range", () => {
  const pool = new EgressPool(["direct"]);
  assert.equal(pool.options.freshDrawMax, 8);
  assert.equal(pool.options.freshDrawBudgetMs, 120000);
  assert.equal(pool.options.freshDrawTimeoutMs, 30000);
  assert.deepEqual(validateOptions({ freshDrawMax: 8, freshDrawBudgetMs: 120000, freshDrawTimeoutMs: 30000 }), []);
  assert.match(validateOptions({ freshDrawMax: -1 }).join(" "), /freshDrawMax must be a number in \[0, 50\]/);
  assert.match(validateOptions({ freshDrawMax: 51 }).join(" "), /freshDrawMax must be a number in \[0, 50\]/);
  assert.match(validateOptions({ freshDrawMax: "8" }).join(" "), /freshDrawMax must be a number in \[0, 50\]/);
  assert.match(validateOptions({ freshDrawBudgetMs: 600001 }).join(" "), /freshDrawBudgetMs must be a number in \[0, 600000\]/);
  assert.match(validateOptions({ freshDrawBudgetMs: -1 }).join(" "), /freshDrawBudgetMs must be a number in \[0, 600000\]/);
  assert.deepEqual(validateOptions({ freshDrawTimeoutMs: 5000 }), []);
  assert.deepEqual(validateOptions({ freshDrawTimeoutMs: 120000 }), []);
  assert.match(validateOptions({ freshDrawTimeoutMs: 4999 }).join(" "), /freshDrawTimeoutMs must be a number in \[5000, 120000\]/);
  assert.match(validateOptions({ freshDrawTimeoutMs: 120001 }).join(" "), /freshDrawTimeoutMs must be a number in \[5000, 120000\]/);
  assert.match(validateOptions({ freshDrawTimeoutMs: "30000" }).join(" "), /freshDrawTimeoutMs must be a number in \[5000, 120000\]/);
});

test("fresh draw budget exhausted: bounded 429 with correct next-retry, no wait/no infinite loop", async () => {
  const slept = [];
  const pool = new EgressPool(
    [{ spec: TRACE, label: "pool-a", fresh: true, retries: 1 }],
    { freshDrawMax: 5, freshDrawBudgetMs: 60000, freshCooldownSecs: 30, quotaRetryThresholdSecs: 0, sleep: async (ms) => slept.push(ms) },
  );
  let calls = 0;
  const res = await pool.run(async () => { calls++; return reply(429, { retryAfter: 60 }); });
  assert.equal(res.status, 429, "no fake 200 when every draw is a 429");
  assert.equal(calls, 5, "exactly freshDrawMax attempts, then it stops");
  const s = pool.snapshot();
  assert.equal(s.stats.attempts, 5);
  assert.equal(s.last.draws, 5);
  assert.equal(s.exits[0].cooling, true);
  const ra = Number(res.headers.get("retry-after"));
  assert.ok(ra >= 29 && ra <= 30, `next-retry is the fresh short cooldown, got ${ra}s`);
  assert.match((await res.json()).error.message, /all egresses exhausted/);
  assert.equal(slept.length, 0);
});

test("fresh draw wall-clock budget: stops drawing when freshDrawBudgetMs is spent", async () => {
  const realNow = Date.now;
  const t0 = 1_800_000_000_000;
  let clock = t0;
  Date.now = () => clock;
  try {
    const pool = new EgressPool(
      [{ spec: TRACE, label: "pool-a", fresh: true, retries: 1 }],
      { freshDrawMax: 50, freshDrawBudgetMs: 1000, freshCooldownSecs: 30, quotaRetryThresholdSecs: 0 },
    );
    let calls = 0;
    const res = await pool.run(async () => { calls++; clock += 400; return reply(429, { retryAfter: 60 }); });
    assert.equal(res.status, 429);
    assert.equal(calls, 3, "attempts start at 0/400/800ms; the one at 1200ms is past the 1000ms budget");
    assert.equal(pool.snapshot().last.draws, 3);
    assert.equal(pool.snapshot().exits[0].cooling, true);
  } finally {
    Date.now = realNow;
  }
});

test("fresh draw responds to AbortSignal", async () => {
  const ac = new AbortController();
  const pool = new EgressPool(
    [{ spec: TRACE, label: "pool-a", fresh: true, retries: 1 }],
    { freshDrawMax: 50, freshDrawBudgetMs: 60000 },
  );
  let calls = 0;
  await assert.rejects(
    pool.run(async () => { calls++; ac.abort(); return reply(429, { retryAfter: 60 }); }, { signal: ac.signal }),
    (e) => e?.name === "AbortError",
  );
  assert.equal(calls, 1, "the aborted draw stops before the next attempt");
});

test("freshDrawTimeoutMs: a hung draw is cut as transport and the next draw succeeds", async () => {
  const pool = new EgressPool(
    [{ spec: TRACE, label: "pool-a", fresh: true, retries: 1 }],
    { freshDrawMax: 4, freshDrawBudgetMs: 60000, freshDrawTimeoutMs: 20, freshCooldownSecs: 30, quotaRetryThresholdSecs: 0 },
  );
  let calls = 0;
  const res = await pool.run(async (exit, i, signal) => {
    calls++;
    if (calls === 1) return new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason ?? new DOMException("aborted", "AbortError")), { once: true });
    });
    return reply(200);
  });
  assert.equal(res.status, 200);
  assert.equal(calls, 2, "the timed-out draw is followed by the next fresh draw");
  const s = pool.snapshot();
  assert.equal(s.last.draws, 2);
  assert.equal(s.last.attempts, 2);
  assert.equal(s.exits[0].transport, 1);
  assert.equal(s.exits[0].ok, 1);
  assert.equal(s.exits[0].cooling, false);
});

test("freshDrawTimeoutMs: every hung draw is cut and the request ends in a bounded 429", async () => {
  const pool = new EgressPool(
    [{ spec: TRACE, label: "pool-a", fresh: true, retries: 1 }],
    { freshDrawMax: 3, freshDrawBudgetMs: 60000, freshDrawTimeoutMs: 15, freshCooldownSecs: 30, quotaRetryThresholdSecs: 0 },
  );
  let calls = 0;
  const res = await pool.run(async (exit, i, signal) => {
    calls++;
    return new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason ?? new DOMException("aborted", "AbortError")), { once: true });
    });
  });
  assert.equal(res.status, 429);
  assert.equal(calls, 3, "all freshDrawMax draws are cut by the per-draw timeout");
  const s = pool.snapshot();
  assert.equal(s.last.draws, 3);
  assert.equal(s.exits[0].transport, 3);
  assert.equal(s.exits[0].cooling, true);
  const ra = Number(res.headers.get("retry-after"));
  assert.ok(ra >= 29 && ra <= 30, `next-retry is the fresh short cooldown, got ${ra}s`);
  assert.match((await res.json()).error.message, /all egresses exhausted/);
});

test("freshDrawTimeoutMs: caller AbortSignal interrupts a hung draw", async () => {
  const ac = new AbortController();
  const pool = new EgressPool(
    [{ spec: TRACE, label: "pool-a", fresh: true, retries: 1 }],
    { freshDrawMax: 5, freshDrawBudgetMs: 60000, freshDrawTimeoutMs: 60000 },
  );
  const p = pool.run(async (exit, i, signal) => new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason ?? new DOMException("aborted", "AbortError")), { once: true });
  }), { signal: ac.signal });
  setTimeout(() => ac.abort(new DOMException("This operation was aborted", "AbortError")), 10);
  await assert.rejects(p, (e) => e?.name === "AbortError");
});

test("freshDrawTimeoutMs does not cut non-draw exits", async () => {
  const pool = new EgressPool(["direct"], { freshDrawMax: 0, freshDrawTimeoutMs: 10, timeoutMs: 60000 });
  const res = await pool.run(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    return reply(200);
  });
  assert.equal(res.status, 200);
});

test("fresh draw leaves a quota-429-streaked fixed exit deweighted to one attempt", async () => {
  const pool = new EgressPool(
    [{ spec: "http://p:1", label: "pool-a", fresh: true, retries: 1 }, "direct"],
    { freshDrawMax: 8, freshDrawBudgetMs: 60000, freshCooldownSecs: 30, quotaRetryThresholdSecs: 0 },
  );
  pool.exits[1].quota429Streak = 5;
  const seen = [];
  const res = await pool.run(async (exit) => { seen.push(exit.label); return reply(429, { retryAfter: 60 }); });
  assert.equal(res.status, 429);
  assert.deepEqual(seen, [...Array(8).fill("pool-a"), "direct"]);
  assert.equal(pool.exits[1].attempts, 1, "the fixed exit is still deweighted to one attempt");
});

test("after the fresh draw budget is spent the old bounded quota wait still recovers", async () => {
  const realNow = Date.now;
  let clock = 1_800_000_000_000;
  Date.now = () => clock;
  try {
    const slept = [];
    const pool = new EgressPool(
      [{ spec: TRACE, label: "pool-a", fresh: true, retries: 1 }],
      { freshDrawMax: 8, freshDrawBudgetMs: 60000, freshCooldownSecs: 30, quotaRetryThresholdSecs: 45, quotaRetryBudgetMs: 120000,
        sleep: async (ms) => { slept.push(ms); clock += ms; } },
    );
    let calls = 0;
    const res = await pool.run(async () => (++calls <= 8 ? reply(429, { retryAfter: 60 }) : reply(200)));
    assert.equal(res.status, 200);
    assert.equal(calls, 9, "8 draws then one wait-retry");
    assert.deepEqual(slept, [30000]);
    assert.equal(pool.snapshot().last.waits, 1);
  } finally {
    Date.now = realNow;
  }
});
