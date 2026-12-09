---
name: agy-pool
description: Manage multiple Google accounts and manually switch the active account used by Antigravity Provider + (`antigravity-plus`) via `bb agy-pool`.
---

# Agy Pool

Agy Pool routes `antigravity-plus` Cloud Code requests through a local HTTP proxy (`CLOUD_CODE_URL`) so you can sign in to multiple Google accounts and switch accounts manually without touching macOS Keychain or restarting threads.

## Commands

```sh
bb agy-pool status [--json]
bb agy-pool account list [--refresh] [--json]
bb agy-pool account add [--label <name>]
bb agy-pool account complete "<redirect-url>"
bb agy-pool account remove <id-or-email>
bb agy-pool use <id-or-email|native> [--thread <thread-id>]
```

- Pass `native` to `bb agy-pool use` to pass requests through to the machine's default `agy` Keychain login.
- Pass `--thread <thread-id>` to pin an account for a single thread (or `default` with `--thread` to clear the pin).
