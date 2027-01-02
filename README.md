# rivetmem-mcp

**English** | [简体中文](./README.zh-CN.md)

[![npm version](https://img.shields.io/npm/v/rivetmem-mcp.svg)](https://www.npmjs.com/package/rivetmem-mcp)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24.19.0-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**A lightweight, dual-track local memory MCP server & CLI for AI coding agents.**  
Keep specs, redlines, architectural decisions, gotchas, and handoff checkpoints durable across long sessions and fresh chat windows — with **zero silent overwrites**, **offline SQLite FTS5 fallback**, and **bring-your-own OpenAI-compatible models**.

---

## Key Features

- **Dual-Track Markdown Memory (`.memory/`)**:
  - `pinned/`: Human-maintained specs (`spec.md`), redlines (`redlines.md`), and handoff checkpoints (`active-checkpoint.md`). Protected against automatic overwrites.
  - `entries/`: Dynamic decisions, gotchas, progress notes, and conventions stored as plain Markdown with YAML frontmatter — easy to diff, review, and version in Git.
- **Hybrid Recall (FTS5 + Vector RRF + Optional Rerank)**:
  - Exact code identifiers, error codes, and CJK bigrams via built-in `node:sqlite` FTS5 (BM25).
  - Semantic recall via `Float32Array` BLOB cosine similarity fused with weighted Reciprocal Rank Fusion (RRF).
  - Optional Rerank stage (disabled by default; compatible with `/reranks` endpoints).
- **Bring Your Own Provider & Models**:
  - Works out of the box with **Alibaba DashScope**, **OpenAI**, **Ollama (local)**, or **any OpenAI-compatible API** (`DeepSeek`, `SiliconFlow`, `OpenRouter`, self-hosted gateways).
  - Run `npx rivetmem setup` on first use to pick a recommended pairing or enter your own Base URL, API key, models, and embedding dimensions (`64–4096`).
- **Offline-First & Zero-Drama Resilience**:
  - Missing API key? Automatically degrades to free local SQLite FTS5 search.
  - Persistent 3-state circuit breaker (`CLOSED` / `OPEN` / `HALF_OPEN`) keeps tool calls fast during upstream outages.
  - Hard embedding model/dimension lock (`EMBEDDING_CONFIG_MISMATCH`) prevents mixing incompatible vectors.
- **Security & Cost Transparency**:
  - Built-in secret guard blocks API keys, PEM headers, JWTs, and credential assignments from ever being written to memory.
  - Usage ledger tracks token counts and estimated costs in `logs/usage-YYYY-MM.jsonl` (without logging API keys or query text).

---

## Requirements

- **Node.js `>= 24.19.0`** (provides built-in `node:sqlite` with `SQLite >= 3.53.2` and `FTS5`)

---

## Quick Start (3 Minutes)

### 1. Run the First-Time Setup Wizard

Choose a recommended model pairing, customize your own endpoint/models, or select free offline mode:

```bash
npx -p rivetmem-mcp rivetmem setup
```

*(For non-interactive free offline mode: `npx -p rivetmem-mcp rivetmem setup --offline`)*

The wizard writes your non-sensitive preferences to `~/.rivetmem/config.json`. By default, API keys are **not** written to disk — set them as environment variables (or optionally opt into saving them locally to `~/.rivetmem/credentials.json`, never inside your project repo).

### 2. Install into Antigravity

Make sure Node.js `>= 24.19.0` is available and the `rivetmem` CLI is installed (for example `npm install -g rivetmem-mcp`), then install the Antigravity plugin with one command (the installer checks the current Node version and exits with a clear error if it is too old):

```bash
rivetmem install --ide antigravity
```

The command detects/creates `~/.gemini/config`, copies the plugin to `~/.gemini/config/plugins/rivetmem/` (`.antigravity-plugin/plugin.json`, `mcp_config.json`, `hooks.json`, `rules/AGENTS.md`, and `skills/rivetmem-recall/SKILL.md`), writes the detected absolute Node path into the MCP config and the installed copy of `hooks.json` (the repository template keeps the relative `node` form), and **merges** a `rivetmem` entry into `~/.gemini/config/mcp_config.json`:

- Existing MCP entries such as `rea` and unrelated top-level settings are preserved; an existing config may use a UTF-8 BOM; a `mcp_config.json.bak.<local timestamp>` backup is created before modifying an existing config.
- Re-running the command is idempotent; a stale `rivetmem` entry pointing at the npm global copy is replaced by the new entry pointing at the installed plugin (which loads the current package's `dist` at runtime).
- The command prints verification commands. Run `agy plugin list` to confirm `rivetmem` is listed; after restarting or opening a new conversation, the `mcp__rivetmem__*` tools should be available.

> Running the installer through `npx -p rivetmem-mcp` also works, but the plugin references that package cache path at runtime; re-run `rivetmem install --ide antigravity` if the cache is cleared or the package moves.

> Stop capture is opt-in and disabled by default. Enable it with `{"hooks":{"stopCapture":true}}` in project `.memory/config.json` or `~/.rivetmem/config.json`; candidates are written to `.memory/raw-inbox/pending-*.jsonl` and merged by `rivetmem organize --workspace <abs-project-path>`.

Other MCP clients (**Claude Desktop**, **Cursor**, **Windsurf**, etc.) can still use the manual snippet:

```json
{
  "mcpServers": {
    "rivetmem": {
      "command": "npx",
      "args": ["-y", "rivetmem-mcp"]
    }
  }
}
```

### 3. Initialize a Project Workspace

```bash
npx -p rivetmem-mcp rivetmem init --workspace /path/to/your/project
```

Add runtime artifacts to your project's `.gitignore`:

```gitignore
.env
.memory/index/
.memory/logs/
.memory/raw-inbox/
*.sqlite
*.sqlite-wal
*.sqlite-shm
```

*(Optional)* Copy `templates/AGENTS.md` from the installed package into your project root so agents automatically run `memory_bootstrap` at session start and after compaction.

---

## Recommended Model Pairings & Custom Providers

During `rivetmem setup`, you can pick one of the curated presets or freely enter your own Base URL, API key env var, and models:

| Preset | Best For | Base URL | Organizer (Chat) | Embedding (Dims) | Rerank |
| --- | --- | --- | --- | --- | --- |
| **A — DashScope (Recommended)** | Best cost/quality for CJK + code | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `deepseek-v4.1-flash-1214` (fallback: `qwen3.8-flash`) | `qwen3.7-text-embedding-flash` (`1024`) | `qwen3.7-text-rerank` (off by default) |
| **B — OpenAI (Recommended)** | Global plug-and-play | `https://api.openai.com/v1` | `gpt-4o-mini` | `text-embedding-3-small` (`1536`) | Off by default |
| **C — Ollama (Local)** | Privacy-first local execution | `http://127.0.0.1:11434/v1` | `qwen2.5:7b` | `nomic-embed-text` (`768`) | Off by default |
| **Custom** | DeepSeek, SiliconFlow, OpenRouter, private gateways | Any OpenAI-compatible URL | Any chat model | Any embedding model (`64–4096`) | Optional |
| **Offline FTS5** | Zero API key, zero cost | None | Disabled | Disabled | Disabled |

### Configuration Precedence

Higher priority overrides lower priority:

1. Environment variables (`RIVETMEM_API_KEY`, `RIVETMEM_BASE_URL`, `RIVETMEM_RERANK_URL`; legacy `DASHSCOPE_*` aliases also supported)
2. Project override: `<workspace>/.memory/config.json`
3. Explicit file override: `RIVETMEM_CONFIG_PATH` (or legacy `MEMORY_CONFIG_PATH`)
4. User global wizard config: `~/.rivetmem/config.json` (API key optionally read from `~/.rivetmem/credentials.json` if not set in env)
5. Package defaults: `config.default.json`

> **Tip for non-DashScope providers:** `rivetmem-mcp` automatically omits the DashScope-specific `enable_thinking` request field when `provider.sendEnableThinking` is `false` (default for OpenAI, Ollama, and Custom presets).

---

## MCP Tools (7)

Every tool requires the absolute `workspace` path of the target project.

| Tool | Purpose |
| --- | --- |
| `memory_bootstrap` | Session start / post-compaction recall: loads `pinned/` files, recent active entries, and appends `tailReminders` at the end. |
| `memory_search` | Hybrid recall (`FTS5` + optional vector `RRF` + optional `Rerank`) with token-budgeted progressive disclosure. |
| `memory_get` | Expand full Markdown body and provenance metadata for up to 10 entry IDs. |
| `memory_record` | Fast-Ack write for `decision`, `gotcha`, `progress`, or `convention` entries (secret-guarded, indexed immediately, async organize when online). |
| `memory_checkpoint` | Update `.memory/pinned/active-checkpoint.md` for seamless handoff to a new window. |
| `memory_supersede` | Explicitly mark an older decision as `superseded` while preserving its Markdown history and linking the replacement. |
| `memory_status` | Runtime diagnostics: Node/SQLite versions, entry counts, embedding lock status, circuit breaker states, and day/month usage summary. |

---

## CLI Commands

```text
rivetmem setup [--lang zh|en] [--offline] [--config-path <file>]
rivetmem init --workspace <dir>
rivetmem rebuild --workspace <dir>
rivetmem reindex --workspace <dir> (--dry-run | --force)
rivetmem organize --workspace <dir> [--limit N]
rivetmem reconcile --workspace <dir> [--dry-run]
rivetmem usage --workspace <dir>
rivetmem doctor --workspace <dir>
rivetmem search <query> --workspace <dir> [--include-superseded]
rivetmem hook-session-start
rivetmem hook antigravity <session-start|pre-invocation|stop>
rivetmem install --ide antigravity
```

---

## Architecture

```mermaid
flowchart TD
  Client["AI Coding Agent (MCP Client)"] --> MCP["rivetmem-mcp (Stdio Server)"]
  MCP --> Guard["Secret Guard & Boundary Check"]
  Guard --> Pinned["pinned/ (spec, redlines, checkpoint)"]
  Guard --> Entries["entries/ (Markdown + Frontmatter)"]
  Entries --> SQLite["SQLite FTS5 + Float32Array Vectors"]
  MCP --> Hybrid["Hybrid RRF Search + Budget Packer"]
  SQLite --> Hybrid
  MCP --> CB["3-State Circuit Breaker"]
  CB --> Provider["OpenAI-Compatible Provider (Optional)"]
  Provider --> Ledger["logs/usage-YYYY-MM.jsonl (No Keys/Queries)"]
```

---

## Security & Privacy

- **Zero secrets in project repos**: `secret-guard` rejects writes containing API keys (`sk-...`), private key headers, JWTs, or secret assignments before touching disk.
- **No query logging**: `usage-YYYY-MM.jsonl` records only timestamps, service/op names, model IDs, latencies, token counts, and estimated costs.
- **Pinned file protection**: Automated `organizer` and `reconcile` jobs never overwrite `spec.md` or `redlines.md`.
- **Safe offline fallback**: If your endpoint is unreachable or unconfigured, search continues cleanly using local FTS5 with `degraded: true` metadata reported to the agent.

---

## Development

```bash
git clone https://github.com/27painter/rivetmem-mcp.git
cd rivetmem-mcp
npm install
npm test
npm run check:secrets
```

## License

[MIT](./LICENSE) © 2027 27painter
