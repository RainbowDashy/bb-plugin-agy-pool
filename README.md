# Agy Pool (`bb-plugin-agy-pool`)

Switch Google accounts and track 5h/7d quotas for [Antigravity Provider +](https://getbb.app/marketplace/antigravity-plus) without restarting threads or touching macOS Keychain.

## Features

- **Works directly with `antigravity-plus`:** Routes Cloud Code requests via `CLOUD_CODE_URL` using BB's `experimental_contributeEnv` hook — keeping all `antigravity-plus` features (Gemini + Claude/GPT models, `Auto`, `/plan`, `ask_question`, live checklists, `/swarm`, and thread forking) intact.
- **Manual account switching:** Switch the global active Google account with one click in the **Agy Pool** sidebar panel, in plugin settings, or via `bb agy-pool use`.
- **Per-thread pinning:** Override the active account for an individual thread from the thread menu or with `bb agy-pool use <account> --thread <thread-id>`.
- **Live quota visibility:** Displays `Gemini` and `Claude/GPT` 5h/7d quotas and reset times on the Agy Pool page and publishes them to BB's built-in Usage sidebar (`provider-usage.v1`).
- **Remote-friendly OAuth:** Uses Google PKCE OAuth with `https://antigravity.google/oauth-callback` (the same hosted callback flow as `agy acp --login`), so signing in works locally and from remote browsers.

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
bb agy-pool account add [--label <name>]
bb agy-pool account complete "<code-or-url>"
bb agy-pool account list [--refresh] [--json]
bb agy-pool account remove <id-or-email>
bb agy-pool use <id-or-email|native> [--thread <thread-id>]
```

## Requirements

- BB `0.51+`
- Standalone Google Antigravity CLI (`agy`) installed and signed in once on the host
- [Antigravity Provider +](https://getbb.app/marketplace/antigravity-plus) (or built-in `acp-antigravity` enabled in plugin settings)

## License

MIT
