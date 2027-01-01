Sign in to multiple Google accounts using the official `agy` CLI and switch the active account backing your Antigravity Provider + threads across all connected BB hosts—no restarts, no Keychain swaps, and no HTTP proxy.

## What you get

- **One-click account switching:** Import your current `agy` login or add extra Google accounts via official `agy login --no-browser`, rename labels inline, and switch the active account from the **Agy Pool** sidebar panel, settings, thread menu, or CLI.
- **Seamless reload on existing threads:** Switching accounts updates `antigravity-oauth-token` and bumps `cache/acp-auth-state.json` on every connected host, so `antigravity-plus` recycles idle workers on their next turn while preserving conversation history—including forked threads.
- **Live 5h and 7d quota bars:** Inspect remaining `Gemini` and `Claude/GPT` quota windows and reset times (fetched natively via `agy usage --json`) on the Agy Pool page, inline in the thread switcher menu, and inside BB's Usage sidebar.
- **Multi-host sync:** Sign in once and Agy Pool syncs the active file-backed token to every connected macOS or Linux BB host automatically, with live host sync status.
- **Jittered background keep-alive:** Gently refreshes inactive accounts via isolated `agy usage --json` on randomized 3–10 day staggered intervals (configurable in settings), saving updated tokens back and flagging expired sessions early.

## How it works

Agy Pool runs official `agy login --no-browser` and `agy usage --json` inside isolated temporary directories with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, stores opaque token files in `0600` files inside BB's plugin files directory (never sent to the browser), and contributes `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` to `antigravity-plus` via BB's provider environment hook. Switching back to **Native `agy` login** restores any original native token file and returns to each machine's default sign-in.

## Requirements

- BB `0.52` or later and the standalone Google Antigravity CLI (`agy`) installed on your BB host(s).
- [Antigravity Provider +](https://getbb.app/marketplace/antigravity-plus) (or BB's built-in Antigravity ACP provider when enabled in plugin settings).
- Your own Google accounts with Antigravity access; service quotas and plan terms apply.
