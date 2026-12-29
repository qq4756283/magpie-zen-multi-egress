# Security Policy

## Reporting a vulnerability

Please report security issues privately — do not open a public issue with exploit
details. Use GitHub's "Report a vulnerability" (Security → Advisories) on this
repository, or contact the maintainer (`qq4756283`) through GitHub.

## What this plugin stores

- The state file (`~/.config/magpie/zen-multi-egress-state.json`, or `stateFile`):
  counters, cooldowns, redacted exit specs and redacted last errors. It is written
  atomically with mode `0600`.
- The plugin does **not** store API keys; the underlying
  `@magpie-community/opencode-zen-free-auth` provider handles auth.

## What this plugin redacts

`redactSpec` / `redactText` cover URL userinfo, query/fragment secrets
(`token`, `key`, `signature`, `password`, ...), `Bearer` tokens, `sk-*`,
`ghp_*` / `github_pat_*`, and long token subdomains (URnetwork-style). Snapshots,
`lastError`, plugin logs and the status UI/API output all pass through them.

## The status UI

The read-only status UI binds `127.0.0.1` only, implements `GET`/`HEAD` only, sends
a strict Content-Security-Policy and allows CORS only for localhost origins.

## Never commit

A real `egress.config.json`, state files, logs, backups and tokens are gitignored.
Keep them out of issues, pull requests and attachments.

## Supported versions

| version | supported |
|---|---|
| 0.3.x | yes |
| < 0.3 | no |
