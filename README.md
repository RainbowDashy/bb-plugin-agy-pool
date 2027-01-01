# Agy Pool (`bb-plugin-agy-pool`)

Fast global Google account switcher and 5h/7d quota tracker for [Antigravity Provider +](https://getbb.app/marketplace/antigravity-plus) using native `agy` file-token auth—no OAuth client-secret scraping, no local HTTP proxy, and no Keychain swaps.

## Features

- **Native `agy` sign-in & zero secret scraping:** Adds accounts via official `agy login --no-browser` in an isolated temporary `HOME` with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, or imports your existing file-backed `agy` login in one click. `agy` handles OAuth clients, PKCE, scopes, and token refresh itself.
- **Seamless reload on existing & forked threads:** Switching the global active account writes the account's `0600` `antigravity-oauth-token` across connected BB hosts, clears stale project/onboarding cache files, and bumps `cache/acp-auth-state.json`—triggering `antigravity-plus`'s built-in auth-reload guard so loaded workers recycle cleanly on their next turn with full conversation history intact.
- **Works across macOS and Linux hosts:** Uses `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` via BB's `experimental_contributeEnv` hook, so macOS bypasses Keychain cleanly and remote Linux hosts stay automatically synced. Switching back to `native` restores any backed-up native token file.
- **Live 5h/7d quota visibility:** Runs `agy usage --json` per account to show `Gemini` and `Claude/GPT` 5h and 7d quotas and reset times on the **Agy Pool** page, in the thread account-switcher menu, and in BB's native Usage sidebar (`provider-usage.v1`).
- **Jittered background keep-alive:** Optionally refreshes inactive accounts in the background on randomized **3–10 day** staggered intervals (skipping recently touched accounts and spreading startup checks) so idle sessions stay warm without fixed periodic bursts.

## Install

```sh
bb plugin install agy-pool
```

Or directly from GitHub:

```sh
bb plugin install https://github.com/RainbowDashy/bb-plugin-agy-pool
```

## CLI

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

## Requirements

- BB `0.52+`
- Standalone Google Antigravity CLI (`agy`) installed on enrolled hosts
- [Antigravity Provider +](https://getbb.app/marketplace/antigravity-plus) (or built-in `acp-antigravity` enabled in plugin settings)

## License

MIT
