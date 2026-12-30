# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project uses
[Semantic Versioning](https://semver.org/).

## [0.3.3] — 2026-12-30

### Added

- `freshDrawTimeoutMs` (default `30000`, range 5000–120000) bounds each fresh rotating-pool
  draw's wait for response headers. A timeout counts as transport failure and immediately draws
  again; non-fresh exits continue to use `timeoutMs`.
- Conservative tool-argument JSON repair before retry: bare control characters in strings are
  escaped and invalid backslash escapes are doubled; repaired input must parse and pass the
  strict `execute` shape check (`tool` a non-empty string, `arguments` a non-array object).
  Unrepairable input still retries and, on exhaustion, passes through unchanged without a false
  success.
- Strict `execute` shape validation: a missing `arguments` field, or `arguments` that is a
  string, `null`, number or array, is invalid (not just non-JSON). Invalid tool calls are
  retried within `toolCallRetryMax`; the last response is passed through unchanged on exhaustion.
- Unit coverage increased from 89 to 97 tests, including fresh draw timeout/abort and JSON repair.

### Changed

- `freshDrawBudgetMs` default increased from 60000 to 120000; `toolCallRetryMax` default increased
  from 2 to 3 (validation range 0–8).
- Local configuration now uses `freshDrawMax: 12`, `freshDrawBudgetMs: 150000`,
  `freshDrawTimeoutMs: 30000`, `maxAttemptsPerGroup: 16`, and `maxAttempts: 20`.
- Example config matches code defaults: `freshDrawMax: 8`, `freshDrawBudgetMs: 120000`,
  `freshDrawTimeoutMs: 30000`, and `toolCallRetryMax: 3`.

### Boundaries

- Valid JSON is not rewritten. Repair is limited to literal control characters inside strings and
  invalid backslash escapes; it does not repair malformed JSON structure or unescaped quotes.
  Failed repair/shape validation retries within the finite budget and ultimately preserves the
  original last response.

## [0.3.2] — 2026-12-30

### Added

- `freshDrawMax` (default `8`, `validateOptions` accepts 0–50) and `freshDrawBudgetMs`
  (default `60000`, accepts 0–600000): the fresh rotating-pool draw budget. A fresh exit that
  is not `EPG*`/`UR-*` (e.g. `pool-a`) is a new IP per TCP connection, so a quota 429 or
  a transport error now retries the same exit in the same request immediately — new TCP
  connection, fresh `ses_`, `keepalive: false`, no cooldown and no wait — up to `freshDrawMax`
  consecutive draws inside `freshDrawBudgetMs` from the request start. A 200 returns at once;
  only the last draw of the sequence cools the exit. `freshDrawMax: 0` disables the draw
  budget (legacy `1 + retries` attempts).
- The state `last` object now carries `draws` (how many attempts were fresh draws), and the
  status UI/config summary shows `freshDrawMax` / `freshDrawBudgetMs`.
- Unit tests for the 7×429 → 8th-draw 200 path (8 attempts, no wait, no cool, a fresh `ses_`
  per attempt), the transport-error draw, the exhausted-budget 429 + next-retry, the
  wall-clock budget, AbortSignal, fixed-exit deweighting and the post-draw quota-wait fallback
  (89 tests total).

### Changed

- Plan generation gives a fresh rotating exit up to `freshDrawMax` tries (instead of
  `1 + retries`), so the draw budget is not cut by `maxAttemptsPerGroup`/`maxAttempts`; the
  local config raises `maxAttemptsPerGroup` 8 → 12 and sets `freshDrawMax: 10`,
  `freshDrawBudgetMs: 90000` for the local rotating-pool setup.
- After the draw budget is spent, the existing `quotaRetryThresholdSecs` / `quotaRetryBudgetMs`
  bounded wait, all-cooling entry wait and multi-round wait still apply as the fallback, and a
  fixed exit with a quota-429 streak is still deweighted to one attempt. No 0.3.1 behaviour
  changes: single `execute` wire (directToolMapping false), tool-call JSON guard/retry, state
  0600, redaction, read-only UI on 127.0.0.1:14327, validateOptions, per-attempt `ses_`.
- `package.json` version `0.3.2`; README and example config updated for the new defaults.

## [0.3.1] — 2026-12-30

### Added

- `toolCallRetryMax` (default `2`, `validateOptions` accepts 0–5): a tool-carrying response whose
  tool-call arguments are not valid JSON is discarded and the same request is retried upstream
  with a fresh `ses_` within this budget; only the successful attempt is delivered, and an
  exhausted budget hands the last response through (same error semantics, no fake success).
  A mid-reply read error (ECONNRESET / premature end) uses the same budget.
- Tool-carrying responses are buffered (whole SSE stream or JSON body) so every tool call's
  argument JSON can be `JSON.parse`d and an `execute` wrapper checked; requests without tools
  keep their streaming pass-through. The read honours the request `AbortSignal`.
- Opt-in direct tool mapping (`directToolMapping: true`, default false; deprecated — see
  "Deprecated"): `bash` → `shell` (params unchanged), `write` → `write`, `glob` → `glob`,
  `grep` → `grep`, `skill` → `skill`, `subagent` → `subagent`, `web_search` → `websearch`,
  `web_fetch` → `webfetch`, `ask_user_question` → `question`, `read` → `read`
  (`file_path` → `path`), `edit` → `edit` (`old_string` → `old_text`,
  `new_string` → `new_text`). The rest still collapses into `execute`, whose catalogue lists
  only those remaining tools. History `tool_calls`, `tool_choice`, responses (JSON and SSE,
  including fragmented arguments) map names and parameter names both ways.
- `toolRetries`, `toolMalformed`, `lastToolRetry` in the state file and the status API
  (`toolResilience`), plus warn logs for invalid tool JSON / retry / recovery / exhaustion
  (counts only — never the argument text or a token).
- Unit tests for the default 51-tool rewrite (one `execute`; catalog/enum all 51; history
  `tool_calls` wrapped; default-wire + guard retry), the direct mapping behind
  `directToolMapping: true` (51 DSH tools wire-name check, param renames, JSON and SSE
  round-trips), `inspectToolResponse` on the three real malformed JSON classes, guard retry
  success/exhaustion, 429/5xx pass-through, mid-stream error retry, AbortSignal, and
  `toolCallRetryMax` validation (81 tests total).

### Changed

- Default tool aliasing is back to the single `execute` wire tool: `zenToolAliasing.directToolMapping`
  now defaults to `false` (opt-in). Zen's free tier answers the direct wire definitions
  (`bash` → `shell`, ...) with `429 FreeUsageLimitError` — a same-minute A/B on 2026-12-30
  (tools=[terminal] → execute → 200 vs tools=[bash] → shell → 429) and the all-429 51-tool
  requests since the 21:38Z reload confirmed it. Default is again `[execute]` + the base
  plugin's 5 `Not available` core placeholders, the wire shape proven to answer 200. The direct
  map (`DIRECT_TOOL_MAP`) is kept behind `directToolMapping` (validated by `validateOptions`,
  documented in README).
- Quota-429 bounded wait, all-cooling entry wait, multi-round waits and quota-429 deweighting
  were added in 0.3.0 and are unchanged in 0.3.1 (see [0.3.0]).
- `package.json` version `0.3.1`; README and example config updated for the new defaults.

### Deprecated

- Direct tool mapping (`zenToolAliasing.directToolMapping`) — rejected by Zen's free tier with
  `429 FreeUsageLimitError`; off by default, kept only for reference.

### Fixed

- DSH `MALFORMED_RESPONSE` (`Tool call "execute": Unterminated string / Expected ',' or '}' /
  Invalid \escape`) caused by the model emitting broken nested JSON for the single `execute`
  wrapper: invalid tool-call argument JSON is now detected and retried upstream instead of
  reaching DSH.

## [0.3.0] — 2026-12-29

### Added

- `quotaRetryThresholdSecs` (default `45`) and `quotaRetryBudgetMs` (default `120000`): a bounded
  wait-retry for quota 429s. When every exit is already cooling at request entry, or a round ends
  with every attempt a quota 429, and a fresh rotating pool is cooling within the threshold and
  inside the request budget, the same request waits out that short cooldown and retries the pool
  (success → 200). Several such waits are allowed inside the budget; otherwise the original 429
  with its correct next-retry is returned immediately.
- Quota-429 deweight: a fixed (non-rotating) exit with `quota429Streak >= 2` and no served
  success is deweighted to one attempt, so the retry budget goes to the fresh pool.
- `selfCheckProbeBackoffSecs` (default `[300, 600, 1200, 3600]`, validated by `validateOptions`):
  probe throttle for plain exits that keep failing self-check; it grows with the failure count.
- `zenToolAliasing` option (default `{ enabled: true, wireToolName: "execute", debug: false }`):
  OpenCode Zen's free tier 429s any tool name that is not one of OpenCode's own. Every
  chat-completions request that carries `tools` is rewritten before the base plugin sees it:
  all agent tools collapse into one `execute` tool (`{ tool: enum(...), arguments: object }`,
  catalogue in its description), historical `assistant.tool_calls` are wrapped the same way, and
  the response's `execute` calls are unwrapped back to the agent's original tool name and
  arguments (JSON and SSE). Requests without tools are unchanged.
- `lib/tool-aliasing.mjs` (`rewriteToolRequest`, `unwrapToolResponse`, `unwrapToolCalls`,
  `resolveToolAliasing`, `DEFAULT_TOOL_ALIASING`) with unit tests for request rewrite, response
  rewrite, SSE split chunks, error pass-through and option validation.
- `validateOptions` checks `zenToolAliasing` (object; `enabled`/`debug` boolean; `wireToolName`
  one of OpenCode's names except the refused `edit` / `read` shapes); README section and example
  config entry.
- `nextSelfCheckAt` in the state snapshot and the status API exit table.
- Unit tests: all-cooling entry wait → 200; multi-round waits → 200; budget exhaustion → 429;
  AbortSignal cancel; quota-429 cooldown cap; probe throttle; failover budget; quota-recovery
  simulation; tool aliasing; plus the earlier bounded-wait cases (66 tests total).

### Fixed

- A quota 429 is no longer treated as an egress fault. A self-check HTTP 429 (upstream
  "Free usage limit reached") keeps an EPG/UR exit on a flat `selfCheckSecs` cooldown instead of
  the 300 → 900 → 3600 s exponential (`selfCheckBackoffSecs`) that locked exits out for an hour.
  Non-429 self-check failures keep the old backoff.
- Long-term-429 plain exits (e.g. `direct`) are self-check probe-throttled: `selfCheckProbeBackoffSecs`
  (grows per failure) bounds how often they are probed instead of once per `selfCheckMs` tick.
- Failover budget: a 429/transport exit no longer burns its 5 attempts before the EPG group is
  tried (exit `retries` 4 → 1, so EPG is reached by attempt 3).
- An all-cooling entry no longer returns an immediate 2ms 429 when a fresh pool is about to come
  off its short cooldown; the request waits for it.
- A single request can now cross multiple ≤threshold cooldown cycles inside the budget instead of
  being limited to one wait. Waits honor the request AbortSignal.
- DSH session 429 FreeUsageLimitError: the base 0.1.39 plugin renames every non-OpenCode tool
  (and the refused `edit`/`read` shapes) to `fn_<sha256前12位>` and Zen refuses those. After
  aliasing, every name sent to Zen is an OpenCode tool name (`execute` plus the base plugin's
  five core placeholders) and the base plugin's rename path no longer triggers.

### Changed

- `snapshot()`/UI expose `quota429Streak` and `lastOkAt` per exit, `waitedMs` and `waits` in
  `last`, and `quotaRetryThresholdSecs`/`quotaRetryBudgetMs` in the config summary.
- `package.json` version `0.3.0`; `npm run check` includes `lib/tool-aliasing.mjs`.

## [0.2.0] — 2026-12-28

### Added

- Read-only local status UI (`magpie.page` + `ui.mjs` on `127.0.0.1:14327`, option
  `uiPort`): exit table, totals, cooldown/self-check state and config summary.
  `GET /` and `GET /api/status` only; local assets, no CDN; strict CSP; localhost-only CORS;
  a busy port is logged and skipped.
- `egress.config.example.json` (placeholders only) and a rewritten README.
- `LICENSE` (MIT), `SECURITY.md`, `CHANGELOG.md`, `.github/workflows/ci.yml` (Node 20/22).
- `validateOptions()` for the `egress` array and numeric options (no raw-spec echo on error).
- Extended `redactText()`: URL userinfo, query/fragment secrets, `Bearer` / `sk-` / `ghp_` /
  `github_pat_` tokens and long token subdomains.
- Unit tests for redaction, validation, state-file permissions and the status UI (41 tests).

### Changed

- State file is written atomically with `0600` permissions (mode on write, `chmod` on rename).
- `snapshot()`, `lastError`, logs and the UI/API output are redacted.
- `package.json` version `0.2.0`, `repository`/`homepage`/`bugs`, `files` include the UI,
  page and example config.
- Idle-zone names in tests/comments sanitised to generic placeholders.

## [0.1.0]

- Initial multi-egress failover provider: ordered egress list, per-group attempt budget,
  cooldown and self-check, nonce-carrying self-check probes, per-attempt session rotation,
  bounded 429 rest.
