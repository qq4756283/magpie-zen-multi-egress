// Egress policy for the OpenCode Zen multi-egress provider.
// No network: run(send) takes the transport as an argument so the
// rotation/cooldown rules can be tested without Bun or opencode.ai.

import fs from "node:fs";

const RETRYABLE = new Set([403, 408, 429, 500, 502, 503, 504]);

/** A cooled exit returns to the END of its own group (EPG block, UR block),
 *  not the end of the whole list (2026-12-27 user rule). */
const groupOf = (label) => (/^EPG/i.test(label) ? "EPG" : /^UR-/i.test(label) ? "UR" : String(label ?? ""));

const is2xx = (status) => status >= 200 && status < 300;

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
  timeoutMs: [0, 600000],
  uiPort: [1, 65535],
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
  if (options.stateFile !== undefined && options.stateFile !== false && (typeof options.stateFile !== "string" || !options.stateFile)) {
    errors.push("stateFile must be false or a non-empty path");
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
      freshCooldownSecs: 0,       // fresh pool (non-EPG/UR): rest after an exhausted 429/transport; 0 = selfCheckSecs
      ...options,
    };
    this.exits = normalizeExits(egress).map((e, index) => ({
      ...e,
      index,
      retries: e.retries ?? this.options.retriesPerExit,
      attempts: 0,
      ok: 0,
      quota429: 0,
      forbidden403: 0,
      server5xx: 0,
      transport: 0,
      other: 0,
      cooldownUntil: 0,
      cooling: false,
      selfCheckFails: 0,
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
    if (!exit.cooling) exit.selfCheckFails = 0;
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

  /** self-check failed: keep cooling and back off 5 -> 15 -> 60 min (capped).
   *  A fresh short-rest pool is left alone: its cooldown came from cool() and
   *  already ends after freshCooldownSecs, so the next request can retry it.
   *  Extending it here on every self-check fail would lock the pool out. */
  noteSelfCheckFail(exit, now = Date.now()) {
    exit.selfCheckFails = (exit.selfCheckFails || 0) + 1;
    const g = groupOf(exit.label);
    if (g !== "EPG" && g !== "UR") return exit.selfCheckFails;
    const b = this.options.selfCheckBackoffSecs?.length ? this.options.selfCheckBackoffSecs : [300];
    const wait = b[Math.min(exit.selfCheckFails, b.length - 1)];
    exit.cooldownUntil = Math.max(exit.cooldownUntil, now + wait * 1000);
    return exit.selfCheckFails;
  }

  /** Seconds until the pool can try again: 0 when an exit is healthy now, else
   *  the soonest cooldown end. This is the ONLY rest a caller may apply. */
  nextAvailableIn(now = Date.now()) {
    if (this.exits.some((e) => !e.cooling || e.cooldownUntil <= now)) return 0;
    const next = Math.min(...this.exits.map((e) => e.cooldownUntil));
    return Math.max(1, Math.ceil((next - now) / 1000));
  }

  async run(send, { signal, onFinish } = {}) {
    const startedAt = Date.now();
    this.stats.total++;
    let attempts = 0;
    const exitsTried = [];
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
        ...(error ? { error } : {}),
      };
      onFinish?.(this.last);
      return res;
    };

    try {
    // "The whole pool is out" is the only time a 429 (and so Magpie's
    // provider-wide rest) is allowed out. Its Retry-After is the pool's own
    // next-available time, never the last upstream 429's window.
    const allOut = (detail) => {
      const wait = Math.max(1, this.nextAvailableIn());
      const next = new Date(Date.now() + wait * 1000).toISOString();
      return errorResponse(429, `all egresses exhausted: Free usage limit reached; last ${detail}; next retry after ${next}`, wait);
    };

    const order = this.ordered(startedAt);
    if (!order.length) {
      const next = Math.min(...this.exits.map((e) => e.cooldownUntil));
      return finish(
        errorResponse(429, `all egresses are cooling down: Free usage limit reached; next retry after ${new Date(next).toISOString()}`, Math.max(1, this.nextAvailableIn(startedAt))),
        429, false,
      );
    }

    // Plan every attempt up front: the decision "is there another attempt
    // after this one?" is then a simple index check, and a response body is
    // cancelled only when it will be replaced.
    const plan = [];
    const groupUsed = new Map();
    const perGroup = this.options.maxAttemptsPerGroup > 0 ? this.options.maxAttemptsPerGroup : Infinity;
    for (const exit of order) {
      const g = groupOf(exit.label);
      let left = perGroup - (groupUsed.get(g) || 0);
      if (left <= 0) continue; // group budget spent: jump to the next group (2026-12-27)
      const tries = exit.fresh ? 1 + exit.retries : 1;
      for (let i = 0; i < tries && left > 0; i++) {
        plan.push({ exit, i });
        groupUsed.set(g, (groupUsed.get(g) || 0) + 1);
        left--;
      }
    }
    if (this.options.maxAttempts > 0 && plan.length > this.options.maxAttempts) {
      plan.length = this.options.maxAttempts;
    }

    for (let k = 0; k < plan.length; k++) {
      const { exit, i } = plan[k];
      if (signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
      attempts++;
      exit.attempts++;
      exit.lastAt = new Date().toISOString();
      if (!exitsTried.includes(exit.label)) exitsTried.push(exit.label);
      const moreForExit = plan[k + 1]?.exit === exit;
      const moreOverall = k + 1 < plan.length;
      let res;
      try {
        res = await send(exit, i);
      } catch (e) {
        if (signal?.aborted || e?.name === "AbortError") throw e;
        exit.transport++;
        exit.lastError = redactText(String(e?.message ?? e)).slice(0, 240);
        if (!moreForExit) this.cool(exit, this.options.transportCooldownSecs);
        if (!moreOverall) {
          return finish(allOut(exit.lastError || "transport error"), 429, false);
        }
        continue;
      }

      exit.lastStatus = res.status;
      if (is2xx(res.status)) {
        exit.ok++;
        exit.cooldownUntil = 0;
        exit.cooling = false;
        exit.selfCheckFails = 0;
        this.stats.ok++;
        return finish(res, res.status, true);
      }
      if (!RETRYABLE.has(res.status)) {
        exit.other++;
        exit.lastError = `HTTP ${res.status}`;
        return finish(res, res.status, false);
      }

      if (res.status === 429) exit.quota429++;
      else if (res.status === 403) exit.forbidden403++;
      else exit.server5xx++;
      exit.lastError = `HTTP ${res.status}`;
      const ra = retryAfterSeconds(res);
      if (!moreForExit) {
        const base = res.status === 429 ? this.options.cooldownSecs : res.status === 403 ? 60 : 30;
        // A fresh pool has other addresses behind it: give it a short rest,
        // not the upstream's hours-long Retry-After, so a later request can
        // land on a different address.
        this.cool(exit, exit.fresh ? Math.min(ra ?? 60, 60) : (ra ?? base));
      }
      if (!moreOverall) return finish(allOut(exit.lastError || `HTTP ${res.status}`), 429, false);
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
        forbidden403: e.forbidden403,
        server5xx: e.server5xx,
        transport: e.transport,
        other: e.other,
        cooldownUntil: e.cooldownUntil > now ? new Date(e.cooldownUntil).toISOString() : null,
        cooling: !!e.cooling,
        selfCheckFails: e.selfCheckFails,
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
      e.cooldownUntil = 0;
      e.cooling = false;
      e.selfCheckFails = 0;
      e.lastStatus = e.lastError = e.lastAt = null;
    }
  }
}
