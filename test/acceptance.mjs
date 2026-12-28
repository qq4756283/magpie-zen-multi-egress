// Live acceptance for zen-multi-egress. Run with Magpie's Bun:
//   bun test/acceptance.mjs
//
// It talks to opencode.ai through the configured egress blocks (small
// requests only), then checks the Magpie gateway when the plugin is installed.
// Writes acceptance-report.{json,md} (in the plugin dir) and exits non-zero on a
// failed required check.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ZenMultiPlugin } from "../index.mjs";
import { redactSpec } from "../lib/egress.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.ZEN_MULTI_REPORT_DIR || path.resolve(HERE, "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(HERE, "..", "egress.config.json"), "utf8"));
const MODEL = "deepseek-v4.1-flash-free";
const GATEWAY = process.env.MAGPIE_GATEWAY_URL || "http://127.0.0.1:3425";
const args = new Set(process.argv.slice(2));
const skipGateway = args.has("--skip-gateway");
const HOME = process.env.HOME || os.homedir();
const STATE_PATH = path.join(HOME, ".config/magpie/zen-multi-egress-state.json");
const NOTICES_PATH = path.join(HOME, ".config/magpie/limit-notices.json");

const results = [];
const evidence = {};
const check = (id, ok, detail, required = true) => {
  results.push({ id, ok: !!ok, required, detail });
  console.log(`${ok ? "PASS" : required ? "FAIL" : "WARN"} ${id}: ${detail}`);
};

const blockOf = (ip) => {
  if (!ip.includes(":")) return `${ip}/32`;
  const [head, tail] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail === undefined ? [] : tail.split(":");
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return `${groups.slice(0, 4).map((g) => g.padStart(4, "0")).join(":")}::/64`;
};

async function makePlugin(options = {}) {
  const logs = [];
  const srv = await ZenMultiPlugin(
    { client: { app: { log: ({ body }) => logs.push(body) } } },
    { stateFile: false, ...options },
  );
  const loader = await srv.auth.loader(async () => ({ type: "api", key: "public" }));
  if (!loader?.fetch) throw new Error("plugin returned no auth.loader.fetch");
  const ask = async (prompt, signal) => {
    const body = { model: MODEL, messages: [{ role: "user", content: prompt }], max_tokens: 16, stream: false };
    const t0 = Date.now();
    const res = await loader.fetch("https://opencode.ai/inference/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(180000),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return {
      status: res.status,
      ms: Date.now() - t0,
      choices: json?.choices?.length ?? 0,
      content: json?.choices?.[0]?.message?.content ?? null,
      err: json?.error?.message ?? (res.status >= 400 ? text.slice(0, 160) : ""),
      retryAfter: res.headers.get("retry-after"),
    };
  };
  const stream = async (prompt, signal) => {
    const body = { model: MODEL, messages: [{ role: "user", content: prompt }], max_tokens: 16, stream: true };
    const t0 = Date.now();
    const res = await loader.fetch("https://opencode.ai/inference/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(180000),
    });
    const text = await res.text();
    return {
      status: res.status,
      ms: Date.now() - t0,
      chunks: (text.match(/^data: /gm) ?? []).length,
      done: text.includes("[DONE]"),
      bytes: text.length,
    };
  };
  return { srv, ask, stream, logs };
}

const shortErr = (s) => String(s ?? "").replace(/\s+/g, " ").slice(0, 140);

