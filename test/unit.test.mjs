import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EgressPool, normalizeExits, redactSpec, redactText, validateOptions, writeStateFile } from "../lib/egress.mjs";
import { fetchWithHeaderTimeout, resolveEnvExits, envExitProxy, selfCheckBody, attemptSessionID, attemptSessionHeaders } from "../index.mjs";
import { startUiServer } from "../ui.mjs";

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
  const pool = new EgressPool(["direct", { spec: TRACE, fresh: true, retries: 2 }], { maxAttempts: 6 });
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
  const pool = new EgressPool([{ spec: "http://127.0.0.1:1", fresh: true }, TRACE], { retriesPerExit: 0 });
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
    { freshCooldownSecs: 30 },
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
  const pool = new EgressPool([{ spec: TRACE, fresh: true, retries: 1 }], { freshCooldownSecs: 30 });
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
  });
  assert.ok(bad.length >= 5, `expected several problems: ${bad.join(" | ")}`);
  assert.ok(!bad.join(" ").includes("socks5://x:1"), "must not echo the raw spec");
  assert.match(bad.join(" "), /egress\[0\].*http\(s\) URL/);
  assert.match(bad.join(" "), /duplicate label/);
  assert.match(bad.join(" "), /strategy must be/);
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
