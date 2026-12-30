// Egress policy for the OpenCode Zen multi-egress provider.
// No network: run(send) takes the transport as an argument so the
// rotation/cooldown rules can be tested without Bun or opencode.ai.

import fs from "node:fs";

/** OpenCode's own tool names: the only names Zen's free tier serves without
 *  the base plugin renaming them to fn_<hash>. */
export const OPENCODE_TOOLS = new Set([
  "edit", "glob", "grep", "question", "read", "shell",
  "skill", "subagent", "webfetch", "websearch", "write", "execute",
]);
const ALIAS_SAFE = new Set([...OPENCODE_TOOLS].filter((name) => name !== "edit" && name !== "read"));

const RETRYABLE = new Set([403, 408, 429, 500, 502, 503, 504]);

/** A cooled exit returns to the END of its own group (EPG block, UR block),
 *  not the end of the whole list (2026-12-27 user rule). */
const groupOf = (label) => (/^EPG/i.test(label) ? "EPG" : /^UR-/i.test(label) ? "UR" : String(label ?? ""));

const is2xx = (status) => status >= 200 && status < 300;
const isEpOrUr = (label) => { const g = groupOf(label); return g === "EPG" || g === "UR"; };
/** A fresh rotating pool (not the EPG/UR sticky groups): the only exit a
 *  quota-429 bounded wait may retry — the same rule freshCooldownSecs uses. */
export const isRotatingFresh = (exit) => exit.fresh && !isEpOrUr(exit.label);

/** A proxy URL may carry credentials; never write them to the state file. */
export function redactSpec(spec) {
  try {
    const u = new URL(spec);
    // A proxy whose subdomain is the credential (a <64-char token> host label).
    const first = u.hostname.split(".")[0];
    const tokenHost = first.length >= 20;
    const secret = u.username || u.password || u.search || u.hash || tokenHost;
    if (!secret) return spec;
    if (u.username) u.username = "***";
    if (u.password) u.password = "***";
    if (u.search) u.search = "?***";
    if (u.hash) u.hash = "#***";
    if (tokenHost) u.hostname = u.hostname.replace(/^[^.]+/, "***");
    return u.href;
  } catch {
    return spec;
  }
}

