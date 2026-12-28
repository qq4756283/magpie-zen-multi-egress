# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project uses
[Semantic Versioning](https://semver.org/).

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
