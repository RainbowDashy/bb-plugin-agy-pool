Sign in to multiple Google accounts and switch which account backs your Antigravity Provider + threads from the BB sidebar, settings, thread menu, or CLI.

## What you get

- **Multi-account switcher:** Add Google accounts via PKCE OAuth using `https://antigravity.google/oauth-callback`, and switch the global active account or fall back to your machine's native `agy` Keychain login with one click.
- **Per-thread pinning:** Pin a specific Google account (or native login) to an individual thread from the thread menu or CLI without restarting the session or losing conversation history.
- **Live 5h and 7d quota bars:** Inspect remaining `Gemini` and `Claude/GPT` quota windows and reset times for every signed-in account on the Agy Pool page and inside BB's native Usage sidebar.
- **CLI control:** Manage accounts and switch active logins from the terminal or agents with `bb agy-pool status`, `account add`, `account complete`, `account list`, `account remove`, and `use`.

## How it works

Agy Pool starts a loopback HTTP proxy on `127.0.0.1` protected by a per-boot secret path and injects `CLOUD_CODE_URL` into `antigravity-plus` (and optionally built-in `acp-antigravity`) through BB's provider environment hook. For each request, the proxy swaps the `Authorization` header to the selected account's OAuth token, rewrites the `project` field to that account's Cloud Code project ID, and streams SSE responses directly from Google Cloud Code. Refresh tokens are stored in `0600` files inside BB's plugin files directory and never sent to the browser.

## Requirements

- BB `0.51` or later and the standalone Google Antigravity CLI (`agy`) installed and signed in once on the host.
- [Antigravity Provider +](https://getbb.app/marketplace/antigravity-plus) (or BB's built-in Antigravity ACP provider when enabled in plugin settings).
- Your own Google accounts with Antigravity access; service quotas and plan terms apply.
