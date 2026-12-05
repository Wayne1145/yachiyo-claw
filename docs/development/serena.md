# Serena local code-navigation setup

Installed and verified on 2026-10-11 for `D:\yachiyochat`. This is development infrastructure,
not an app feature or a release. Business source and `AGENTS.md` remain unchanged.

## Versions and provenance

| Component | Installed version |
| --- | --- |
| Official `serena-agent` PyPI package | 1.7.0 |
| Official source checkout | tag v1.7.0, commit 949a27ef1e5fda1a6e7b561e777bcece345c6ffd |
| Workspace Python / existing uv | 3.13.12 / 0.10.6 |
| TypeScript LSP / TypeScript | typescript-language-server 5.1.3 / 5.9.3 |
| Java LSP distribution / system JDK | Red Hat java VSIX 1.54.0-923 / Temurin 21.0.11 |
| Kotlin LSP | free standalone JetBrains 271.2085.0, experimental |
| Codex CLI used for registration | 0.157.0 |

Serena's CLI dynamically appends the enclosing repository's `fd90b9c5-dirty` revision to its
version string. The installed package version is 1.7.0; the separate official source checkout
is untouched. MCP `serverInfo.version` reports the MCP library version (1.28.1), not Serena.
No paid IDE plugin, API key or cloud indexing service is used. LSP processing and caches are local;
this does not change the normal data handling of the user's chosen Codex model/client.

## Configuration locations

- Active Codex registration: `C:\Users\Wayne\.codex\config.toml`, `[mcp_servers.serena_yachiyo]`.
- Equivalent project-scoped configuration: `.codex/config.toml`; it requires an already trusted
  project. No Codex project-trust setting was added. The user-level registration works independently.
- Pinned launch environment: `scripts/serena.ps1`; project path is absolute, not inferred from cwd.
- Project languages, source scope and exclusions: `.serena/project.yml`.
- Runtime Serena configuration: `.cache/serena/serena_config.yml`; bootstrap templates under
  `.serena/config/` are copied only when the private runtime files are missing.
- Curated topic memories: `.serena/memories/`.
- Index cache: `.serena/cache/` (Git-ignored); LSP resources, logs and temporary files under
  `.cache/serena/`. Python and installed packages under `.tools/uv-python` and `.tools/uv-tools`.
- Original Codex configuration backup: `.cache/serena/codex-config-before-serena.toml`.
  This private file can contain credentials; never publish it.

The official Codex MCP CLI adds only the new server. Existing model, plugin and node_repl settings
are semantically preserved (the CLI omits the old empty `args=[]` field). `AGENTS.md` and the
pre-existing untracked `.workbuddy/` were not altered. Startup/tool timeouts are 180/300 seconds.
Restart/reopen the project task to refresh the current Codex tool inventory; registration alone
cannot inject new tools into an already running conversation.

## Scope and safeguards

Serena uses the free LSP backend and 11 read/navigation tools. No shell, source-editing,
memory-writing or project-switching tools are exposed. Native Codex tools remain responsible
for explicit edits. Source workspaces are `src` and `android`. Dependencies, .git, developer
configuration, research/toolchain caches, builds, signing credentials and model weights are excluded.
Credential-handling source code is retained; actual credential files are excluded.

`tsconfig.json` excludes toolchains/caches and `release/app/dist`. That generated JS previously
exceeded the TypeScript language service's 20MB limit, making references fail with `No Project`.
These development-only exclusions restore semantic navigation without changing application logic.

`scripts/serena-local.py` calls the official pinned CLI without modifying the installed distribution.
A narrow, version-checked JDTLS initialization adapter respects the selected workspace folders,
adds cache/build exclusions and disables automatic Java Gradle/Maven imports. Serena 1.7.0 otherwise
hard-codes the repository root for JDTLS and scans downloaded upstream projects. This is a
retrieval-only configuration, not complete Android dependency/type resolution. Review the adapter
when upgrading Serena. Do not run multiple independent Java LSP clients against the same cache
concurrently; JDTLS workspace locking can conflict.