/** A token in a query/fragment parameter: ?token=…, &api_key=…, #signature=… */
const SECRET_PARAM =
  /([?&#](?:token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|key|secret|signature|sig|password|passwd|auth|authorization)=)[^&#\s"'<>]+/gi;

/** Redact URL credentials, token-like query/fragment parameters and common
 *  bearer/key shapes from free text (labels, transport error messages, logs). */
export function redactText(text) {
  return String(text ?? "")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1***:***@")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1***")
    .replace(/\b(gh[pousr]_)[A-Za-z0-9]{16,}/g, "$1***")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "github_pat_***")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-***")
    .replace(SECRET_PARAM, "$1***")
    // A hostname whose first label is the credential (URnetwork-style token
    // subdomain): https://<64-char token>.edge.example:7167
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)(?:[^/\s:@?#]+@)?([a-z0-9-]{20,})\./gi, "$1***.");
}

export function normalizeExits(egress) {
  const list = Array.isArray(egress) && egress.length ? egress : ["direct"];
  const out = [];
  for (const raw of list) {
    const o = raw && typeof raw === "object" ? raw : { spec: raw };
    const spec = String(o.spec ?? o.url ?? "").trim();
    if (!spec) continue;
    out.push({
      spec,
      label: redactText(String(o.label ?? o.name ?? redactSpec(spec))),
      // A proxy may rotate its own exit per TCP connection (a fresh pool does;
      // a sticky one only after a new connection and errors often).
      // `fresh` forces keepalive off; direct never needs it.
      fresh: o.fresh === undefined ? spec !== "direct" : o.fresh !== false,
      retries: Number.isInteger(o.retries) && o.retries >= 0 ? o.retries : null,
      kind: spec === "direct" ? "direct" : "proxy",
      // Env-resolved exits carry the original URL + address slot so the plugin
      // can re-resolve a changed backend IP per attempt (index.mjs).
      ...(o.env ? { env: o.env } : {}),
    });
  }
  return out.length ? out : [{ spec: "direct", label: "direct", fresh: false, retries: 0, kind: "direct" }];
}

const ENV_SPEC = /^env(?::([A-Za-z_][A-Za-z0-9_]*))?$/i;
const NUMERIC_OPTIONS = {
  maxAttempts: [1, 1000],
  maxAttemptsPerGroup: [0, 1000],
  retriesPerExit: [0, 50],
  cooldownSecs: [0, 86400],
  transportCooldownSecs: [0, 3600],
  selfCheckSecs: [0, 86400],
  selfCheckMs: [1000, 86400000],
  selfCheckSample: [0, 1000],
  freshCooldownSecs: [0, 86400],
  quotaRetryThresholdSecs: [0, 3600],
  quotaRetryBudgetMs: [0, 600000],
  freshDrawMax: [0, 50],
  freshDrawBudgetMs: [0, 600000],
  freshDrawTimeoutMs: [5000, 120000],
  timeoutMs: [0, 600000],
  uiPort: [1, 65535],
  toolCallRetryMax: [0, 8],
};

function allowedSpec(spec) {
  if (spec === "direct" || ENV_SPEC.test(spec)) return true;
  try {
    const u = new URL(spec);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/** Validate plugin options (the `egress` array and numeric options). Returns a
 *  list of human-readable problems; empty means ok. Messages name the exit by
 *  index only — never echo the raw spec, which may carry a credential. */
export function validateOptions(options = {}) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) return ["options must be an object"];
  const errors = [];
  if (options.egress !== undefined) {
    if (!Array.isArray(options.egress)) {
      errors.push("egress must be an array");
    } else {
      const seen = new Set();
      options.egress.forEach((raw, i) => {
        const where = `egress[${i}]`;
        const e = raw && typeof raw === "object" ? raw : { spec: raw };
        const spec = String(e.spec ?? e.url ?? "").trim();
        if (!spec) { errors.push(`${where}: spec is required`); return; }
        if (!allowedSpec(spec)) errors.push(`${where}: spec must be "direct", "env", "env:VAR" or an http(s) URL`);
        const label = e.label ?? e.name;
        if (label !== undefined && (typeof label !== "string" || !label.trim())) errors.push(`${where}: label must be a non-empty string`);
        const key = String(label ?? spec).trim();
        if (seen.has(key)) errors.push(`${where}: duplicate label`);
        else seen.add(key);
        if (e.fresh !== undefined && typeof e.fresh !== "boolean") errors.push(`${where}: fresh must be a boolean`);
        if (e.retries !== undefined && (!Number.isInteger(e.retries) || e.retries < 0 || e.retries > 50)) {
          errors.push(`${where}: retries must be an integer in [0, 50]`);
        }
      });
    }
  }
  if (options.strategy !== undefined && !["failover", "round-robin"].includes(options.strategy)) {
    errors.push('strategy must be "failover" or "round-robin"');
  }
  for (const [key, [min, max]] of Object.entries(NUMERIC_OPTIONS)) {
    const v = options[key];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) errors.push(`${key} must be a number in [${min}, ${max}]`);
  }
  if (options.selfCheckBackoffSecs !== undefined) {
    if (!Array.isArray(options.selfCheckBackoffSecs) || options.selfCheckBackoffSecs.some((v) => typeof v !== "number" || !(v >= 0 && v <= 86400))) {
      errors.push("selfCheckBackoffSecs must be an array of numbers in [0, 86400]");
    }
  }
  if (options.selfCheckProbeBackoffSecs !== undefined) {
    if (!Array.isArray(options.selfCheckProbeBackoffSecs) || options.selfCheckProbeBackoffSecs.some((v) => typeof v !== "number" || !(v >= 0 && v <= 86400))) {
      errors.push("selfCheckProbeBackoffSecs must be an array of numbers in [0, 86400]");
    }
  }
  if (options.stateFile !== undefined && options.stateFile !== false && (typeof options.stateFile !== "string" || !options.stateFile)) {
    errors.push("stateFile must be false or a non-empty path");
  }
  if (options.zenToolAliasing !== undefined) {
    const aliasing = options.zenToolAliasing;
    if (!aliasing || typeof aliasing !== "object" || Array.isArray(aliasing)) {
      errors.push("zenToolAliasing must be an object");
    } else {
      if (aliasing.enabled !== undefined && typeof aliasing.enabled !== "boolean") {
        errors.push("zenToolAliasing.enabled must be a boolean");
      }
      if (aliasing.debug !== undefined && typeof aliasing.debug !== "boolean") {
        errors.push("zenToolAliasing.debug must be a boolean");
      }
      if (aliasing.directToolMapping !== undefined && typeof aliasing.directToolMapping !== "boolean") {
        errors.push("zenToolAliasing.directToolMapping must be a boolean");
      }
      if (aliasing.wireToolName !== undefined && !ALIAS_SAFE.has(aliasing.wireToolName)) {
        errors.push(`zenToolAliasing.wireToolName must be one of: ${[...ALIAS_SAFE].join(", ")}`);
      }
    }
  }
  return errors;
}

