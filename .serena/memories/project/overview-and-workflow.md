# Project overview and workflow

Repository D:/yachiyochat. Latest accepted release recorded here is v0.0.27, 2026-11-22,
commit `9971494`. The original development setup was recorded at `fd90b9c5` (v0.0.23).
Android-first GPLv3 chat, local agent and interactive Live2D app. The reusable Chatbox-derived
provider/conversation layer remains separate from Android-only privileged interfaces.

Read AGENTS.md before work; keep downloads in .tools/.cache/.research/.models. Use
scripts/yachiyo-env.ps1 for package and Android commands. Preserve other agents' uncommitted
work and existing Codex configuration. Never commit keys, signing material or model weights.
No automatic release or Git mutation is authorized merely by reading these memories.

For exploration, use Serena find_symbol/get_symbols_overview, then find_referencing_symbols.
Use native Codex tools/apply_patch for edits. The MCP is pinned to this project, read-only, with
free local LSP and no shell execution or project-switch tool. Memories are curated notes,
not a source of truth; verify current source and refresh relevant memories after a milestone.

Verification: smallest relevant test first; business Android milestones require the AGENTS.md
host gate and device-sensitive work requires Android 11/13/15-16 smoke tests. Infrastructure
setup alone does not require rebuilding the app. Do not call unsupported LSP languages successful.

For Ubuntu installation, plugin permissions, download progress and command lifecycle read
`mem:architecture/ubuntu-plugin-installation`. For the v0.0.27 release, CI fixes,
dependency updates and device acceptance read `mem:verification/release-0-0-27`.
