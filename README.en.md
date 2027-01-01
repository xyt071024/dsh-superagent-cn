<p align="center">
  <img src="assets/hero-cover.jpg" alt="Super Agent for DeepSeek Harness" width="920">
</p>

<h1 align="center">Super Agent for DeepSeek Harness</h1>

<p align="center">
  <a href="README.md">简体中文</a> &nbsp;·&nbsp;
  <a href="README.en.md"><strong>English</strong></a> &nbsp;·&nbsp;
  <a href="README.ja.md">日本語</a> &nbsp;·&nbsp;
  <a href="https://xyt071024.github.io/dsh-superagent-cn/en/index.html">Docs</a> &nbsp;·&nbsp;
  <a href="https://xyt071024.github.io/dsh-superagent-cn/en/install.html">Install Guide</a> &nbsp;·&nbsp;
  <a href="CHANGELOG.md">Changelog</a>
</p>

<p align="center">
  <a href="https://github.com/xyt071024/dsh-superagent-cn/releases/latest"><img src="https://img.shields.io/badge/Release-v0.4.10-10b981?style=flat-square" alt="Release v0.4.9"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-38bdf8?style=flat-square" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Node.js-22.19%2B%20%7C%2024%2B-339933?style=flat-square" alt="Node.js">
  <img src="https://img.shields.io/badge/DSH-0.2.2%2B-6366f1?style=flat-square" alt="DeepSeek Harness">
</p>

If you use DeepSeek Harness (DSH) on real projects, you quickly run into two practical walls:

1. **One chat window hits its ceiling fast.** Once a task touches backend code, UI, tests, and docs at the same time, a single thread fills up, starts dropping earlier constraints, and forces everything to happen one step at a time.
2. **Work stops the moment you step away.** Issues and PR comments show up on GitHub, bug reports land in Feishu or QQ, and requests sit in email—you want an agent to triage, investigate, and run tests in the background without blindly handing it unrestricted repo or messaging access.

**Super Agent** is a community-maintained DSH plugin built to handle both. Starting from DeepSeek's open-source `dsh-superagent-prototype`, we expanded it through real day-to-day testing into a multi-session workspace coordinator and background ticket runner with cross-platform bundles.

In short: **drop a complex task into your main chat, let Super Agent spin up independent openable sessions in the same workspace sidebar for the parts that can run in parallel, verify code changes with real tests and an independent read-only reviewer, and bring the result back to your main chat.** Workspace auto-division works right out of the box—no external accounts required. Connect GitHub, chat gateways, or email later only if you need them.

---


### v0.4.8: Top-level chats open divisions out of the box, clean batch reporting
- **Open a new chat and it can already split work**: no preset switching required — clicking "+ New chat" in the sidebar automatically gets `task_split` and the division tools with concise guidance while keeping every native file/shell tool.
- **Per-division model override**: pass optional `model: { provider, model }` per division in dispatch or to `task_send` to switch only that division's model (validated live).
- **One consolidated summary instead of piecemeal wake-ups**: progress reports are injected passively without waking turns; once all divisions reach terminal states (and any review finishes), a single `[division_batch_done]` report wakes the coordinator with every deliverable. Reworked reports after failed verification are never dropped by duplicate `event_id` checks.
- **In-place compression vs relay controls + safe handover**: settings panel now exposes `archiveMode`, `relayMinTurns`, `globalMaxActive` and `coordinatorThinking`. Chat handover only injects the structured snapshot into context — it no longer wakes the new session to rerun old work on its own.

---

## What It Feels Like to Use

Open a chat in your DSH workspace, pick the **Super Agent · Auto-Division Coordination** preset, and describe what you need as usual:

- Small requests stay right in the current chat without opening extra sessions or wasting tokens.
- Larger tasks with separable parts automatically open independent division chats in the **same workspace sidebar**. You can click into any division to steer it directly, or stay in the main chat and wait for the consolidated report.
- Division sessions, Agent Teams teammates (`spawn_teammate`), and native `present` file-delivery cards all work together—and if your profile already loads DSH's official Agent Teams bundle or your own memory/MCP tools, Super Agent coexists cleanly without clobbering them.

