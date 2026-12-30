// Read-only local status page/API for zen-multi-egress.
//
// Binds 127.0.0.1 only. GET /       → the page (ui/index.html)
//                    GET /api/status → JSON from the state file + options
// No write route, no config change, no proxy/command endpoint. Every label,
// spec and error is redacted before it leaves this module.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactSpec, redactText } from "./lib/egress.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(HERE, "ui");

export const DEFAULT_UI_PORT = 14327;
export const DEFAULT_UI_HOST = "127.0.0.1";

const PKG = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(HERE, "package.json"), "utf8")); } catch { return {}; }
})();

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

// Only these files are served; no path from the request ever touches the disk.
const ASSETS = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/icon.svg": ["icon.svg", "image/svg+xml"],
};

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function sanitizeExit(e = {}) {
  return {
    label: e.label == null ? "" : redactText(String(e.label)),
    spec: e.spec == null ? null : redactSpec(String(e.spec)),
    fresh: !!e.fresh,
    retries: num(e.retries),
    attempts: num(e.attempts),
    ok: num(e.ok),
    quota429: num(e.quota429),
    quota429Streak: num(e.quota429Streak),
    lastOkAt: e.lastOkAt ?? null,
    forbidden403: num(e.forbidden403),
    server5xx: num(e.server5xx),
    transport: num(e.transport),
    other: num(e.other),
    cooling: !!e.cooling,
    cooldownUntil: e.cooldownUntil ?? null,
    selfCheckFails: num(e.selfCheckFails),
    nextSelfCheckAt: e.nextSelfCheckAt ?? null,
    lastStatus: e.lastStatus ?? null,
    lastError: e.lastError == null ? null : redactText(String(e.lastError)),
    lastAt: e.lastAt ?? null,
  };
}

/** The payload of GET /api/status: config summary from options (never a raw
 *  spec), stats/last/exits from the state file. Everything is redacted. */
export function buildStatus({ statePath = null, options = {}, now = Date.now() } = {}) {
  const cfg = options && typeof options === "object" ? options : {};
  const egress = Array.isArray(cfg.egress) ? cfg.egress : [];

  let state = null;
  let stateError = null;
  if (statePath) {
    try { state = JSON.parse(fs.readFileSync(statePath, "utf8")); }
    catch (e) { if (e?.code !== "ENOENT") stateError = "state file is not readable JSON"; }
  }

  const exits = Array.isArray(state?.exits) ? state.exits.map(sanitizeExit) : [];
  let status = "no-state";
  if (state) status = state.last?.ok === false || exits.some((e) => e.cooling) ? "degraded" : "ok";

  return {
    plugin: { id: "zen-multi", name: "OpenCode Zen Multi-Egress", version: PKG.version ?? null },
    generatedAt: new Date(now).toISOString(),
    readOnly: true,
    status,
    config: {
      strategy: cfg.strategy ?? "failover",
      maxAttempts: cfg.maxAttempts ?? null,
      maxAttemptsPerGroup: cfg.maxAttemptsPerGroup ?? null,
      cooldownSecs: cfg.cooldownSecs ?? null,
      selfCheckMs: cfg.selfCheckMs ?? null,
      selfCheckSecs: cfg.selfCheckSecs ?? null,
      freshCooldownSecs: cfg.freshCooldownSecs ?? null,
      quotaRetryThresholdSecs: cfg.quotaRetryThresholdSecs ?? null,
      quotaRetryBudgetMs: cfg.quotaRetryBudgetMs ?? null,
      freshDrawMax: cfg.freshDrawMax ?? null,
      freshDrawBudgetMs: cfg.freshDrawBudgetMs ?? null,
      freshDrawTimeoutMs: cfg.freshDrawTimeoutMs ?? null,
      toolCallRetryMax: cfg.toolCallRetryMax ?? null,
      zenToolAliasing: cfg.zenToolAliasing ?? null,
      timeoutMs: cfg.timeoutMs ?? null,
      exits: egress.map((raw) => {
        const e = raw && typeof raw === "object" ? raw : { spec: raw };
        return {
          label: redactText(String(e.label ?? e.name ?? "")),
          fresh: e.fresh === undefined ? undefined : !!e.fresh,
          retries: e.retries ?? null,
        };
      }),
    },
    state: {
      file: statePath ? path.basename(statePath) : null,
      available: !!state,
      error: stateError,
      startedAt: state?.startedAt ?? null,
    },
    stats: state?.stats
      ? { total: num(state.stats.total), ok: num(state.stats.ok), failed: num(state.stats.failed), attempts: num(state.stats.attempts), fallbacks: num(state.stats.fallbacks) }
      : null,
    toolResilience: state
      ? {
          toolRetries: num(state.toolRetries),
          toolMalformed: num(state.toolMalformed),
          toolRepairs: num(state.toolRepairs),
          lastToolRetry: state.lastToolRetry ?? null,
        }
      : null,
    last: state?.last
      ? {
          at: state.last.at ?? null,
          ms: num(state.last.ms),
          attempts: num(state.last.attempts),
          ok: !!state.last.ok,
          status: state.last.status ?? null,
          fallback: !!state.last.fallback,
          exits: Array.isArray(state.last.exits) ? state.last.exits.map((x) => redactText(String(x))) : [],
          waitedMs: num(state.last.waitedMs),
          waits: num(state.last.waits),
          error: state.last.error == null ? null : redactText(String(state.last.error)),
        }
      : null,
    exits,
  };
}

