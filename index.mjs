// OpenCode Zen Multi-Egress — a Magpie provider that keeps the OpenCode 2.2.5
// request shape (the community zen-free plugin) and rotates egress blocks on
// 429/403/transport failures. Quota is per egress /32 (IPv4) or /64 (IPv6), so
// N distinct exits give N budgets; this plugin is what makes N transparent.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { EgressPool, isRotatingFresh, redactSpec, redactText, validateOptions, writeStateFile } from "./lib/egress.mjs";
import { resolveToolAliasing, rewriteToolRequest, guardToolResponse, DEFAULT_TOOL_CALL_RETRY_MAX } from "./lib/tool-aliasing.mjs";
import { startUiServer, DEFAULT_UI_PORT } from "./ui.mjs";

const PROVIDER_ID = "zen-multi";
const PROVIDER_NAME = "OpenCode Zen Multi-Egress";
const BASE_ID = "opencode-zen-free";
const BASE_PKG = "@magpie-community/opencode-zen-free-auth";
const TRACE_URL = "https://opencode.ai/cdn-cgi/trace";
const CHAT_PATH = /\/inference\/v1\/(chat\/completions|responses|messages)(\?|$)/;
const DEFAULT_STATE_FILE = path.join(os.homedir(), ".config", "magpie", "zen-multi-egress-state.json");

/** The self-check request. The message content carries a nonce because the
 *  base plugin derives x-opencode-session from it when no session header is
 *  set: a fixed "ping" pinned one ses_ for the life of the host, and a 429 on
 *  it stuck to that ses_ (session affinity) so every later self-check failed. */
export const selfCheckBody = () => JSON.stringify({
  model: "deepseek-v4.1-flash-free",
  messages: [{ role: "user", content: `ping ${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}` }],
  max_tokens: 1,
  stream: false,
});

const SESSION_HEADERS = ["x-opencode-session", "x-opencode-session-id", "x-session-affinity", "x-session-id"];
let sessionCounter = 0;

/** A fresh `ses_`-shaped id for ONE upstream attempt. The community plugin
 *  returns a header value as-is when it passes its realSessionID() shape;
 *  any other value (e.g. a DSH session id) is hashed into one cached ses_
 *  for the life of the host process, and a 429 sticks to that ses_ (session
 *  affinity) whatever egress is used. A fresh attempt id is what lets a
 *  429'd DSH conversation recover. Shape follows OpenCode's identifier:
 *  12 hex of Date.now() * 0x1000 + counter (bit-inverted, small counter),
 *  then 14 base62. */
export function attemptSessionID(now = Date.now()) {
  sessionCounter = (sessionCounter % 15) + 1;
  const value = (~(BigInt(now) * 0x1000n + BigInt(sessionCounter))) & 0xffffffffffffn;
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  let tail = "";
  for (const b of randomBytes(14)) tail += alphabet[b % 62];
  return `ses_${value.toString(16).padStart(12, "0")}${tail}`;
}

/** The caller's headers with all four session headers set to one attempt's
 *  ses_, so the base plugin sends that exact id upstream. */
export function attemptSessionHeaders(headers, session) {
  const out = new Headers(headers);
  for (const name of SESSION_HEADERS) out.set(name, session);
  return out;
}

/** The egress chosen for the request in flight. The host's fetch wrapper reads
 *  these options off the AsyncLocalStorage store in `installFetch()`. */
const EGRESS = new AsyncLocalStorage();
let fetchInstalled = false;
let uiServerPromise = null;

/** Read-only status UI (127.0.0.1, GET only). Started once per host process;
 *  a busy port is a log line, never a plugin failure. */
function ensureUiServer(port, statePath, options) {
  if (!uiServerPromise) {
    uiServerPromise = startUiServer({ port, host: "127.0.0.1", statePath, options, silentOnBusy: true })
      .then((svc) => {
        if (svc.reused) console.error(`[zen-multi] status UI port ${port} is in use; the status page is not served from this process`);
        else console.error(`[zen-multi] read-only status UI on http://127.0.0.1:${svc.port}/`);
        return svc;
      })
      .catch((err) => {
        uiServerPromise = null;
        console.error("[zen-multi] failed to start the status UI server:", err?.message ?? err);
        return null;
      });
  }
  return uiServerPromise;
}