Each task defaults to up to **5** extra division sessions, and you can raise or lower that limit freely (no hardcoded cap, with paginated slot browsing). Assign a specific provider and model per slot if you like—say, a stronger reasoning model for planning/review and a faster model for test runs—or **leave slots blank to inherit the exact model your main chat is using**.

<p align="center">
  <img src="assets/multi-session-collab.jpg" alt="Multi-Session Divisions, Peer Collaboration, and Independent Review" width="880">
</p>

---

## Guardrails That Keep Multi-Agent Runs From Going Sideways

<p align="center">
  <img src="assets/architecture-flow.svg" alt="Super Agent Workflow Architecture" width="940">
</p>

Spawning multiple sessions is the easy part; keeping them reliable is where things usually break. A few guardrails are enforced in code:

- **No self-rubber-stamping on code changes.** Code work items must attach controlled test results bound to the delivered revision—trying to bypass tests with manual acceptance is rejected (only docs and research items allow manual sign-off). When independent review is enabled, authors cannot approve their own work, and a read-only reviewer can send changes back for up to 3 rework rounds.
- **Automatic context handoff at 60%.** When a main chat, ticket worker, subagent, or division reaches the configured context threshold (**60%** by default), it distills intent, constraints, and latest progress into a fresh generation (`r1 → r2 → r3`). Follow-up messages sent to an older window are automatically routed to the active generation.
- **Responsive workers, fewer wasted round trips.** Background ticket shells move to background jobs after 5 seconds so incoming messages are not held up, while auto-division chats wait 20 seconds in the foreground (builds, tests and `git` usually finish in the same turn). Large-tree file search uses top-level sampling with a 60-second budget.
- **Scoped intake, deduplicated replies, and crash recovery.** External sources pass through code-level allowlists and scoped permissions first so untrusted comments or web pages cannot escalate access. Outbound replies go through a durable SQLite outbox with draft confirmation and deduplication, and PID-aware state locking protects live instances while safely recovering right away after a forced Windows restart.

<p align="center">
  <img src="assets/context-relay-engine.jpg" alt="60% Context Relay Engine" width="880">
</p>

---

## Supported Entrypoints

| Entrypoint | What you need |
|---|---|
| **DSH Workspace Chat** | Any working model connection—works immediately without configuring external channels |
| **GitHub** | Target repo + credentials (uses native `gh` auth with automatic fallback to `GH_TOKEN` / `GITHUB_TOKEN` or read-only `hosts.yml`; supports `@` mentions in Issue/PR titles and bodies) |
| **Personal QQ / WeChat / WeCom** | A compatible OneBot bridge; supports quoted-message lookup, image attachments, and inbound health checks so stalled bridges don't look silently green |
| **Official QQ Bot** | Tencent Open Platform bot credentials within its authorized scope |
| **Feishu & Email (incl. Gmail)** | Feishu via `lark-cli` (supports `post` rich text, images, and clear `not_configured` setup diagnostics); email via standard IMAP + SMTP |

**Per-channel readiness since v0.4.8**: QQ, WeChat, WeCom, mail and the official QQ bot each validate only their own settings and never block on the GitHub login check. Saving changes to these channels runs a live connection check immediately.

**QR login and OneBot bridges, stated plainly**: personal QQ / WeChat / WeCom connect to a third-party OneBot-compatible bridge. QR login happens **on that bridge**, not inside this plugin—the plugin neither bundles a bridge nor renders a QR code itself. If a bridge (NapCat, Lagrange, SnowLuma, etc.) is already running on your machine, enter its `endpoint` and `token`. Set `eventEndpoint` to receive private messages over a live event WebSocket.

---