/** Write the state snapshot atomically: a 0600 sibling temp file, chmod, then
 *  rename over the target (and chmod the target in case an older file was
 *  world-readable). Never let a reader see a half-written file. */
export async function writeStateFile(statePath, snapshot) {
  const body = `${JSON.stringify(snapshot, null, 2)}\n`;
  const tmp = `${statePath}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, body, { mode: 0o600 });
  await fs.promises.chmod(tmp, 0o600);
  await fs.promises.rename(tmp, statePath);
  try { await fs.promises.chmod(statePath, 0o600); } catch {}
  return body;
}

function retryAfterSeconds(res) {
  const raw = res?.headers?.get?.("retry-after");
  if (!raw) return null;
  const s = raw.trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.max(0, Math.round((t - Date.now()) / 1000)) : null;
}

async function cancelBody(res) {
  try { await res?.body?.cancel?.(); } catch {}
}

/** retryAfterSecs is what Magpie reads to set its per-provider rest; it must be
 *  the time until our pool can try again, not the last upstream's own quota
 *  window (a single exhausted block must not rest the whole multi-egress pool). */
const errorResponse = (status, message, retryAfterSecs) => new Response(
  JSON.stringify({ error: { type: status === 429 ? "rate_limit_error" : "upstream_error", message } }),
  {
    status,
    headers: {
      "content-type": "application/json",
      ...(retryAfterSecs > 0 ? { "retry-after": String(retryAfterSecs) } : {}),
    },
  },
);

export class EgressPool {
  constructor(egress, options = {}) {
    this.options = {
      strategy: "failover",       // failover: first healthy exit; round-robin: spread across exits
      maxAttempts: 12,            // cap on upstream attempts for one client request
      retriesPerExit: 2,          // extra attempts for a `fresh` exit after 429/403/5xx/transport
      cooldownSecs: 300,          // (legacy) 429 cooldown for a non-fresh exit without Retry-After
      transportCooldownSecs: 20,
      selfCheckSecs: 300,         // cooled exits: self-check every 5 min, pass -> back to group tail
      maxAttemptsPerGroup: 8,     // 2026-12-27: per-group attempt budget; after it, skip the rest of the group
      selfCheckBackoffSecs: [300, 900, 3600], // failed self-check: 5 -> 15 -> 60 min (EPG/UR only)
      selfCheckProbeBackoffSecs: [300, 600, 1200, 3600], // failed self-check probe throttle for non-EPG/UR exits (grows per fail)
      freshCooldownSecs: 0,       // fresh pool (non-EPG/UR): rest after an exhausted 429/transport; 0 = selfCheckSecs
      quotaRetryThresholdSecs: 45, // bounded wait: a fresh rotating exit cooling <= this is waited for in-request
      quotaRetryBudgetMs: 120000,  // ...multi-round waits must fit in this whole-request wall-clock budget
      freshDrawMax: 8,            // fresh rotating pool (non-EPG/UR): consecutive new-IP draws per request
      freshDrawBudgetMs: 120000,  // ...wall-clock ceiling for those draws, from the request start (0 = no cap)
      freshDrawTimeoutMs: 30000,  // ...wait-to-headers timeout for one fresh draw (0 = no pool-level timeout)
      ...options,
    };
    this.exits = normalizeExits(egress).map((e, index) => ({
      ...e,
      index,
      retries: e.retries ?? this.options.retriesPerExit,
      attempts: 0,
      ok: 0,
      quota429: 0,
      quota429Streak: 0,       // consecutive quota 429 since the last served 2xx (deweight signal)
      lastOkAt: 0,             // ms of the last served 2xx — a self-check 200 does not count
      forbidden403: 0,
      server5xx: 0,
      transport: 0,
      other: 0,
      cooldownUntil: 0,
      cooling: false,
      selfCheckFails: 0,
      selfCheckAt: 0,          // earliest next self-check probe (ms); caps probe frequency (Q2)
      lastStatus: null,
      lastError: null,
      lastAt: null,
    }));
    this.cursor = 0;
    this.stats = { total: 0, ok: 0, failed: 0, attempts: 0, fallbacks: 0 };
    this.last = null;
    this.startedAt = Date.now();
  }

  /** Exits not in cooldown, in the order this request should try them. A cooled
   *  exit whose cooldownUntil has passed is eligible again (the short fresh-pool
   *  rest ends there without waiting for a self-check tick). */
  ordered(now = Date.now()) {
    const healthy = this.exits.filter((e) => !e.cooling || e.cooldownUntil <= now);
    if (!healthy.length) return [];
    if (this.options.strategy === "round-robin") {
      const start = this.cursor++ % healthy.length;
      return [...healthy.slice(start), ...healthy.slice(0, start)];
    }
    return healthy;
  }

  cool(exit, secs, now = Date.now()) {
    if (!(secs > 0)) return;
    if (!exit.cooling) { exit.selfCheckFails = 0; exit.selfCheckAt = 0; }
    const g = groupOf(exit.label);
    const short = exit.fresh && this.options.freshCooldownSecs > 0 && g !== "EPG" && g !== "UR";
    const wait = short ? this.options.freshCooldownSecs : this.options.selfCheckSecs > 0 ? this.options.selfCheckSecs : secs;
    exit.cooldownUntil = Math.max(exit.cooldownUntil, now + Math.round(wait * 1000));
    exit.cooling = true;
  }

  /** Self-check passed: clear the cooldown and put the exit at the END of its
   *  own group (e.g. EPG-SG-A after EPG-SG-B, still before UR; a UR exit after
   *  all other UR exits, still before the other exits/direct). */
  release(exit, now = Date.now()) {
    if (!exit?.cooling) return false;
    exit.cooling = false;
    exit.cooldownUntil = 0;
    exit.selfCheckFails = 0;
    exit.selfCheckAt = 0;
    const i = this.exits.indexOf(exit);
    if (i < 0) return true;
    this.exits.splice(i, 1);
    const g = groupOf(exit.label);
    let last = -1;
    for (let j = 0; j < this.exits.length; j++) if (groupOf(this.exits[j].label) === g) last = j;
    this.exits.splice(last >= 0 ? last + 1 : i, 0, exit);
    return true;
  }

  coolingExits() {
    return this.exits.filter((e) => e.cooling);
  }

  /** Exits a self-check tick may probe at `now`: cooling, cooldown elapsed and
   *  not inside a probe-backoff window (selfCheckAt). */
  selfCheckDue(now = Date.now()) {
    return this.exits.filter((e) => e.cooling && e.cooldownUntil <= now && (e.selfCheckAt || 0) <= now);
  }

  /** The longest a quota-429 self-check may cool an exit: selfCheckSecs (or
   *  cooldownSecs), never the exponential selfCheckBackoffSecs. */
  quotaSelfCheckCooldownSecs() {
    const a = Number(this.options.selfCheckSecs) || 0;
    const b = Number(this.options.cooldownSecs) || 0;
    const cap = Math.min(a > 0 ? a : Infinity, b > 0 ? b : Infinity);
    return Number.isFinite(cap) ? cap : 300;
  }

  /** Self-check failed: keep cooling.
   *  - HTTP 429 is an upstream quota answer (Free usage limit reached), not a
   *    dead exit: an EPG/UR exit keeps a flat selfCheckSecs cooldown, never
   *    the 5 -> 15 -> 60 min exponential that locked it out for an hour.
   *  - every other EPG/UR failure keeps that backoff.
   *  - any other exit (direct, a fresh pool) never gets its cooldown extended
   *    (a fresh short rest ends on its own), but its next probe is throttled
   *    by selfCheckProbeBackoffSecs, growing with each failure.
   */
  noteSelfCheckFail(exit, now = Date.now(), status = 0) {
    exit.selfCheckFails = (exit.selfCheckFails || 0) + 1;
    const g = groupOf(exit.label);
    if (g !== "EPG" && g !== "UR") {
      const pb = this.options.selfCheckProbeBackoffSecs?.length ? this.options.selfCheckProbeBackoffSecs : [];
      if (pb.length) exit.selfCheckAt = now + pb[Math.min(exit.selfCheckFails - 1, pb.length - 1)] * 1000;
      return exit.selfCheckFails;
    }
    if (status === 429) {
      exit.cooldownUntil = Math.max(exit.cooldownUntil, now + this.quotaSelfCheckCooldownSecs() * 1000);
      exit.selfCheckAt = exit.cooldownUntil;
      return exit.selfCheckFails;
    }
    const b = this.options.selfCheckBackoffSecs?.length ? this.options.selfCheckBackoffSecs : [300];
    const wait = b[Math.min(exit.selfCheckFails, b.length - 1)];
    exit.cooldownUntil = Math.max(exit.cooldownUntil, now + wait * 1000);
    exit.selfCheckAt = exit.cooldownUntil;
    return exit.selfCheckFails;
  }

  /** Seconds until the pool can try again: 0 when an exit is healthy now, else
   *  the soonest cooldown end. This is the ONLY rest a caller may apply. */
  nextAvailableIn(now = Date.now()) {
    if (this.exits.some((e) => !e.cooling || e.cooldownUntil <= now)) return 0;
    const next = Math.min(...this.exits.map((e) => e.cooldownUntil));
    return Math.max(1, Math.ceil((next - now) / 1000));
  }

  /** After a round whose every failure was a quota 429 (or at request entry
   *  while every exit is cooling): a fresh rotating exit whose short cooldown
   *  ends within quotaRetryThresholdSecs and inside the request's
   *  quotaRetryBudgetMs. An already-expired cooldown is a 0ms wait (retry now). */
  quotaWaitCandidate(startedAt, now = Date.now()) {
    const thresholdMs = Math.max(0, Number(this.options.quotaRetryThresholdSecs) || 0) * 1000;
    if (!(thresholdMs > 0)) return null;
    const cands = this.exits.filter((e) =>
      isRotatingFresh(e) && e.cooling && e.cooldownUntil - now <= thresholdMs);
    if (!cands.length) return null;
    cands.sort((a, b) => (b.lastOkAt || 0) - (a.lastOkAt || 0) || a.cooldownUntil - b.cooldownUntil);
    const exit = cands[0];
    const waitMs = Math.max(0, exit.cooldownUntil - now);
    const budgetEnd = startedAt + Math.max(0, Number(this.options.quotaRetryBudgetMs) || 0);
    if (now + waitMs > budgetEnd) return null;
    return { exit, waitMs };
  }

  async run(send, { signal, onFinish } = {}) {
    const startedAt = Date.now();
    this.stats.total++;
    let attempts = 0;
    const exitsTried = [];
    let waitedMs = 0;
    let quotaWaits = 0;
    let freshDraws = 0; // attempts spent as fresh rotating-pool draws
    const finish = (res, status, ok, error) => {
      this.stats.attempts += attempts;
      if (!ok) this.stats.failed++;
      if (attempts > 1) this.stats.fallbacks++;
      this.last = {
        at: new Date().toISOString(),
        ms: Date.now() - startedAt,
        attempts,
        ok,
        status,
        fallback: attempts > 1,
        exits: exitsTried,
        ...(waitedMs ? { waitedMs } : {}),
        ...(quotaWaits ? { waits: quotaWaits } : {}),
        ...(freshDraws ? { draws: freshDraws } : {}),
        ...(error ? { error } : {}),
      };
      onFinish?.(this.last);
      return res;
    };
    const sleep = this.options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    // Wait without ignoring the caller's abort: race the configured sleep
    // (tests use a virtual clock) against the signal.
    const wait = (ms) => {
      if (!signal) return sleep(ms);
      if (signal.aborted) return Promise.reject(new DOMException("This operation was aborted", "AbortError"));
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(new DOMException("This operation was aborted", "AbortError"));
        signal.addEventListener("abort", onAbort, { once: true });
        Promise.resolve(sleep(ms)).then(
          (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
          (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
        );
      });
    };
    // A wait round costs at least one attempt; cap the rounds as a backstop
    // (the wall-clock budget is the real limit).
    const maxQuotaWaits = Math.max(2, Math.ceil(
      Math.max(0, Number(this.options.quotaRetryBudgetMs) || 0) /
      Math.max(1, (Number(this.options.quotaRetryThresholdSecs) || 0) * 1000),
    ) + 2);

    try {
    // "The whole pool is out" is the only time a 429 (and so Magpie's
    // provider-wide rest) is allowed out. Its Retry-After is the pool's own
    // next-available time, never the last upstream 429's window.
    const allOut = (detail) => {
      const wait = Math.max(1, this.nextAvailableIn());
      const next = new Date(Date.now() + wait * 1000).toISOString();
      return errorResponse(429, `all egresses exhausted: Free usage limit reached; last ${detail}; next retry after ${next}`, wait);
    };

    // One bounded wait for a fresh rotating exit; null when nothing fits the
    // threshold/budget or the per-request wait cap is spent.
    const quotaWait = async () => {
      if (quotaWaits >= maxQuotaWaits) return null;
      const cand = this.quotaWaitCandidate(startedAt);
      if (!cand) return null;
      quotaWaits++;
      waitedMs += cand.waitMs;
      if (cand.waitMs > 0) await wait(cand.waitMs);
      return cand;
    };

    let order = this.ordered(startedAt);
    if (!order.length) {
      // Every exit is already cooling: wait for a fresh rotating pool whose
      // short cooldown is within the threshold/budget instead of returning a
      // 2ms 429 (2026-12-29 06:55:30).
      const cand = await quotaWait();
      if (!cand) {
        const next = Math.min(...this.exits.map((e) => e.cooldownUntil));
        return finish(
          errorResponse(429, `all egresses are cooling down: Free usage limit reached; next retry after ${new Date(next).toISOString()}`, Math.max(1, this.nextAvailableIn(startedAt))),
          429, false,
        );
      }
      order = [cand.exit];
    }

    // Plan every attempt up front: the decision "is there another attempt
    // after this one?" is then a simple index check, and a response body is
    // cancelled only when it will be replaced.
    const plan = [];
    const groupUsed = new Map();
    const perGroup = this.options.maxAttemptsPerGroup > 0 ? this.options.maxAttemptsPerGroup : Infinity;
    const drawMax = Math.max(0, Math.floor(Number(this.options.freshDrawMax) || 0));
    const drawBudgetMs = Math.max(0, Number(this.options.freshDrawBudgetMs) || 0);
    const drawTimeoutMs = Math.max(0, Number(this.options.freshDrawTimeoutMs) || 0);
    for (const exit of order) {
      const g = groupOf(exit.label);
      let left = perGroup - (groupUsed.get(g) || 0);
      if (left <= 0) continue; // group budget spent: jump to the next group (2026-12-27)
      let tries = exit.fresh ? 1 + exit.retries : 1;
      // A fixed (non-rotating) exit with a run of quota 429 and no served
      // success is deweighted to one attempt: the budget goes to the fresh pool.
      if (!isRotatingFresh(exit) && exit.quota429Streak >= 2 && !exit.lastOkAt) tries = 1;
      // A fresh rotating pool is a new address per TCP connection: a quota
      // 429 only says this draw is spent. Plan freshDrawMax consecutive draws
      // on it for this request (each attempt gets a new connection + new ses_).
      if (isRotatingFresh(exit) && drawMax > tries) tries = drawMax;
      for (let i = 0; i < tries && left > 0; i++) {
        plan.push({ exit, i, draw: drawMax > 0 && isRotatingFresh(exit) });
        groupUsed.set(g, (groupUsed.get(g) || 0) + 1);
        left--;
      }
    }
    if (this.options.maxAttempts > 0 && plan.length > this.options.maxAttempts) {
      plan.length = this.options.maxAttempts;
    }
    // The draw budget is a hard ceiling: no more than freshDrawMax draws and
    // no longer than freshDrawBudgetMs from the request start.
    const drawOpen = () => freshDraws < drawMax && (drawBudgetMs <= 0 || Date.now() - startedAt < drawBudgetMs);
    const viable = (j) => j < plan.length && (!plan[j].draw || drawOpen());
    const moreFor = (from, exit) => { for (let j = from; j < plan.length; j++) if (plan[j].exit === exit && viable(j)) return true; return false; };
    const anyMore = (from) => { for (let j = from; j < plan.length; j++) if (viable(j)) return true; return false; };

    let quotaOnly = true; // every failure this request was an upstream quota 429
    for (let k = 0; k < plan.length; k++) {
      const { exit, i } = plan[k];
      if (signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
      if (plan[k].draw) {
        if (!drawOpen()) continue; // draw budget spent: skip the remaining draws
        freshDraws++;
      }
      attempts++;
      exit.attempts++;
      exit.lastAt = new Date().toISOString();
      if (!exitsTried.includes(exit.label)) exitsTried.push(exit.label);
      let res;
      try {
        if (plan[k].draw && drawTimeoutMs > 0) {
          const controller = new AbortController();
          const attemptSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
          let timer;
          try {
            res = await new Promise((resolve, reject) => {
              timer = setTimeout(() => {
                const err = new DOMException("upstream did not return headers in time", "TimeoutError");
                controller.abort(err);
                reject(err);
              }, drawTimeoutMs);
              Promise.resolve(send(exit, i, attemptSignal)).then(resolve, reject);
            });
          } finally {
            clearTimeout(timer);
          }
        } else {
          res = await send(exit, i);
        }
      } catch (e) {
        if (signal?.aborted || (!plan[k].draw && e?.name === "AbortError")) throw e;
        exit.transport++;
        quotaOnly = false;
        exit.quota429Streak = 0;
        exit.lastError = redactText(String(e?.message ?? e)).slice(0, 240);
        const moreForExit = moreFor(k + 1, exit);
        const moreOverall = anyMore(k + 1);
        if (!moreForExit) this.cool(exit, this.options.transportCooldownSecs);
        if (!moreOverall) {
          return finish(allOut(exit.lastError || "transport error"), 429, false);
        }
        continue;
      }

      exit.lastStatus = res.status;
      if (is2xx(res.status)) {
        exit.ok++;
        exit.quota429Streak = 0;
        exit.lastOkAt = Date.now();
        exit.cooldownUntil = 0;
        exit.cooling = false;
        exit.selfCheckFails = 0;
        exit.selfCheckAt = 0;
        this.stats.ok++;
        return finish(res, res.status, true);
      }
      if (!RETRYABLE.has(res.status)) {
        exit.other++;
        exit.lastError = `HTTP ${res.status}`;
        return finish(res, res.status, false);
      }

      if (res.status === 429) { exit.quota429++; exit.quota429Streak++; }
      else if (res.status === 403) { exit.forbidden403++; exit.quota429Streak = 0; quotaOnly = false; }
      else { exit.server5xx++; exit.quota429Streak = 0; quotaOnly = false; }
      exit.lastError = `HTTP ${res.status}`;
      const moreForExit = moreFor(k + 1, exit);
      const moreOverall = anyMore(k + 1);
      const ra = retryAfterSeconds(res);
      if (!moreForExit) {
        const base = res.status === 429 ? this.options.cooldownSecs : res.status === 403 ? 60 : 30;
        // A fresh pool has other addresses behind it: give it a short rest,
        // not the upstream's hours-long Retry-After, so a later request can
        // land on a different address.
        this.cool(exit, exit.fresh ? Math.min(ra ?? 60, 60) : (ra ?? base));
      }
      if (!moreOverall) {
        if (quotaOnly && res.status === 429) {
          const cand = await quotaWait();
          if (cand) {
            await cancelBody(res);
            plan.push({ exit: cand.exit, i: 0 });
            continue;
          }
        }
        await cancelBody(res);
        return finish(allOut(exit.lastError || `HTTP ${res.status}`), 429, false);
      }
      await cancelBody(res);
    }
    return finish(allOut("no attempt left"), 429, false);
    } catch (e) {
      if (signal?.aborted || e?.name === "AbortError") {
        this.stats.attempts += attempts;
        this.stats.failed++;
        if (attempts > 1) this.stats.fallbacks++;
        this.last = {
          at: new Date().toISOString(),
          ms: Date.now() - startedAt,
          attempts,
          ok: false,
          status: 0,
          fallback: attempts > 1,
          exits: exitsTried,
          ...(waitedMs ? { waitedMs } : {}),
          ...(quotaWaits ? { waits: quotaWaits } : {}),
          ...(freshDraws ? { draws: freshDraws } : {}),
          error: redactText(e?.message ?? "aborted"),
        };
        onFinish?.(this.last);
      }
      throw e;
    }
  }

  snapshot() {
    const now = Date.now();
    return {
      startedAt: new Date(this.startedAt).toISOString(),
      strategy: this.options.strategy,
      stats: { ...this.stats },
      last: this.last ? { ...this.last, ...(this.last.error ? { error: redactText(this.last.error) } : {}) } : null,
      exits: this.exits.map((e) => ({
        label: redactText(e.label),
        spec: redactSpec(e.spec),
        fresh: e.fresh,
        retries: e.retries,
        attempts: e.attempts,
        ok: e.ok,
        quota429: e.quota429,
        quota429Streak: e.quota429Streak ?? 0,
        lastOkAt: e.lastOkAt ? new Date(e.lastOkAt).toISOString() : null,
        forbidden403: e.forbidden403,
        server5xx: e.server5xx,
        transport: e.transport,
        other: e.other,
        cooldownUntil: e.cooldownUntil > now ? new Date(e.cooldownUntil).toISOString() : null,
        cooling: !!e.cooling,
        selfCheckFails: e.selfCheckFails,
        nextSelfCheckAt: e.selfCheckAt > now ? new Date(e.selfCheckAt).toISOString() : null,
        lastStatus: e.lastStatus,
        lastError: e.lastError == null ? e.lastError : redactText(e.lastError),
        lastAt: e.lastAt,
      })),
    };
  }

  reset() {
    this.cursor = 0;
    this.stats = { total: 0, ok: 0, failed: 0, attempts: 0, fallbacks: 0 };
    this.last = null;
    this.startedAt = Date.now();
    for (const e of this.exits) {
      e.attempts = e.ok = e.quota429 = e.forbidden403 = e.server5xx = e.transport = e.other = 0;
      e.quota429Streak = 0;
      e.lastOkAt = 0;
      e.cooldownUntil = 0;
      e.cooling = false;
      e.selfCheckFails = 0;
      e.selfCheckAt = 0;
      e.lastStatus = e.lastError = e.lastAt = null;
    }
  }
}