/** Timeout only until response headers arrive. An AbortSignal.timeout() left
 *  on the fetch would also abort the response body at the same deadline, which
 *  cuts long streaming generations; we clear the timer once `previous`
 *  resolves (headers) and keep only the caller's own signal after that. */
export async function fetchWithHeaderTimeout(previous, input, init = {}, timeoutMs = 0) {
  if (!(timeoutMs > 0)) return previous(input, init);
  const caller = init.signal ?? (input instanceof Request ? input.signal : undefined);
  const controller = new AbortController();
  const signal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal;
  const timer = setTimeout(
    () => controller.abort(new DOMException("upstream did not return headers in time", "TimeoutError")),
    timeoutMs,
  );
  try {
    return await previous(input, { ...init, signal });
  } finally {
    clearTimeout(timer);
  }
}

function installFetch() {
  if (fetchInstalled) return;
  const previous = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const eg = EGRESS.getStore();
    if (!eg) return previous(input, init);
    const opts = { ...init, proxy: eg.proxy };
    if (eg.keepalive === false) opts.keepalive = false;
    return fetchWithHeaderTimeout(previous, input, opts, eg.timeoutMs);
  };
  fetchInstalled = true;
}

async function importZenFree() {
  const configDir = process.env.MAGPIE_CONFIG_DIR || path.join(os.homedir(), ".config", "magpie");
  // Prefer the package's 1.x entry (index.mjs) that exports ZenFreePlugin;
  // the bare package specifier resolves to OpenCode 2's exports["."] and has
  // no ZenFreePlugin.
  const candidates = [
    pathToFileURL(path.join(configDir, "plugins", "node_modules", BASE_PKG, "index.mjs")).href,
    BASE_PKG,
  ];
  let last;
  for (const spec of candidates) {
    try {
      return await import(spec);
    } catch (e) {
      last = e;
    }
  }
  throw new Error(
    `zen-multi-egress needs ${BASE_PKG} (magpie plugin add ${BASE_PKG}): ${last?.message ?? last}`,
  );
}

const ENV_PROXY_SPEC = /^env(?::([A-Za-z_][A-Za-z0-9_]*))?$/i;
const ENV_PROXY_NAMES = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"];

/** Magpie's plugin host exposes the container proxy as MAGPIE_HTTPS_PROXY;
 *  a plain node/bun run exposes HTTPS_PROXY. Accept both. */