// ---- 1. Which egress blocks do the exits actually give us? -----------------
const probePlugin = await makePlugin(CONFIG);
// EPG comes from `env` and is resolved to concrete backend IPs by the plugin;
// UR exits keep their raw tokens from the config (redacted specs cannot dial).
const CFGS = [
  ...probePlugin.srv._zenMulti.exits().filter((e) => e.label.startsWith("EPG-")),
  ...CONFIG.egress.map((e) => (typeof e === "string" ? { spec: e, label: e } : e)),
];
const cfgByLabel = (label) => CFGS.find((e) => e.label === label);
const EPG_A_CFG = cfgByLabel("EPG-SG-A");
const EPG_B_CFG = cfgByLabel("EPG-SG-B");
const UR_CFGS = CFGS.filter((e) => String(e.label).startsWith("UR-"));
const probes = await probePlugin.srv._zenMulti.probeIps(12);
evidence.probes = probes;
const allIps = [...new Set(probes.flatMap((p) => p.ips))];
const blocks = [...new Set(allIps.map(blockOf))];
const byLabel = Object.fromEntries(probes.map((p) => [p.label, p]));
const epgA = probes.find((p) => p.label === "EPG-SG-A");
const epgB = probes.find((p) => p.label === "EPG-SG-B");
check("AC-1 egress probe", blocks.length >= 3, `${allIps.length} distinct IPs in ${blocks.length} blocks: ${allIps.join(", ")}`);
check("AC-2 fresh exit rotates", (epgA?.ips.length ?? 0) >= 2, `EPG-SG-A probes: ${epgA?.ips.join(", ") || "none"} (errors: ${epgA?.errors.join("; ") || "none"})`);
check("AC-3 second EPG backend usable", (epgB?.ips.length ?? 0) >= 1, `EPG-SG-B probes: ${epgB?.ips.join(", ") || "none"}`);
const urProbes = probes.filter((p) => p.label.startsWith("UR-"));
const urLive = urProbes.filter((p) => p.ips.length > 0);
check("AC-16 URnetwork exits discovered and alive", urProbes.length >= 10 && urLive.length >= Math.ceil(urProbes.length * 0.7),
  `${urLive.length}/${urProbes.length} UR probes returned an IP: ${urLive.slice(0, 5).map((p) => p.label).join(", ")}${urLive.length > 5 ? ", ..." : ""}`);
console.log("probes:", JSON.stringify(probes));

// ---- 2. Same request, different blocks: 429 vs 200 -------------------------
const directOnly = await makePlugin({ egress: ["direct"], stateFile: false, maxAttempts: 1, timeoutMs: 60000 });
const directRes = await directOnly.ask("Reply with exactly: OK");
evidence.directOnly = { ...directRes, stats: directOnly.srv._zenMulti.stats().stats };

const RETRYABLE_DIRECT = new Set([403, 408, 429, 500, 502, 503, 504]);
const directRetryable = directRes.status >= 500 || RETRYABLE_DIRECT.has(directRes.status);

// Quota rotates through the day: on 2026-12-25 07:00Z EPG blocks were
// quota-429 while URnetwork blocks answered 200. Find ONE egress that serves
// a real request today (single-exit plugins, chain order) for AC-4/AC-5.
let oneExit = null;
for (const c of [EPG_A_CFG, EPG_B_CFG, ...UR_CFGS, cfgByLabel("pool-a"), cfgByLabel("direct")].filter(Boolean)) {
  const p = await makePlugin({ egress: [c], stateFile: false, maxAttempts: 1, timeoutMs: 60000 });
  const r = await p.ask("Reply with exactly: OK");
  if (r.status === 200 && r.choices >= 1) {
    oneExit = { label: c.label, ...r };
    break;
  }
  if (!oneExit) oneExit = { label: c.label, ...r };
}
evidence.oneExit = oneExit;
check("AC-4 one egress block returns 200", oneExit?.status === 200 && oneExit?.choices >= 1,
  `${oneExit?.label}: status=${oneExit?.status} choices=${oneExit?.choices} ms=${oneExit?.ms} ${oneExit?.err ? `err=${shortErr(oneExit.err)}` : ""}`);
if (directRes.status === 429) {
  check("AC-5 quota is per block (direct 429 while a block 200)", oneExit?.status === 200,
    `direct-only status=${directRes.status} (${shortErr(directRes.err)}) retry-after=${directRes.retryAfter}; ${oneExit?.label}=${oneExit?.status}`);
} else {
  check("AC-5 quota is per block (direct 429 while a block 200)", true,
    `not observed: direct returned ${directRes.status}; probe + unit tests cover failover`, false);
}

