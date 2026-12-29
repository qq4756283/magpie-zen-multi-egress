# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project uses
[Semantic Versioning](https://semver.org/).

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