function envProxyUrl(env, name) {
  for (const n of name ? [name] : ENV_PROXY_NAMES) {
    for (const key of [n, n.toUpperCase(), n.toLowerCase()].flatMap((k) => [k, `MAGPIE_${k}`])) {
      const value = env[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return "";
}

async function envHostAddresses(host, lookup) {
  if (net.isIP(host)) return [host];
  try {
    const rows = await lookup(host, { all: true });
    const addresses = (Array.isArray(rows) ? rows : rows ? [rows] : [])
      .map((row) => (typeof row === "string" ? row : row?.address))
      .filter((address) => typeof address === "string" && address);
    return [...new Set(addresses)].sort();
  } catch {
    return [];
  }
}

function specWithHost(url, address) {
  const next = new URL(url.href);
  next.hostname = address.includes(":") ? `[${address}]` : address;
  const spec = next.href;
  return next.pathname === "/" && !next.search && !next.hash ? spec.replace(/\/$/, "") : spec;
}

/**
 * Expand `env` / `env:HTTPS_PROXY` exits into the proxies the environment
 * advertises. The built-in Aliyun EPG proxy is published by hostname and its
 * two VPC backend IPs change, so resolve every address here (and again per
 * attempt in envExitProxy) instead of hardcoding IPs in the config. Labels:
 * `<label>-A`, `<label>-B`, ... in sorted-address order. A missing/invalid
 * env var skips the entry; DNS failure keeps the hostname URL for Bun to
 * resolve at dial time.
 */
export async function resolveEnvExits(egress, { env = process.env, lookup = dns.lookup } = {}) {
  const list = Array.isArray(egress) && egress.length ? egress : ["direct"];
  const out = [];
  for (const raw of list) {
    const o = raw && typeof raw === "object" ? raw : { spec: raw };
    const match = ENV_PROXY_SPEC.exec(String(o.spec ?? o.url ?? "").trim());
    if (!match) {
      out.push(raw);
      continue;
    }
    const value = envProxyUrl(env, match[1]);
    let u;
    try {
      u = new URL(value);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(u.protocol)) continue;
    const addresses = await envHostAddresses(u.hostname, lookup);
    const base = String(o.label ?? o.name ?? "env");
    for (const [slot, address] of (addresses.length ? addresses : [null]).entries()) {
      out.push({
        ...o,
        spec: address ? specWithHost(u, address) : u.href.replace(/\/$/, ""),
        label: `${base}-${String.fromCharCode(65 + (slot % 26))}`,
        env: { url: u.href, slot },
      });
    }
  }
  return out;
}

/** Re-resolve an env-derived exit right before an attempt, so a backend IP
 *  change is picked up without reloading Magpie. Keeps the last known spec if
 *  DNS fails. Non-env exits pass through unchanged. */
export async function envExitProxy(exit, { lookup = dns.lookup } = {}) {
  if (!exit?.env) return exit.spec;
  let u;
  try {
    u = new URL(exit.env.url);
  } catch {
    return exit.spec;
  }
  const addresses = await envHostAddresses(u.hostname, lookup);
  if (!addresses.length) return exit.spec;
  exit.spec = specWithHost(u, addresses[Math.min(exit.env.slot, addresses.length - 1)]);
  return exit.spec;
}

export const ZenMultiPlugin = async (input, options = {}) => {
  installFetch();
  const problems = validateOptions(options);
  if (problems.length) throw new Error(`zen-multi: invalid options: ${problems.join("; ")}`);
  const toolAliasing = resolveToolAliasing(options);
  const toolCallRetryMax = options.toolCallRetryMax === undefined ? DEFAULT_TOOL_CALL_RETRY_MAX : Number(options.toolCallRetryMax);
  const toolStats = { toolRetries: 0, toolMalformed: 0, toolRepairs: 0, lastToolRetry: null };
  const { ZenFreePlugin } = await importZenFree();
  const base = await ZenFreePlugin(input, {});
  // Only pass what the caller set: an explicit undefined would override the
  // pool's defaults ({} spread with undefined = key present, value undefined).
  const picked = {};
  for (const k of ["strategy", "maxAttempts", "maxAttemptsPerGroup", "retriesPerExit", "cooldownSecs", "transportCooldownSecs", "selfCheckSecs", "selfCheckBackoffSecs", "selfCheckFastBackoffSecs", "selfCheckProbeBackoffSecs", "freshCooldownSecs", "quotaRetryThresholdSecs", "quotaRetryBudgetMs", "freshDrawMax", "freshDrawBudgetMs", "freshDrawTimeoutMs"]) {
    if (options[k] !== undefined) picked[k] = options[k];
  }
  const pool = new EgressPool(await resolveEnvExits(options.egress), picked);
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 0;
  // Fresh draws use freshDrawTimeoutMs for the wait-to-headers timeout; the
  // pool also enforces it and aborts this attempt's signal.
  const freshDrawTimeoutMs = Number(options.freshDrawTimeoutMs ?? 30000);
  const freshDrawTimeoutEnabled = freshDrawTimeoutMs > 0;
  const freshDrawEnabled = Number(options.freshDrawMax ?? 8) > 0;
  const stateFile = options.stateFile === false
    ? null
    : typeof options.stateFile === "string" && options.stateFile
      ? options.stateFile
      : DEFAULT_STATE_FILE;

  const log = (level, message) => {
    try { input?.client?.app?.log?.({ body: { service: PROVIDER_ID, level, message } }); } catch {}
  };

  // Read-only status UI: its own 127.0.0.1 HTTP server (GET only), started
  // once per host process. A busy port only logs; it never fails the plugin.
  const uiPort = Number(options.uiPort) >= 1 && Number(options.uiPort) <= 65535 ? Number(options.uiPort) : DEFAULT_UI_PORT;
  await ensureUiServer(uiPort, stateFile, options);

  // One writer at a time: concurrent requests must not interleave a truncate
  // and a write into a half-written state file.
  let writeChain = Promise.resolve();
  const persist = () => {
    if (!stateFile) return Promise.resolve();
    // 0600 sibling temp file + rename (writeStateFile), so a reader never sees
    // a half-written state file even while a request is being recorded.
    writeChain = writeChain
      .then(() => writeStateFile(stateFile, { ...pool.snapshot(), ...toolStats }))
      .catch((e) => log("warn", redactText(`zen-multi: cannot write ${stateFile}: ${e?.message ?? e}`)));
    return writeChain;
  };

  const baseLoader = base.auth.loader;
  if (!baseLoader) throw new Error("zen-multi: the community plugin exposes no auth.loader");

  /** Read the body once, then re-send a fresh Request for every attempt. The
   *  base plugin re-derives the OpenCode headers/env/session from that body. */
  const rotateFetch = async (input_, init) => {
    const request = new Request(input_, init);
    if (request.method !== "POST" || !CHAT_PATH.test(request.url)) {
      return baseLoaderFetch(input_, init);
    }
    const rawBody = await request.text();
    const alias = toolAliasing.enabled
      ? rewriteToolRequest(rawBody, toolAliasing)
      : { body: rawBody, aliased: false, wireToolName: toolAliasing.wireToolName, toolCount: 0 };
    if (alias.aliased && toolAliasing.debug) {
      log("warn", `zen-multi: aliased ${alias.toolCount} agent tool(s): ${alias.directToolCount ?? 0} direct, ${alias.wrappedToolCount ?? 0} wrapped -> ${alias.wireToolName}`);
    }
    const body = alias.body;
    const headers = new Headers(request.headers);
    const signal = request.signal;
    const runUpstream = () => pool.run(async (exit, i, attemptSignal) => {
      const proxy = await envExitProxy(exit);
      // Every attempt gets its own ses_: reusing the one the base cached for
      // this DSH session keeps a 429 sticky across egresses (session affinity).
      const attemptHeaders = attemptSessionHeaders(headers, attemptSessionID());
      const draw = freshDrawEnabled && isRotatingFresh(exit);
      return EGRESS.run(
        {
          proxy: proxy === "direct" ? false : proxy,
          keepalive: exit.fresh ? false : undefined,
          // A fresh draw's wait-to-headers timeout is the shorter
          // freshDrawTimeoutMs; EgressPool also aborts attemptSignal on the same
          // deadline, so a hung draw is cut even if the base drops the signal.
          timeoutMs: draw && freshDrawTimeoutEnabled ? freshDrawTimeoutMs : timeoutMs,
        },
        () => baseLoaderFetch(new Request(request.url, { method: request.method, headers: attemptHeaders, body, signal: attemptSignal ?? signal })),
      );
    }, {
      signal,
      onFinish: (last) => {
        if (last.attempts > 1 || !last.ok) {
          log(last.ok ? "warn" : "error",
            `zen-multi: ${last.ok ? "served" : "failed"} after ${last.attempts} attempt(s) `
            + `via [${last.exits.join(", ")}] status=${last.status || "aborted"}${last.waitedMs ? ` waited=${last.waitedMs}ms` : ""}${last.waits ? ` waits=${last.waits}` : ""}`);
        }
      },
    });
    if (!alias.aliased) {
      const response = await runUpstream();
      await persist();
      return response;
    }
    // Tool-carrying requests are buffered: every tool call's argument JSON is
    // checked, and a malformed one is retried upstream within toolCallRetryMax.
    const onToolEvent = (ev) => {
      if (ev.type === "malformed") {
        toolStats.toolMalformed++;
        log("warn", `zen-multi: tool-call JSON invalid (attempt ${ev.attempt}, invalidCalls=${ev.invalidCount}, reason=${ev.reasons.join(",") || "syntax"})`);
      } else if (ev.type === "retry") {
        toolStats.toolRetries++;
        toolStats.lastToolRetry = { at: new Date().toISOString(), attempt: ev.attempt, reason: ev.reason, outcome: "pending" };
        log("warn", `zen-multi: retrying upstream for tool-call JSON (retry ${ev.attempt}/${toolCallRetryMax}, reason=${ev.reason})`);
      } else if (ev.type === "recovered") {
        if (toolStats.lastToolRetry) toolStats.lastToolRetry.outcome = "recovered";
        log("warn", `zen-multi: tool-call JSON retry succeeded after ${ev.attempts} attempt(s)`);
      } else if (ev.type === "repaired") {
        toolStats.toolRepairs++;
        if (toolStats.lastToolRetry) toolStats.lastToolRetry.outcome = "repaired";
        log("warn", `zen-multi: tool-call JSON repaired on attempt ${ev.attempt} (repairedCalls=${ev.repairedCount}); no retry needed`);
      } else if (ev.type === "exhausted") {
        if (toolStats.lastToolRetry) toolStats.lastToolRetry.outcome = "exhausted";
        log("warn", `zen-multi: tool-call JSON still invalid after ${ev.attempts} attempt(s); handing the last response through`);
      } else if (ev.type === "stream_error") {
        log("warn", `zen-multi: tool-call response stream failed on attempt ${ev.attempt} (${ev.error})`);
      }
    };
    const guarded = await guardToolResponse(runUpstream, {
      maxRetries: toolCallRetryMax,
      wireToolName: alias.wireToolName,
      signal,
      onEvent: onToolEvent,
      direct: toolAliasing.directToolMapping,
    });
    await persist();
    return guarded.response;
  };

  // Set after `base` is constructed; it is the base plugin's per-request fetch.
  let baseLoaderFetch;
  const loader = async (getAuth) => {
    const loaded = await baseLoader(getAuth);
    baseLoaderFetch = loaded.fetch;
    return {
      ...loaded,
      fetch: (i, init) => (baseLoaderFetch ? rotateFetch(i, init) : Promise.reject(new Error("zen-free loader not ready"))),
    };
  };

  // 2026-12-27: cooled exits (429/403/5xx/transport) are self-checked every 5
  // minutes; a passing exit is released to the END of its own group by
  // EgressPool.release(). The probe is a 1-token deepseek-v4.1 request, so
  // "pass" means this same request shape actually gets 200 again.
  const SELF_CHECK_MS = Number(options.selfCheckMs) > 0 ? Number(options.selfCheckMs) : 300000;
  const probeCooled = async (exit) => {
    if (!baseLoaderFetch) return { ok: false, status: 0, error: "loader not ready" };
    try {
      const proxy = await envExitProxy(exit);
      const res = await EGRESS.run(
        { proxy: proxy === "direct" ? false : proxy, keepalive: exit.fresh ? false : undefined, timeoutMs },
        () => baseLoaderFetch(new Request("https://opencode.ai/inference/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: selfCheckBody(),
          signal: AbortSignal.timeout(60000),
        })),
      );
      try { await res.body?.cancel?.(); } catch {}
      return { ok: res.status === 200, status: res.status };
    } catch (e) {
      return { ok: false, status: 0, error: redactText(String(e?.message ?? e)).slice(0, 120) };
    }
  };
  // Group-balanced sampling. The old slice(0,3) always hit the front of the
  // exits array and starved the fresh pool (the one with supply).
  // Every tick: all non-EPG/UR cooling exits + 1 EPG + 2 UR
  // (least-recently-checked first -> rotation), not fixed array order.
  const SELF_CHECK_EPG = 1;
  const SELF_CHECK_UR = 2;
  const lastSelfChecked = new Map();
  const selfCheck = async () => {
    const now = Date.now();
    // selfCheckDue: cooling, cooldown elapsed, and past any probe backoff, so a
    // long-term-429 exit like direct is not probed every tick.
    const due = pool.selfCheckDue(now);
    const isEpg = (l) => /^EPG/i.test(l);
    const isUr = (l) => /^UR-/i.test(l);
    const byAge = (a, b) => (lastSelfChecked.get(a.label) || 0) - (lastSelfChecked.get(b.label) || 0);
    const pick = [
      ...due.filter((e) => !isEpg(e.label) && !isUr(e.label)),
      ...due.filter((e) => isEpg(e.label)).sort(byAge).slice(0, SELF_CHECK_EPG),
      ...due.filter((e) => isUr(e.label)).sort(byAge).slice(0, SELF_CHECK_UR),
    ];
    for (const exit of pick) {
      lastSelfChecked.set(exit.label, Date.now());
      // No trace prefilter: a live trace only says the proxy dials, not that
      // Zen answers 200 (and probeExit used the bare globalThis.fetch path).
      const r = await probeCooled(exit);
      if (r.ok) {
        pool.release(exit);
        log("warn", `zen-multi: self-check ok; ${exit.label} back to its group tail`);
      } else {
        // Pass the HTTP status: a 429 here is an upstream quota answer and is
        // not the exponential-backoff branch (see noteSelfCheckFail).
        pool.noteSelfCheckFail(exit, Date.now(), r.status);
        log("warn", `zen-multi: self-check fail; ${exit.label} still cooling (fails=${exit.selfCheckFails}${r.status ? `, HTTP ${r.status}` : r.error ? `, ${r.error}` : ""})`);
      }
    }
    await persist();
  };
  const selfCheckTimer = setInterval(() => { selfCheck().catch(() => {}); }, SELF_CHECK_MS);
  selfCheckTimer.unref?.();

  const probeExit = async (exit, count = 3) => {
    const ips = new Set();
    const errors = [];
    const raw = [];
    // A sticky exit gives one address; two probes are enough. A fresh exit is
    // the one whose rotation we want to see, so probe it the full count.
    const probes = exit.fresh ? count : Math.min(count, 2);
    for (let i = 0; i < probes; i++) {
      if (errors.length >= 2) break;
      try {
        const proxy = await envExitProxy(exit);
        const opts = {
          proxy: proxy === "direct" ? false : proxy,
          signal: AbortSignal.timeout(12000),
        };
        if (exit.fresh) opts.keepalive = false;
        const res = await globalThis.fetch(TRACE_URL, opts);
        const text = await res.text();
        const ip = /^ip=(.+)$/m.exec(text)?.[1]?.trim();
        if (ip) { ips.add(ip); raw.push(ip); }
        else { errors.push(`HTTP ${res.status}`); raw.push(`error: HTTP ${res.status}`); }
      } catch (e) {
        const msg = redactText(String(e?.message ?? e)).slice(0, 120);
        errors.push(msg);
        raw.push(`error: ${msg}`);
      }
    }
    return { label: exit.label, spec: redactSpec(exit.spec), fresh: exit.fresh, tries: raw.length, raw, ips: [...ips], errors };
  };

  return {
    config: async (cfg) => {
      const tmp = { provider: {} };
      await base.config(tmp);
      const provider = tmp.provider[BASE_ID] ?? {};
      cfg.provider ??= {};
      const previous = cfg.provider[PROVIDER_ID] ?? {};
      // Keep a user-chosen display name, but never inherit the base plugin's
      // "OpenCode Zen Free" after a reload/off-on round trip.
      const baseName = provider.name || "OpenCode Zen Free";
      const name = previous.name && previous.name !== baseName ? previous.name : PROVIDER_NAME;
      cfg.provider[PROVIDER_ID] = { ...provider, ...previous, name };
    },

    provider: {
      id: PROVIDER_ID,
      models: (provider, opts) => base.provider.models(provider, opts),
    },

    auth: {
      ...base.auth,
      provider: PROVIDER_ID,
      ...(loader ? { loader } : {}),
      usage: async () => ({ plan: PROVIDER_NAME, windows: [] }),
    },

    "chat.headers": (chatInput, output) => {
      const model = chatInput?.model;
      if (!model || ![PROVIDER_ID, `${PROVIDER_ID}-plugin`].includes(model.providerID) || !chatInput?.sessionID) return;
      output.headers["x-session-id"] = chatInput.sessionID;
      output.headers["x-opencode-session"] = chatInput.sessionID;
      output.headers["x-session-affinity"] = chatInput.sessionID;
    },

    // Diagnostics used by the acceptance script and by `MAGPIE_DEBUG`-style checks.
    _zenMulti: {
      exits: () => pool.exits.map((e) => ({ label: e.label, spec: redactSpec(e.spec), fresh: e.fresh, retries: e.retries })),
      stats: () => pool.snapshot(),
      reset: () => pool.reset(),
      selfCheck: () => selfCheck(),
      selfCheckMs: SELF_CHECK_MS,
      release: (label) => { const e = pool.exits.find((x) => x.label === label); return e && pool.release(e); },
      probeIps: async (count = 3) => {
        const out = [];
        for (const exit of pool.exits) out.push(await probeExit(exit, count));
        return out;
      },
      stateFile,
      toolResilience: () => ({ ...toolStats }),
    },
  };
};

export default {
  id: PROVIDER_ID,
  server: ZenMultiPlugin,
};