// ---- 2b. URnetwork: a real request through one UR exit ---------------
let urServe = null;
for (const c of UR_CFGS.slice(0, 5)) {
  const p = await makePlugin({ egress: [c], stateFile: false, maxAttempts: 1, timeoutMs: 60000 });
  const r = await p.ask("Reply with exactly: OK");
  urServe = { label: c.label, ...r };
  if (r.status === 200 && r.choices >= 1) break;
}
evidence.urServe = urServe;
check("AC-17 URnetwork egress serves a real request", urServe?.status === 200 && urServe?.choices >= 1,
  `${urServe?.label}: status=${urServe?.status} choices=${urServe?.choices} ms=${urServe?.ms} ${urServe?.err ? `err=${shortErr(urServe.err)}` : ""}`);

// ---- 2c. Bounded rest: a pool-exhausted 429 never carries the upstream window --
const deadOnly = await makePlugin({ egress: [{ spec: "http://127.0.0.1:1", label: "dead-only", fresh: true, retries: 0 }], stateFile: false, maxAttempts: 1, timeoutMs: 5000 });
const deadOnlyRes = await deadOnly.ask("Reply with exactly: OK");
const deadOnlyRa = Number(deadOnlyRes.retryAfter);
check("AC-18 exhausted pool 429 has bounded retry-after", deadOnlyRes.status === 429 && deadOnlyRa > 0 && deadOnlyRa <= 60 && /all egresses exhausted/i.test(deadOnlyRes.err || ""),
  `status=${deadOnlyRes.status} retry-after=${deadOnlyRes.retryAfter} err=${shortErr(deadOnlyRes.err)}`);
const coolingRes = await deadOnly.ask("Reply with exactly: OK");
const coolingRa = Number(coolingRes.retryAfter);
check("AC-19 all-cooling pool 429 has bounded retry-after", coolingRes.status === 429 && coolingRa > 0 && coolingRa <= 60 && /cooling down/i.test(coolingRes.err || ""),
  `status=${coolingRes.status} retry-after=${coolingRes.retryAfter} err=${shortErr(coolingRes.err)}`);

// ---- 3. Failover: exhausted/dead first exit must not surface to the caller --
// Production order is EPG-first / direct-last (the UI shows EPG-SG-A), so the
// 429-failover case explicitly puts direct first in a test-only egress list.
const directExit = CONFIG.egress.find((e) => (typeof e === "string" ? e : e.spec) === "direct")
  ?? { spec: "direct", label: "direct", fresh: false };
const epgExit = CONFIG.egress.find((e) => (typeof e === "string" ? e : e.label) === "EPG-SG-A")
  ?? CONFIG.egress[0];
const healthyCfg = oneExit ? cfgByLabel(oneExit.label) : null;
const failover = await makePlugin({ ...CONFIG, egress: [directExit, healthyCfg ?? epgExit], stateFile: false, maxAttempts: 6, timeoutMs: 60000 });
const failRes = await failover.ask("Reply with exactly: OK");
const failStats = failover.srv._zenMulti.stats();
evidence.failover = { ...failRes, stats: failStats.stats, last: failStats.last, exits: failStats.exits.map((e) => ({ label: e.label, ok: e.ok, quota429: e.quota429, transport: e.transport })) };
if (directRetryable) {
  check("AC-6 first-exit retryable failure fails over", failRes.status === 200 && failStats.stats.attempts >= 2 && failStats.stats.fallbacks >= 1,
    `status=${failRes.status} attempts=${failStats.stats.attempts} fallbacks=${failStats.stats.fallbacks} exits=${JSON.stringify(failStats.last?.exits)}`);
} else {
  check("AC-6 first-exit retryable failure fails over", failRes.status === 200,
    `not observed: direct returned ${directRes.status}${directRes.status === 200 ? " (healthy)" : " (non-retryable)"}; 429 failover is covered by unit tests and transport failover by AC-7`, false);
}

