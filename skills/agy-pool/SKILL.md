---
name: agy-pool
description: Manage multiple Google accounts and switch the global active account used by Antigravity Provider + (`antigravity-plus`) via `bb agy-pool`.
---

# Agy Pool

Agy Pool stores Google accounts signed in through the official `agy login --no-browser` flow (using `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`), syncs the active account's `antigravity-oauth-token` file across connected BB hosts, and triggers `antigravity-plus`'s built-in `acp-auth-state.json` worker reload so existing and forked threads switch cleanly on their next turn without losing history.

## Commands

```sh
bb agy-pool status [--json]
bb agy-pool account list [--refresh] [--json]
bb agy-pool account import [--label <name>] [--json]
bb agy-pool account add [--label <name>] [--reauth <id-or-email>] [--json]
bb agy-pool account complete "<code-or-url>" [--json]
bb agy-pool account remove <id-or-email> [--json]
bb agy-pool use <id-or-email|native> [--json]
bb agy-pool sync [--json]
```

- Run `bb agy-pool account import` to import the host's currently signed-in file-backed `agy` login in one step.
- Pass `native` to `bb agy-pool use` to restore each machine's default `agy` login.
- Quotas are queried natively via `agy usage --json` per account and published to BB's Usage sidebar (`provider-usage.v1`).
