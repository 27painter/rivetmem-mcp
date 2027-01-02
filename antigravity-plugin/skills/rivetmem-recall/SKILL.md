---
name: rivetmem-recall
description: Recall and persist project memory with rivetmem when starting work, resuming after context compaction, or answering questions about prior decisions, gotchas, or handoff state.
---

# RivetMem Recall

Use this skill when a project has `.memory/` or the `rivetmem` MCP tools are available.

1. Resolve the current project root as an absolute path.
2. At the start of a session or after context compaction, call `memory_bootstrap` with `workspace` set to that path. Read pinned spec, redlines, and the active checkpoint before editing files.
3. Before guessing about architecture, prior decisions, or past errors, call `memory_search` with a focused query. Expand the most relevant IDs with `memory_get`; do not invent details.
4. After finishing a milestone or making a non-trivial fix, call `memory_record` and update `memory_checkpoint`. Use `memory_supersede` when a new decision replaces an old one.
5. Never write API keys, tokens, or private keys to memory. If a result reports `degraded: true`, tell the user recall fell back to local FTS5.
6. If MCP tools are unavailable, read `.memory/pinned/spec.md`, `.memory/pinned/redlines.md`, and `.memory/pinned/active-checkpoint.md` directly and continue.