const dead = await makePlugin({
  egress: [
    { spec: "http://127.0.0.1:1", label: "dead-proxy", fresh: true, retries: 0 },
    healthyCfg ?? EPG_A_CFG,
  ],
  stateFile: false,
  maxAttempts: 4,
  timeoutMs: 15000,
});
const deadRes = await dead.ask("Reply with exactly: OK");
const deadStats = dead.srv._zenMulti.stats();
evidence.deadProxyFailover = { ...deadRes, stats: deadStats.stats, exits: deadStats.exits.map((e) => ({ label: e.label, ok: e.ok, transport: e.transport })) };
check("AC-7 transport failover", deadRes.status === 200 && deadStats.stats.attempts >= 2 && deadStats.stats.fallbacks >= 1,
  `status=${deadRes.status} attempts=${deadStats.stats.attempts} dead.transport=${deadStats.exits[0].transport}`);

// ---- 4. Round-robin across all exits: every request served, >1 exit used -----
const rr = await makePlugin({ ...CONFIG, strategy: "round-robin", stateFile: false });
const rrRes = [];
for (let i = 1; i <= 6; i++) {
  rrRes.push(await rr.ask(`Reply with exactly: OK (${i})`));
}
const rrStats = rr.srv._zenMulti.stats();
const servedExits = rrStats.exits.filter((e) => e.ok > 0);
evidence.roundRobin = {
  statuses: rrRes.map((r) => r.status),
  ms: rrRes.map((r) => r.ms),
  stats: rrStats.stats,
  exits: rrStats.exits.map((e) => ({ label: e.label, ok: e.ok, attempts: e.attempts, quota429: e.quota429, transport: e.transport, cooldownUntil: e.cooldownUntil })),
};
check("AC-8 6/6 user requests succeed", rrRes.every((r) => r.status === 200),
  `statuses=${rrRes.map((r) => r.status).join(",")} ms=${rrRes.map((r) => r.ms).join(",")}`);
check("AC-9 multiple exits served real requests", servedExits.length >= 2,
  `served exits: ${servedExits.map((e) => `${e.label}(${e.ok})`).join(", ") || "none"}`);
check("AC-10 no 429/403 surfaced to callers", rrRes.every((r) => r.status === 200) && (!directRetryable || rrStats.stats.fallbacks >= 1),
  `all ${rrRes.length} calls returned 200; stats.fallbacks=${rrStats.stats.fallbacks}, attempts=${rrStats.stats.attempts}${directRetryable ? " (direct was retryable-failing)" : ""}`);