function corsOrigin(req) {
  const o = req.headers?.origin;
  if (o === "null") return "null";
  if (typeof o === "string" && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(o)) return o;
  return "";
}

export function createUiServer({ statePath = null, options = {} } = {}) {
  return http.createServer((req, res) => {
    const method = String(req.method || "GET").toUpperCase();
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    const origin = corsOrigin(req);
    const headers = {
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": CSP,
      Vary: "Origin",
      ...(origin ? { "Access-Control-Allow-Origin": origin } : {}),
    };
    if (method === "OPTIONS") {
      res.writeHead(204, { ...headers, Allow: "GET, HEAD", "Access-Control-Allow-Methods": "GET, HEAD", "Access-Control-Allow-Headers": "Content-Type" });
      res.end();
      return;
    }
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, { ...headers, "Content-Type": "text/plain; charset=utf-8", Allow: "GET, HEAD" });
      res.end("method not allowed\n");
      return;
    }
    if (pathname === "/api/status") {
      res.writeHead(200, { ...headers, "Content-Type": "application/json; charset=utf-8" });
      res.end(method === "HEAD" ? undefined : JSON.stringify(buildStatus({ statePath, options })));
      return;
    }
    const asset = ASSETS[pathname];
    if (asset) {
      try {
        const body = fs.readFileSync(path.join(UI_DIR, asset[0]));
        res.writeHead(200, { ...headers, "Content-Type": asset[1] });
        res.end(method === "HEAD" ? undefined : body);
      } catch {
        res.writeHead(500, { ...headers, "Content-Type": "text/plain; charset=utf-8" });
        res.end("asset missing\n");
      }
      return;
    }
    res.writeHead(404, { ...headers, "Content-Type": "text/plain; charset=utf-8" });
    res.end("not found\n");
  });
}

/** Start the read-only status server. With silentOnBusy a taken port is a
 *  quiet no-op (reused: true) instead of an error that could fail the plugin. */
export async function startUiServer({
  port = DEFAULT_UI_PORT,
  host = DEFAULT_UI_HOST,
  statePath = null,
  options = {},
  silentOnBusy = false,
} = {}) {
  const server = createUiServer({ statePath, options });
  let reused = false;
  await new Promise((resolve, reject) => {
    const onError = (err) => {
      if (err?.code === "EADDRINUSE" && silentOnBusy) { reused = true; resolve(); return; }
      reject(err);
    };
    server.once("error", onError);
    server.listen(port, host, () => { server.off("error", onError); resolve(); });
  });
  if (reused) {
    try { server.close(); } catch {}
    return { server: null, host, port, reused: true };
  }
  return { server, host, port: server.address()?.port ?? port, reused: false };
}
