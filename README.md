# magpie-zen-multi-egress

A [Magpie](https://github.com/yetone/magpie) provider plugin for the **OpenCode Zen**
free models with **transparent multi-egress failover** and a **read-only local status UI**.

It keeps the OpenCode 2.2.5 request shape (via
[`@magpie-community/opencode-zen-free-auth`](https://www.npmjs.com/package/@magpie-community/opencode-zen-free-auth))
and, on a 429 / 403 / 5xx / transport failure, retries the same request through the next
egress block. Free quota is counted per egress network block (IPv4 `/32`, IPv6 `/64`), so a
list of distinct exits turns into several free-tier budgets — the caller only sees a 200.

中文简介：OpenCode Zen 免费模型的多出口故障切换插件。保持 OpenCode 2.2.5 请求特征，
429 / 403 / 5xx / 网络失败时自动换下一个出口块重试，不把中间失败暴露给调用方；
附带一个只读本地状态页（默认 `127.0.0.1:14327`）和脱敏/校验加固。

## Features

- **Egress failover** — an ordered `egress` list; each request walks it until one attempt is 2xx.
- **Per-group attempt budget** — `maxAttemptsPerGroup` caps one label group without blocking the next.
- **Self-check** — cooling exits are probed with a 1-token request (`selfCheckMs`); a pass puts the
  exit at the end of its own group. Probe messages carry a nonce, so every probe gets a fresh session.
  A self-check HTTP 429 is an upstream quota answer, not a dead exit: an EPG/UR exit keeps a flat
  `selfCheckSecs` cooldown (never the `selfCheckBackoffSecs` exponential) and a 200 releases it at
  once. Long-term-429 plain exits are probe-throttled by `selfCheckProbeBackoffSecs`.
- **Per-attempt session rotation** — every upstream attempt gets a fresh `ses_`-shaped session id
  (`x-opencode-session` / `-id`, `x-session-affinity`, `x-session-id`), so a 429 does not stick to
  the caller's session (session affinity).
- **Bounded rest** — only a fully exhausted pool returns a 429, with `retry-after` = time to the
  next usable exit (never the last upstream's hours-long window).
- **Bounded quota wait** — when every exit is already cooling at request entry, or a round ends
  with only quota 429s, and a fresh rotating pool is cooling for at most
  `quotaRetryThresholdSecs` (default 45s) inside `quotaRetryBudgetMs` (default 120000ms), the
  same request waits out that short cooldown and retries the pool. Several such waits are
  allowed inside the budget (abortable with the request signal); fixed exits with a quota-429
  streak are deweighted so the wait goes to the fresh pool.
- **Fresh-IP draw budget** — a fresh rotating pool (a `fresh` exit that is not `EPG*`/`UR-*`,
  e.g. `pool-a`) is a new address per TCP connection: a quota 429 or transport error only
  means the address drawn is spent. When it fails that way the same request immediately draws
  again on a new connection (new `ses_`, `keepalive: false`) — no 30s cooldown, no wait — up to
  `freshDrawMax` (default 8, includes the first attempt) consecutive draws within
  `freshDrawBudgetMs` (default 120000ms from the request start). Each draw's wait-to-headers
  timeout is `freshDrawTimeoutMs` (default 30000ms): a hung draw is cut as a transport failure
  and the next draw starts immediately, so a slow pool cannot spend the whole budget on one IP.
  A 200 returns at once; only the last draw cools the exit. After the draw budget is spent the
  quota-wait / all-cooling fallback above still applies. Fixed exits (EPG/direct) keep their
  deweight and are not drawn.
- **Tool-name aliasing** — every agent tool collapses into one OpenCode-shaped `execute` tool
  (the wire shape Zen answers 200). The direct wire mapping (`bash` → `shell`, ...) is an
  opt-in, off by default: Zen's free tier 429s those wire definitions. See "Tool-name aliasing".
- **Tool-call JSON recovery** — tool-carrying requests are buffered and every tool call's argument
  JSON is checked; a conservative repair (bare control characters and invalid backslash escapes
  only) is tried first, and anything still invalid is retried upstream within `toolCallRetryMax`
  (default 3).
- **Read-only status UI** — `magpie.page` + a small `127.0.0.1` HTTP server (`GET` only).
- **Credential-safe** — state file is written atomically with `0600`; labels, specs, errors and
  logs are redacted; options are validated before use.

## Requirements

- Magpie `>= 0.1.1340` and its Bun runtime.
- `@magpie-community/opencode-zen-free-auth` (the protocol implementation this plugin reuses):
  `magpie plugin add @magpie-community/opencode-zen-free-auth`
- Node.js `>= 20` for the unit tests.

## Install

```sh
# from a local checkout / folder
magpie plugin add ./zen-multi-egress
magpie plugin login zen-multi --no-open        # keyless model, no sign-in

# write the config (copy the example, then edit it — see "Configuration")
cp egress.config.example.json egress.config.json
magpie plugin options ./zen-multi-egress "$(cat egress.config.json)"
```

- Provider id: `zen-multi`; display name: `OpenCode Zen Multi-Egress`.
- Gateway model ids look like `zen-multi/<model>` (e.g. `zen-multi/deepseek-v4.1-flash-free`).

## Configuration

Copy [`egress.config.example.json`](./egress.config.example.json) to `egress.config.json`
(gitignored) and pass it with `magpie plugin options`. Every field:

The example ships portable defaults (`freshDrawMax: 8`, `freshDrawBudgetMs: 120000`,
`freshDrawTimeoutMs: 30000`, `toolCallRetryMax: 3`). The maintainer's local rotating-pool
config (gitignored, never committed) overrides them to `freshDrawMax: 12`,
`freshDrawBudgetMs: 150000`, `freshDrawTimeoutMs: 30000`, `maxAttempts: 20`, and
`maxAttemptsPerGroup: 16`.

| key | default | meaning |
|---|---|---|
| `egress` | `["direct"]` | Ordered exit list. A string, or `{ spec, label, fresh, retries }`. `spec` is `direct`, an `http(s)://host:port` proxy URL, or `env` / `env:VAR` (proxy URL read from an environment variable: `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY` — also `MAGPIE_`-prefixed). |
| `strategy` | `"failover"` | `failover`: first healthy exit first; `round-robin`: rotate across healthy exits. |
| `maxAttempts` | `12` | Cap on upstream attempts for one client request. |
| `maxAttemptsPerGroup` | `8` | Cap on attempts per label group (0 = unlimited); after it the next group is tried. |
| `retriesPerExit` | `2` | Default extra attempts for a `fresh` exit; `retries` on an exit overrides it. |
| `cooldownSecs` | `300` | Cooldown for a non-fresh exit after 429 with no `Retry-After`. |
| `transportCooldownSecs` | `20` | Cooldown after a transport error. |
| `selfCheckSecs` | `300` | Cooldown for a cooling exit whose self-check has not passed. |
| `selfCheckMs` | `300000` | Interval between self-check ticks (ms). |
| `selfCheckSample` | `3` | Legacy sampling hint, accepted for compatibility. |
| `selfCheckBackoffSecs` | `[300, 900, 3600]` | Backoff for a failed self-check (EPG / UR groups) when the probe is not an HTTP 429. |
| `selfCheckProbeBackoffSecs` | `[300, 600, 1200, 3600]` | Probe backoff for other exits (e.g. `direct`) that keep failing self-check; grows with the failure count. |
| `selfCheckFastBackoffSecs` | — | Optional faster backoff array (accepted if set). |
| `freshCooldownSecs` | `0` | Short rest for a fresh pool (non-EPG/UR) after an exhausted 429 / transport; `0` = use `selfCheckSecs`. |
| `quotaRetryThresholdSecs` | `45` | Bounded quota wait: a fresh rotating pool (non-EPG/UR) cooling for at most this many seconds is waited out in the same request (at entry while every exit is cooling, or after a round of only quota 429s) and retried. `0` disables the wait. |
| `quotaRetryBudgetMs` | `120000` | Whole-request wall-clock budget from the start: bounded waits only run while their cooldowns fit inside it; several short cooldown cycles may be waited through. |
| `freshDrawMax` | `8` | Fresh rotating pool only (a `fresh` exit not in `EPG*`/`UR-*`): max consecutive new-IP draws on that exit inside one request, counting the first attempt. On a quota 429 or transport error it must be drawn again immediately (new TCP connection, new `ses_`, no cool, no wait). `0` disables the draw budget (legacy `1 + retries` attempts). Range 0–50. |
| `freshDrawBudgetMs` | `120000` | Wall-clock ceiling from the request start for the fresh draw sequence (0 = no time cap; `freshDrawMax` still bounds it). When it is spent the remaining draws are skipped, the exit cools and the old quota-wait fallback takes over. Range 0–600000. |
| `freshDrawTimeoutMs` | `30000` | Wait-to-headers timeout for one fresh rotating-pool draw (fresh non-EPG/UR exit). A timed-out draw counts as a transport failure and the next draw starts at once; it never applies to non-fresh exits. Range 5000–120000. |
| `timeoutMs` | `0` | Header/connect timeout (ms) for non-fresh exits; cleared as soon as response headers arrive, so it never cuts a streaming body. Fresh draws use `freshDrawTimeoutMs` instead. |
| `toolCallRetryMax` | `3` | Bounded retries for a tool-carrying response whose tool-call arguments are still invalid after the conservative repair (0–8): the failed response is discarded and the same request is retried upstream with a fresh `ses_`. 0 = no retry (pass the response through). See "Tool-call JSON validation and retry". |
| `stateFile` | `~/.config/magpie/zen-multi-egress-state.json` | State file path; `false` turns it off. |
| `uiPort` | `14327` | Port of the read-only status UI on `127.0.0.1` (override per user). |
| `zenToolAliasing` | `{ enabled: true, wireToolName: "execute", debug: false, directToolMapping: false }` | Collapse every agent tool into one OpenCode-shaped `execute` tool before the base plugin sees them (Zen's free tier 429s any non-OpenCode tool name); see "Tool-name aliasing". `wireToolName` must be one of OpenCode's own names except `edit` / `read` (those two trip the base plugin's `REFUSED_WITH_PARAMETERS` rename to `fn_<hash>`). `debug` logs one line per aliased request (off by default). `directToolMapping: true` opts into the direct wire names — off by default because Zen answers them with `429 FreeUsageLimitError`. |

### Tool-name aliasing (`zenToolAliasing`)

Zen's free tier only serves OpenCode's own tool names (`edit, glob, grep, question, read, shell,
skill, subagent, webfetch, websearch, write, execute`). Any other tool name — including the
`fn_<sha256前12位>` the base plugin makes of them, and DSH's `edit` / `read` parameter shapes —
gets `429 FreeUsageLimitError`.

With `zenToolAliasing.enabled` (default), every chat-completions request that carries `tools` is
rewritten before the base plugin sees it:

- `tools` becomes a single function named `execute` (parameter `{ tool: enum(<all agent tool
  names>), arguments: object }`), its description listing every agent tool's name, description
  and parameter schema. The base plugin's own 5 `Not available` core placeholders (`edit, glob,
  grep, read, shell`) are added beside it, all OpenCode names.
- historical `assistant.tool_calls` (and `tool_choice` / `function_call`) are wrapped as
  `execute { tool: <original name>, arguments: <original arguments> }`; `tool_call_id` and the
  `tool` result messages are untouched.
- the upstream response is unwrapped: each `execute` call becomes the agent's original name and
  arguments, in JSON and in SSE (`data:` events, including fragments split across chunks).
  Tool-call-free responses, non-2xx responses and errors pass through untouched.
- requests without `tools` are not rewritten (no behavioural change).

`directToolMapping: true` (default **false**) opts into the direct wire mapping: the 11 common
DSH tools go straight to an OpenCode name — `bash` → `shell` (parameters unchanged), `write` →
`write`, `glob` → `glob`, `grep` → `grep`, `skill` → `skill`, `subagent` → `subagent`,
`web_search` → `websearch`, `web_fetch` → `webfetch`, `ask_user_question` → `question`,
`read` → `read` (`file_path` → `path`), `edit` → `edit` (`old_string` → `old_text`,
`new_string` → `new_text`) — and the rest stay in `execute`. It is off because Zen's free tier
answers those direct wire definitions with `429 FreeUsageLimitError`: a same-minute A/B on
2026-12-30 (tools=[terminal] → execute → 200 vs tools=[bash] → shell → 429) switched the default
back to the single `execute` + the base plugin's 5 placeholders.

`debug: true` logs `zen-multi: aliased N agent tool(s): D direct, W wrapped -> execute` per
request; off by default.

### Tool-call JSON validation and retry (`toolCallRetryMax`)

A request that carries tools (i.e. one that was aliased) is **buffered**: the plugin reads the
whole response (the complete SSE stream or the JSON body) before handing it to DSH, so it can
`JSON.parse` every tool call's argument string (and check an `execute` wrapper is an object with
`tool`/`arguments`). A request without tools is not buffered — its response stays a streaming
pass-through exactly as before.

- Before retrying, a conservative repair is attempted on each tool call's argument JSON:
  (i) bare control characters inside strings are escaped by JSON rules (`\n`, `\r`, `\t`, …),
  and (ii) an invalid backslash escape is doubled so the literal backslash is kept (`\*` →
  `\\*`, `\'` → `\\'`; an invalid `\u` escape is handled the same way). Valid JSON is not
  touched, `\'` is not special-cased, and the repaired text must `JSON.parse` and still pass
  the strict `execute` shape check before it can be delivered: `tool` must be a non-empty
  string and `arguments` must be a non-array object. A missing `arguments` field, or one that
  is a string, `null`, number or array, is invalid.
- If the repair fails (e.g. the 19-character `{"tool": "bash">\n` sample, or a raw newline
  mixed with unescaped XML quotes), the response is discarded — nothing from the failed
  attempt reaches DSH — and the same request is retried upstream with a fresh `ses_`
  (the normal pool egress/429 logic runs again). `toolCallRetryMax` (default 3, range 0–8) is
  the retry budget; total tool-level attempts are at most `1 + toolCallRetryMax`.
- Only the successful attempt's full response (including its `finish_reason`/`usage`) is
  delivered. If the budget is exhausted the last response is handed through unchanged — the
  same error behaviour DSH saw before (no fake success); `toolMalformed` counts it.
- A mid-reply read error (`ECONNRESET` / premature stream end) during the buffered read uses
  the same budget.
- A non-2xx response (429/5xx/…) is returned untouched (existing semantics), never treated as
  a tool-call JSON failure. The read honours the request `AbortSignal` (a downstream cancel
  stops the read).
- The state file gets `toolRetries`, `toolMalformed`, `toolRepairs` and `lastToolRetry`
  (`{at, attempt, reason, outcome}`), and warn logs say
  `zen-multi: tool-call JSON invalid (attempt N, invalidCalls=K, reason=syntax)` /
  `zen-multi: retrying upstream for tool-call JSON (retry N/M, reason=invalid_json)` /
  `... retry succeeded after N attempt(s)` / `... still invalid after N attempt(s); handing the
  last response through`. They never include the argument text or a token.

### Egress fields

| field | meaning |
|---|---|
| `spec` | `direct` (no proxy), `http(s)://user:pass@host:port` (HTTP CONNECT proxy), `env` / `env:VAR` (resolve from the environment; `env` is resolved to `<label>-A`, `<label>-B`, ... in sorted address order and re-resolved per attempt). |
| `label` | Non-empty, unique name. Also decides the group (below). |
| `fresh` | `true` when a new TCP connection rotates the exit IP; forces `keepalive: false`. Default: true for proxies, false for `direct`. |
| `retries` | Extra attempts for this exit after a retryable failure (integer 0–50). |

### Label group semantics (`EPG*` / `UR-*`)

`label` is not only a display name. Two prefixes form special groups:

- **`EPG*`** — "EPG-like" exits (e.g. `EPG-SG`). After a failed self-check the cooldown backs off
  (`selfCheckBackoffSecs`, 5 → 15 → 60 min) — unless the probe was an HTTP 429, which is an upstream
  quota answer: then the cooldown stays flat at `selfCheckSecs`. A passing self-check returns the
  exit to the **end of its own group**, not the end of the list.
- **`UR-*`** — "UR-like" exits (e.g. `UR-1-2-3-4`), same backoff/release rules as `EPG*`.
- **anything else** — plain exits (e.g. `pool-a`, `direct`). These are *not* subject to the
  self-check backoff and can use the short `freshCooldownSecs` rest; a persistent failure is
  probe-throttled by `selfCheckProbeBackoffSecs` instead of being probed on every tick.

Keep these prefixes if you rely on that behaviour. Example order:
`pool-a → EPG-SG (env → EPG-SG-A, EPG-SG-B) → direct`.

## Status UI (read-only)

`package.json` declares `magpie.page` with a local service on **`127.0.0.1:14327`** (option
`uiPort`). Opening the plugin page in Magpie's sidebar redirects to the local status page; you can
also open `http://127.0.0.1:14327/` directly.

- `GET /` — the page (`ui/index.html` + `ui/app.js` + `ui/style.css` + `ui/icon.svg`, all local
  files, no CDN).
- `GET /api/status` — JSON read from `~/.config/magpie/zen-multi-egress-state.json` plus a
  redacted summary of the options: plugin/version, `status`, `config` (strategy, maxAttempts,
  cooldownSecs, selfCheckMs, freshCooldownSecs, quotaRetryThresholdSecs, quotaRetryBudgetMs,
  freshDrawMax, freshDrawBudgetMs, toolCallRetryMax, zenToolAliasing, exit labels), `stats`
  (total/ok/failed/attempts/fallbacks), `last`
  (status/ms/attempts/exits/waitedMs/waits/draws), and the exit table
  (label, redacted spec, fresh/retries, attempts, ok, quota429, quota429Streak, lastOkAt,
  forbidden403, server5xx, transport, other, cooling, cooldownUntil, selfCheckFails, lastStatus,
  redacted lastError, lastAt).

It is **read-only**: only `GET` / `HEAD` are implemented (anything else is `405`), no config
change, no reset, no command or proxy route. Responses carry
`Content-Security-Policy` (`default-src 'none'; script-src 'self'; style-src 'self'; ...`),
`X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, and CORS only for
`localhost` / `127.0.0.1` origins (or the sandboxed page's `null` origin). It binds `127.0.0.1`
only. A busy port is logged and skipped — it never fails plugin startup.

## Security

- **State file** written through a `0600` sibling temp file + `rename` (and `chmod`), so a reader
  never sees a half-written file. Existing files are re-`chmod`ed to `0600`.
- **Redaction** (`lib/egress.mjs`: `redactSpec` / `redactText`) covers URL userinfo, query and
  fragment secrets (`token`, `key`, `signature`, `password`, ...), `Bearer` tokens, `sk-*`,
  `ghp_*` / `github_pat_*`, and long token subdomains (URnetwork-style). Snapshots, `lastError`,
  plugin logs and the UI/API output all go through it.
- **Validation** (`validateOptions`): `egress` must be an array of `direct` / `env[:VAR]` / http(s)
  URLs with non-empty unique labels, boolean `fresh`, integer `retries`, and numeric options within
  range. Error messages name the exit by index and never echo a raw spec (it can contain a
  credential).
- Never commit a real `egress.config.json`, state file, logs or backups: `.gitignore` excludes them.

See [SECURITY.md](./SECURITY.md) for how to report a problem.

## Tests

```sh
npm run check          # node --check on every source file
npm test               # node --test test/unit.test.mjs   (97 tests, no network)
# optional live acceptance (needs a real egress.config.json and a running Magpie gateway):
bun test/acceptance.mjs
```

`test/acceptance.mjs` reads `egress.config.json` from the plugin folder, talks to the configured
egress through a small number of real requests, and checks the Magpie gateway when reachable
(`MAGPIE_GATEWAY_URL`, default `http://127.0.0.1:3425`). Reports go to the plugin folder
(`ZEN_MULTI_REPORT_DIR` to change). It is not run in CI.

## Behaviour notes

- Retryable statuses: `429`, `403`, `408`, `5xx`, transport errors. `400/404/401` return at once.
- A 429 cools the exit: non-fresh uses `Retry-After` (else `cooldownSecs`); a fresh exit gets a
  short rest (capped); 403 60s; 5xx 30s; transport `transportCooldownSecs`; success clears it.
- A fresh rotating pool (`fresh` non-EPG/UR) failing with quota 429 or a transport error draws
  again at once (new TCP/`ses_`, no wait) while the `freshDrawMax`/`freshDrawBudgetMs` budget
  lasts; only the last draw of the sequence cools it.
- All exits cooling → if a fresh rotating pool's cooldown fits `quotaRetryThresholdSecs` and
  `quotaRetryBudgetMs`, wait for it and retry; otherwise an immediate 429 without dialing upstream.
- A round of only quota 429s with a fresh rotating pool cooling ≤ `quotaRetryThresholdSecs` → wait
  out that short cooldown (inside `quotaRetryBudgetMs`) and retry; several short cycles may be
  waited through until success or budget exhaustion, and the wait aborts with the request signal.
  If nothing fits the threshold/budget the original 429 (with its correct `retry-after`) is
  returned at once. A fixed exit with `quota429Streak >= 2` and no served success is deweighted
  to one attempt.
- Intermediate 429s are absorbed inside the plugin; only a fully exhausted pool returns a 429
  (`all egresses exhausted`, with a bounded `retry-after`).
- `timeoutMs` limits only until response headers; streaming bodies are not cut.

## Rollback

```sh
magpie plugin off ./zen-multi-egress    # disable
magpie plugin on  ./zen-multi-egress    # enable again
magpie plugin rm  ./zen-multi-egress    # remove
```

The community `opencode-zen-free` provider is left untouched and keeps working alongside.

## License

[MIT](./LICENSE) © 2026 qq4756283