// ---- 5. Magpie gateway integration -----------------------------------------
let gateway = null;
let gatewayStart = null;
let noticesBefore = [];
if (!skipGateway) {
  try { noticesBefore = Object.keys(JSON.parse(fs.readFileSync(NOTICES_PATH, "utf8")) ?? {}); } catch {}
  try {
    const keys = JSON.parse(fs.readFileSync(path.join(HOME, ".config/magpie/caller-keys.json"), "utf8"));
    const key = keys.find((k) => k.secret)?.secret;
    if (!key) throw new Error("no caller key in caller-keys.json");
    const modelId = `zen-multi/${MODEL}`;
    const modelsRes = await fetch(`${GATEWAY}/v1/models`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(30000),
    });
    const modelsText = await modelsRes.text();
    let modelIds = [];
    try { modelIds = (JSON.parse(modelsText).data ?? []).map((m) => m.id); } catch {}
    const listed = modelIds.includes(modelId);
    check("AC-11 gateway lists provider model", modelsRes.status === 200 && listed,
      `GET /v1/models status=${modelsRes.status}; ${listed ? "found" : "missing"} ${modelId}; total=${modelIds.length}`);

    gatewayStart = Date.now();
    const t0 = gatewayStart;
    const gRes = await fetch(`${GATEWAY}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: modelId, messages: [{ role: "user", content: "Reply with exactly: OK" }], max_tokens: 16, stream: false }),
      signal: AbortSignal.timeout(180000),
    });
    const gText = await gRes.text();
    let gJson = null;
    try { gJson = JSON.parse(gText); } catch {}
    gateway = {
      status: gRes.status,
      ms: Date.now() - t0,
      model: gJson?.model ?? null,
      choices: gJson?.choices?.length ?? 0,
      err: gJson?.error?.message ?? (gRes.status === 200 ? "" : gText.slice(0, 200)),
    };
    const modelOk = typeof gateway.model === "string" && gateway.model.startsWith("zen-multi/");
    check("AC-12 gateway serves zen-multi", gRes.status === 200 && gateway.choices > 0 && modelOk,
      `status=${gRes.status} model=${gateway.model} choices=${gateway.choices} ms=${gateway.ms} ${gateway.err ? `err=${shortErr(gateway.err)}` : ""}`);
  } catch (e) {
    gateway = { error: String(e?.message ?? e) };
    check("AC-11 gateway lists provider model", false, `gateway check failed: ${gateway.error}`, true);
    check("AC-12 gateway serves zen-multi", false, `gateway check failed: ${gateway.error}`, true);
  }
}
evidence.gateway = gateway;
evidence.gatewayStart = gatewayStart ? new Date(gatewayStart).toISOString() : null;
evidence.limitNoticesBefore = noticesBefore;

// ---- 6. Streaming (agents need SSE, not only JSON) ---------------------------
const streamPlugin = await makePlugin({ egress: [healthyCfg ?? EPG_A_CFG], stateFile: false, maxAttempts: 4, timeoutMs: 60000 });
const streamRes = await streamPlugin.stream("Reply with exactly: OK");
evidence.stream = streamRes;
check("AC-13 streaming returns SSE", streamRes.status === 200 && streamRes.chunks > 0 && streamRes.done === true,
  `status=${streamRes.status} chunks=${streamRes.chunks} done=${streamRes.done} bytes=${streamRes.bytes} ms=${streamRes.ms}`);

// ---- 7. Runtime state and host rest (gateway path) --------------------------
let stateInfo = null;
let restInfo = null;
if (!skipGateway) {
  try {
    const text = fs.readFileSync(STATE_PATH, "utf8");
    const st = JSON.parse(text);
    const scrubbed = text.replace(/\/\/\*\*\*:\*\*\*@/g, "//***@");
    const leaked = /sk-[A-Za-z0-9_-]{8,}|password=|token=|:\/\/[^/\s"']*:[^/\s"']*@/.test(scrubbed);
    const lastAt = Date.parse(st.last?.at ?? "");
    const fresh = Number.isFinite(lastAt) && gatewayStart != null && lastAt >= gatewayStart - 5000;
    stateInfo = {
      path: STATE_PATH,
      startedAt: st.startedAt,
      total: st.stats?.total,
      ok: st.last?.ok,
      status: st.last?.status,
      lastAt: st.last?.at,
      fresh,
      leaked,
    };
    check("AC-14 state file valid, fresh & redacted", st.stats?.total >= 1 && st.last?.ok === true && fresh && !leaked,
      `total=${st.stats?.total} last.ok=${st.last?.ok} last.status=${st.last?.status} lastAt=${st.last?.at} fresh=${fresh} leaked=${leaked}`);
  } catch (e) {
    stateInfo = { path: STATE_PATH, error: String(e?.message ?? e) };
    check("AC-14 state file valid, fresh & redacted", false, `cannot read/parse ${STATE_PATH}: ${stateInfo.error}`);
  }
  try {
    const notices = JSON.parse(fs.readFileSync(NOTICES_PATH, "utf8"));
    const keys = Object.keys(notices ?? {});
    restInfo = { path: NOTICES_PATH, before: noticesBefore, keys };
    check("AC-15 intermediate 429 did not rest zen-multi", !keys.some((k) => k.startsWith("zen-multi")),
      `limit-notices before=[${noticesBefore.join(", ")}] after=[${keys.join(", ")}]`);
  } catch (e) {
    restInfo = { path: NOTICES_PATH, error: String(e?.message ?? e) };
    check("AC-15 intermediate 429 did not rest zen-multi", false, `cannot read ${NOTICES_PATH}: ${restInfo.error}`);
  }
}
evidence.state = stateInfo;
evidence.limitNotices = restInfo;

// ---- Report ----------------------------------------------------------------
const full = !skipGateway;
const fullExpected = ["AC-1", "AC-2", "AC-3", "AC-4", "AC-5", "AC-6", "AC-7", "AC-8", "AC-9", "AC-10", "AC-11", "AC-12", "AC-13", "AC-14", "AC-15", "AC-16", "AC-17", "AC-18", "AC-19"];
const expected = full ? fullExpected : fullExpected.filter((id) => !["AC-11", "AC-12", "AC-14", "AC-15"].includes(id));
const seenIds = new Set(results.map((r) => r.id.split(" ")[0]));
const missing = expected.filter((id) => !seenIds.has(id));
if (missing.length) check("AC completeness", false, `missing checks: ${missing.join(", ")}`, true);
const failedRequired = results.filter((r) => r.required && !r.ok);
const passed = failedRequired.length === 0 && full;
const partialOk = failedRequired.length === 0 && !full;
const report = {
  at: new Date().toISOString(),
  host: process.env.HOSTNAME || "?",
  model: MODEL,
  full,
  partial: !full,
  passed,
  partialOk,
  config: {
    strategy: CONFIG.strategy,
    maxAttempts: CONFIG.maxAttempts,
    egress: CONFIG.egress.map((e) => (typeof e === "string" ? e : { label: e.label, spec: redactSpec(e.spec), fresh: e.fresh, retries: e.retries })),
    resolvedEgress: CFGS.filter((e) => e.label.startsWith("EPG-")).map((e) => ({ label: e.label, spec: redactSpec(e.spec), fresh: e.fresh, retries: e.retries })),
  },
  checks: results,
  evidence,
};
const jsonPath = path.join(ROOT, "acceptance-report.json");
const mdPath = path.join(ROOT, "acceptance-report.md");
const stamp = report.at.replace(/[:.]/g, "-");
const archiveJson = path.join(ROOT, `acceptance-report-${stamp}.json`);
const archiveMd = path.join(ROOT, `acceptance-report-${stamp}.md`);
const verdict = passed ? "PASS" : partialOk ? "PARTIAL (gateway skipped; not a full acceptance)" : "FAIL";
const md = [
  "# zen-multi-egress acceptance report",
  "",
  `- Time: ${report.at}`,
  `- Model: \`${MODEL}\``,
  `- Result: **${verdict}** (${results.filter((r) => r.ok).length}/${results.length} checks ok; ${failedRequired.length} required failed)`,
  ...(full ? [] : ["- Note: `--skip-gateway` run; AC-11/12/14/15 were not executed. This file does not satisfy the full DoD."]),
  "",
  "| Check | Result | Evidence |",
  "|---|---|---|",
  ...results.map((r) => `| ${r.id} | ${r.ok ? "PASS" : r.required ? "FAIL" : "WARN"} | ${String(r.detail).replace(/\|/g, "\\|")} |`),
  "",
  "## Egress probe",
  "",
  "```json",
  JSON.stringify(probes, null, 2),
  "```",
  "",
  "## Failover stats",
  "",
  "```json",
  JSON.stringify(evidence.failover, null, 2),
  "```",
  "",
  "## Round-robin stats",
  "",
  "```json",
  JSON.stringify(evidence.roundRobin, null, 2),
  "```",
  "",
  "## Runtime state / host rest",
  "",
  "```json",
  JSON.stringify({ state: evidence.state, limitNotices: evidence.limitNotices }, null, 2),
  "```",
  "",
].join("\n");
fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
fs.writeFileSync(mdPath, md);
fs.writeFileSync(archiveJson, `${JSON.stringify(report, null, 2)}\n`);
fs.writeFileSync(archiveMd, md);
if (full && fs.existsSync(STATE_PATH)) fs.copyFileSync(STATE_PATH, path.join(ROOT, `acceptance-state-${stamp}.json`));
console.log(`\nwrote ${jsonPath}, ${mdPath}, ${archiveJson}, ${archiveMd}${report.passed ? "" : report.partialOk ? " (PARTIAL)" : " (FAIL)"}`);
if (failedRequired.length) process.exit(1);
if (!full) console.log("PARTIAL: gateway checks were skipped; this is not a full acceptance.");
