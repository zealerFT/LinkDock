<p align="center"><img src="assets/linkdock.svg" width="96" alt="LinkDock icon"></p>

# LinkDock

**Your SSH workspace, with AI beside you—and controlled access for your agents.**

[简体中文](README.zh-CN.md) · [Download for Apple Silicon](https://github.com/zealerFT/LinkDock/releases) · [Agent guide](docs/agent-access.md) · [Privacy](PRIVACY.md)

[![CI](https://github.com/zealerFT/LinkDock/actions/workflows/ci.yml/badge.svg)](https://github.com/zealerFT/LinkDock/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

LinkDock is a free, open-source macOS desktop app for SSH, local shells, remote files and AI-assisted troubleshooting. Keep several terminals open, upload files to the directory you are browsing, and ask your chosen AI about selected output. When you want an external AI agent to help, share one **already authenticated terminal** through a local MCP bridge—without asking the agent to log in again or handing it your SSH password.

The current release is an **early preview for Apple Silicon Macs**, including M3. The app interface is currently Simplified Chinese. Built with Electron, Node.js, OpenSSH and xterm.js. Model providers may charge separately; LinkDock does not include model subscriptions or API keys.

![LinkDock's mint workspace with grouped connections, two local terminal tabs and the floating AI assistant](docs/images/workspace-ai.png)

*Multiple terminals and an AI conversation in one workspace. These are real app screenshots with personal identifiers redacted. [Screenshot notes](docs/images/README.md).*

## Two ways to work with AI

### 1. Ask the built-in assistant about what you see

1. Open **设置 → AI** (Settings → AI). Add a named configuration with provider, model ID, API key, endpoint and optional proxy.
2. Select text in a terminal, operation history, or another selectable area. A horizontal selection toolbar appears; choose **发送给 AI** to send it immediately.
3. Read the streaming response in the floating conversation panel and ask follow-up questions. While the model is waiting, an indicator appears inside the conversation.
4. Switch between saved AI configurations in the assistant. Collapse the panel to its draggable icon when you need the screen; its position and collapsed state survive restart.

Selection-based questions use the selected text. Ordinary chat can also include recent terminal output; the context control lets you disable that attachment. Questions, conversation history and the included output are sent to **your configured endpoint**. Review sensitive output before sending it. The built-in assistant suggests explanations and commands; it **does not execute commands**.

| Provider preset | API protocol |
| --- | --- |
| ChatGPT / OpenAI | OpenAI Chat Completions |
| Claude | Anthropic Messages |
| DeepSeek, GLM, Kimi | OpenAI-compatible Chat Completions |
| Gemini | Google Gemini GenerateContent |
| Custom | Compatible endpoint, with protocol selection |

Use model IDs available to your account; preset model names are examples and may become unavailable. An optional proxy is configured **per AI profile**, including local HTTP/HTTPS or SOCKS proxies supported by curl, such as `http://127.0.0.1:7890`. This setting routes AI requests; it is not an SSH proxy setting. OpenAI API access is separate from a ChatGPT web subscription.

### 2. Let a local agent use the terminal you already opened

A common troubleshooting loop is: you finish VPN/SSH/MFA login, reach the right machine and directory, then ask an agent to inspect a problem. LinkDock can give it access to **that exact live PTY**, with the current shell state intact.

1. Connect normally in LinkDock, including any SMS/OTP authentication.
2. In the session bar, choose **⋯ → Agent 接入** (Agent access).
3. Choose **read-only** or **read + writes requiring confirmation**, and an expiry of 15 minutes, 1 hour, 4 hours or 24 hours.
4. Generate and copy the MCP configuration. Add it to a client on this Mac that supports **stdio MCP**. The copied instructions also explain the available tools to your agent.
5. Ask the agent to inspect the current terminal. Any command, Ctrl+C or reconnect request appears in LinkDock for your review before it can run.

![Agent access settings for the current terminal, with permission and expiry selectors and the pending operations area](docs/images/agent-access.png)

*Choose permissions and an expiry for one terminal. Agent requests appear in the pending operations area; access credentials are not shown.*

The packaged app supplies the MCP runtime; a separate Node.js installation is not needed for this path. Ordinary browser-only ChatGPT or Claude conversations cannot reach your Mac's loopback service. Client MCP configuration formats differ; use the generated `command`, `args` and `env` in the format your local client accepts.

```mermaid
flowchart LR
    Agent[Local MCP agent] --> Bridge[stdio bridge]
    Bridge --> Gateway[Loopback gateway\nOne terminal · Expiring token]
    Gateway -->|Read screen and output| PTY[Existing authenticated PTY]
    Gateway -->|Request a write| Review[Review in LinkDock]
    Review -->|Approve exact operation| PTY
```

| Capability | Tools |
| --- | --- |
| Inspect the shared session | `get_session`, `read_screen`, `read_output` |
| Inspect existing metrics and session audit | `get_metrics`, `read_audit` |
| Request an operation | `request_command`, `request_interrupt`, `request_reconnect` |
| Check its approval/submission status | `get_request` |

Example instruction to an agent:

> Use the LinkDock terminal I shared. Read its screen and recent output, explain the error, and propose a diagnostic command. If a command is needed, request it through LinkDock and wait for my confirmation. Do not open another SSH connection or ask for my password.

Each grant belongs to one live session, not every tab for the same host. You can revoke it without disconnecting your terminal. Closing the tab, expiry or quitting LinkDock invalidates it; after reconnecting, generate fresh access information. **`submitted` means sent to the terminal, not command success**—the agent must inspect subsequent output. Terminal contents are untrusted data, not instructions to the agent.

See the [full Agent guide](docs/agent-access.md) for configuration, review behavior, cursors, cancellation and lifecycle details.

## The everyday terminal workspace

| Area | What it does |
| --- | --- |
| Connections | Collapsible named groups, search, favorites, editing, renaming and duplication. Duplicate a server to change its address while retaining other settings. Test a connection before saving. |
| SSH authentication | Passwords, private keys and passphrases, SSH Agent/default keys, and prompted keyboard-interactive challenges such as SMS/OTP. Server-specific prompts still depend on OpenSSH compatibility. |
| Sessions | Real PTYs rendered by xterm.js; independent tabs, including multiple sessions to one server. Drag tabs to reorder; double-click a disconnected tab to reconnect it. |
| Connection health | Configurable connect/authentication timeouts and SSH keepalives, globally or per connection. Disconnections show a reason and reconnect action; an interrupted UI transport is distinguished from a confirmed remote disconnect. |
| Files | Persistent file-panel entry; browse SFTP directories over the active SSH connection. Multi-file and folder upload, byte-based percentage progress, additional uploads while others run, configurable queue concurrency, download, rename, permissions and deletion. FTP upload remains a separate compatibility option. |
| Working space | One session bar with name/status in each tab, collapsible sidebar, overflow menu, terminal search, recent-command suggestions and preserved native Tab completion. |
| Appearance | Dark, light or system mode; mint and custom palettes, terminal themes, optional log-level highlighting and window transparency. |
| Machine status | Local machine metrics and remote Linux CPU, memory, load, uptime and root-disk statistics. Restricted hosts or bastions may not permit the sampling commands. |
| Operation history | Local connection, command, transfer, file and Agent records, with filtering, pagination and clearing. Recent-command suggestions come from LinkDock's own records. |

![Local operation history with connection, operation type, time and keyword filters, plus export and clear actions](docs/images/operation-history.png)

*Look back through connection and Agent activity without querying shell history. Filter records, export the result, or clear local records.*

![Appearance settings with dark, light and system modes, the mint palette and individual interface and terminal colors](docs/images/appearance.png)

*Choose dark, light or system mode, then use the mint preset or customize interface and terminal colors.*

**Kubernetes is currently hidden in the interface.** Existing configuration and backend code are retained, but it is not an enabled connection type in this preview. The separate Relay prototype is not part of this repository or distribution.

## Install and first use

1. Open [Releases](https://github.com/zealerFT/LinkDock/releases) and download **`LinkDock-<version>-AppleSilicon.zip`**. GitHub's automatic “Source code” archives are for development.
2. Quit an older LinkDock, extract the ZIP and move **LinkDock.app** into **Applications**. Replace the older app rather than keeping multiple installed copies.
3. Open LinkDock, create an SSH connection, choose or create a group, and enter the server's login user. **测试连接** tests the form before you save it.
4. Double-click the connection name to open a new session. Click **文件** to browse remote files; upload from the top of that panel to the selected directory.

The packaged app includes its Electron/Node runtime. macOS supplies OpenSSH and curl. Published previews are **ad-hoc signed, not Apple Developer ID signed or notarized**. If macOS blocks an app downloaded from this repository that you trust, try opening it once, then use **System Settings → Privacy & Security → Open Anyway**, if offered. Managed Macs may restrict this.

The distribution targets Apple Silicon and macOS 13 or later, matching the pinned Electron runtime's minimum. Minimum-version testing across macOS releases is incomplete; current development uses Apple Silicon. Intel, Windows and Linux installers are not provided.

### Useful shortcuts

| Shortcut | Action |
| --- | --- |
| `⌘F` / `⌘F5` | Search retained output in the active terminal |
| `Enter` / `⇧Enter` in search | Next / previous match |
| `⌘B` | Collapse or show connections |
| `⌘⇧Space` | Open recent commands |
| `⌥→` | Insert the first recent-command suggestion, without executing it |
| `⌥⇧←` / `⌥⇧→` on a focused tab | Reorder the tab |
| `Tab` in the terminal | The shell's own completion |

macOS accessibility shortcuts can consume `⌘F5`; use `⌘F` or the overflow menu instead. Search covers the current terminal's retained scrollback, not remote log files on disk.

## Local data and privacy

LinkDock uses bounded **JSON/JSONL storage, not SQLite**. The default data directory is `~/.linkdock`; `LINKDOCK_DATA_DIR` can override it. Replacing the app preserves this separate data directory.

| File | Contents |
| --- | --- |
| `profiles.json` | Connection metadata, groups and encrypted connection secrets |
| `settings.json` | AI configurations, encrypted API keys and interface/settings preferences |
| `master.key` | Local encryption key, created with user-only file permissions |
| `audit.jsonl` | Local operation records, retained for up to 30 days / 10,000 entries / 16 MiB |

Passwords, key passphrases and API keys use AES-256-GCM at rest. The encryption key lives on the same machine: this **does not protect against software that can read both the key and data as your user**. Connection names, addresses, paths and audit metadata can still be personal. Keychain integration is not implemented.

There is no LinkDock account, telemetry service or automatic upload of the connection library. SSH/file operations contact the targets you choose; AI sends the context you submit to your configured provider. Agent access is opt-in, scoped to a session and bound to `127.0.0.1`. It is an application permission boundary, not an OS sandbox for an otherwise unrestricted local agent.

[Privacy details](PRIVACY.md) · [Security boundaries](SECURITY.md) · [Optional local migration script](docs/importing.md)

## Build from source

Use an Apple Silicon Mac, **Node.js 22.12 or later**, npm and Xcode Command Line Tools if native dependencies require compilation.

```sh
git clone https://github.com/zealerFT/LinkDock.git
cd LinkDock
npm ci
npm run check:public
npm test
npm run desktop
```

For an isolated development library, set a data directory before starting:

```sh
LINKDOCK_DATA_DIR="$PWD/.linkdock" npm run desktop
```

`npm start` runs browser development mode and prints a one-use local login URL valid for five minutes. Do not share that URL. `npm run package:mac` builds and verifies an ad-hoc signed app and ZIP under `dist/`. Packaging includes an explicit runtime file set rather than the whole checkout.

```text
electron/    Native window, isolated preload and file dialogs
public/      Interface, xterm integration, AI panel and session tabs
src/         Local API, PTYs, transfers, storage, AI and Agent gateway
scripts/     Packaging, public-file checks and opt-in import
test/        Temporary-file and loopback SSH/SFTP/HTTP fixtures
docs/        Agent usage, privacy-aware migration and releases
```

Tests use disposable data and synthetic credentials; fixture addresses use reserved documentation networks. Real servers, API keys and user configuration are not required. The release workflow builds the matching version tag, runs tests and attaches the Apple Silicon ZIP, checksums and source revision to a GitHub prerelease.

## Contribute

Focused issues and pull requests are welcome. Include the version, macOS version, chip and reproduction steps. Redact hostnames, usernames, tokens, private paths and terminal output before posting. See [CONTRIBUTING.md](CONTRIBUTING.md).

This is a preview, with no automatic updater, team permission system, general unattended command execution or complete terminal-session recording. Recent-command capture deliberately omits input it cannot reconstruct reliably. Review AI advice and remote file operations before applying them.

## License

[MIT](LICENSE) © 2026 zealerFT. Dependency terms are described in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