**Automatic context handover & collaboration closure in v0.4.9**: Top-level chats are monitored for context pressure; short tasks compact in place at the threshold while long conversations hand over to a fresh session in the same sidebar, using a deterministic code-built snapshot (goal, TODOs, edited files, test results, constraints) with no extra summary LLM call. Downstream divisions never deadlock on failed upstream dependencies, `routing.globalMaxActive` caps concurrent division sessions globally, and completion reports are checked in code (expected files non-empty plus verification command), reworking failures up to 2 times before marking failed honestly. QQ cards gain a one-click bundled pure-protocol QQ bridge download (no local QQ client needed) with in-panel QR display and automatic endpoint/token/WebSocket fill-in; Feishu supports one-step AppID/AppSecret setup.

## Installation

### One-Line Installer (Recommended)

Resolves the latest release dynamically, verifies SHA-256, and backs up + upgrades an existing `superagent` profile in place without wiping your config or other plugins.

**Windows (PowerShell):**
```powershell
irm https://xyt071024.github.io/dsh-superagent-cn/install.ps1 | iex
```

**macOS / Linux (Bash):**
```bash
curl -fsSL https://xyt071024.github.io/dsh-superagent-cn/install.sh | bash
```

### Zero-Dependency Bundles or Standalone Plugin ([Releases](https://github.com/xyt071024/dsh-superagent-cn/releases/latest))

| Platform | Asset | Start / Install |
|---|---|---|
| **Windows x64** (Node + DSH included) | `Super-Agent-Bundled-Windows-x64-v0.4.10.zip` | Extract and run `start.cmd` |
| **macOS Apple Silicon (arm64)** | `Super-Agent-Bundled-macOS-arm64-v0.4.10.zip` | Extract and run `./start.sh` |
| **macOS Intel (x64)** | `Super-Agent-Bundled-macOS-x64-v0.4.10.zip` | Extract and run `./start.sh` |
| **Linux x64** | `Super-Agent-Bundled-Linux-x64-v0.4.10.zip` | Extract and run `./start.sh` |
| **Existing DSH Profile (plugin only)** | `Super-Agent-Plugin-v0.4.10.tgz` | `dsh plugin add ./Super-Agent-Plugin-v0.4.10.tgz` |

For a smooth first run, connect a model, check **Superagent → Settings** for division limits and daily token budget, and test on a small read-only audit task before wiring up external accounts. See the [Install Guide](https://xyt071024.github.io/dsh-superagent-cn/en/install.html) for details.

---

## Honest Scope & Known Boundaries

Every release runs full cross-platform automated suites, CI checks, security/privacy preflight scans, and isolated Windows full-lifecycle + real DSH host verification (including coexistence with DSH's official Agent Teams bundle). Exact test counts and SHA-256 checksums live in each [GitHub Release](https://github.com/xyt071024/dsh-superagent-cn/releases/latest).

A few boundaries worth knowing upfront:

- **Throughput follows your model provider.** Super Agent orchestrates parallel sessions, but actual speed and concurrency caps depend on your API keys and provider rate limits.
- **External bridges and accounts are still yours to configure.** If a third-party OneBot client stops delivering private-message events, Super Agent flags the inbound stall but cannot patch the external client's hook; Feishu bot credentials and email app passwords also need to be provisioned on their respective platforms.
- **Physical machine coverage.** Isolated bundle lifecycle checks run on Windows and full test suites run on both Windows and Linux CI; physical macOS/Linux desktop upgrade/rollback and sustained commercial-key load testing should be verified in your own setup.
- **Out of scope:** Offline cloud continuation, cross-month persistent memory stores, and autonomous external watchdogs are not part of this plugin.

---

## Credits & License

Built on the open-source prototype [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) (MIT) by the DeepSeek Harness team, independently maintained by the community.

- **License**: [MIT License](LICENSE)
- **Repository**: [xyt071024/dsh-superagent-cn](https://github.com/xyt071024/dsh-superagent-cn)