## Actual verification and limits

The full symbol index contains 1,211 files: 1,084 TS/JS, 125 Java, 2 Kotlin.
Acceptance uses an independent MCP stdio client, not textual grep pretending to be an LSP result.

| Language | Actual source checks | Limits |
| --- | --- | --- |
| TypeScript | processStreamChunk definition and cross-file references in chat, Agent and tests | Tested source queries; not blanket proof of every LSP operation |
| Java | YachiyoSandboxService definition, local references and cross-file references in YachiyoSandboxPlugin | Full Android dependency resolution not certified |
| Kotlin | LiteRtLmRunner/jsonValue definitions and file-local references | Java callers are not returned; full Android dependency resolution not certified |

The five architecture/workflow memories cover conversation linking, Agent and Tool Broker policy,
atomic persistence/concurrency, and typed JS-to-Android bridges. A sixth memory records verification
limits. `list_memories` and `read_memory(architecture/persistence-and-concurrency)` succeed through
MCP. The v0.0.23 token-estimation/assistant-placeholder race is explicitly recorded as an invariant.

`pnpm check` passes using `scripts/yachiyo-env.ps1`. No app version change, APK rebuild, device
smoke test, commit, push or release is part of this infrastructure-only task.

## Recheck and maintain

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/serena.ps1 --version
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/serena.ps1 project index D:\yachiyochat --timeout 30 --log-level WARNING
& .tools\uv-tools\serena-agent\Scripts\python.exe scripts\verify-serena.py --language typescript
& .tools\uv-tools\serena-agent\Scripts\python.exe scripts\verify-serena.py --language java
& .tools\uv-tools\serena-agent\Scripts\python.exe scripts\verify-serena.py --language kotlin
```

Run the probes sequentially, not simultaneously. They verify MCP results, exclusions and the
retrieval-only tool set, return nonzero on failed required checks, and retain JSON evidence under
`.cache/serena/`. Empty cross-language references must not be treated as proof of no callers.
Read `.serena/memories/project/overview-and-workflow.md`, then the relevant topic, before changes.
After changing architecture, refresh the affected memory with its date and verified source entries.
Follow the normal AGENTS.md build/device gates for business changes; Serena is not a substitute.

For reinstall, pin `serena-agent==1.7.0` and keep UV tool/Python/cache paths in `.tools`/`.cache`.
The active Java paths point to the VSIX's extracted `extension/server` and Lombok, using the workspace
JDK rather than its bundled JRE. The Windows x64 Kotlin server is extracted to
`.tools/kotlin-lsp-271.2085.0`. The official ZIP has SHA-256
`da210a7d84a06f855b8b7b04c5bd54936d270e79f3ea13a9c6ddc2f1046b2a98`.
On 2026-11-22 the old Kotlin backend logged `This build of kotlin-server has expired` and
exited during initialization. Serena 1.7.0 then stopped its Java and TypeScript servers too.
If the symptom recurs, check which backend produces the first startup error. For another Kotlin
expiry, verify the new standalone ZIP against the checksum on the official release page,
extract it to a new workspace directory, and update both Kotlin pins in `.serena/project.yml`.
The three MCP probes passed sequentially on 2026-11-22 with all three language servers enabled.
The Kotlin server reported unavailable generated Capacitor dependency JARs during import. Its
`LiteRtLmRunner/jsonValue` query returned local references, and its class-level query returned
no Java caller. The Java probe separately returned Java-to-Java references from the plugin.
Changing the checkout location requires reviewing the absolute Codex, Java, Kotlin and Maven paths.

Primary references: official Serena v1.7.0 source/docs in `.tools/serena-src`,
[Serena repository](https://github.com/oraios/serena),
[Codex MCP documentation](https://developers.openai.com/codex/mcp/), and the
[official Kotlin LSP release](https://github.com/Kotlin/kotlin-lsp/releases/tag/kotlin-lsp/v271.2085.0).
