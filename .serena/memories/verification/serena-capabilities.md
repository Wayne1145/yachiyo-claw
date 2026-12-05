# Serena capabilities and limits

Verified on Windows 11, 2026-10-11, project D:/yachiyochat.
Official PyPI serena-agent 1.7.0; official source tag v1.7.0, commit
949a27ef1e5fda1a6e7b561e777bcece345c6ffd. Python 3.13.12.
The CLI's fd90b9c5-dirty suffix is the enclosing application Git revision, not a
modified Serena distribution. MCP serverInfo.version 1.28.1 is the MCP library version.

TypeScript: local typescript-language-server 5.1.3 / TypeScript 5.9.3. Actual MCP lookup
finds processStreamChunk at stream-chunk-processor.ts:40 and references in ordinary chat
orchestration.ts:264, taskSessionActions.ts:552 and stream-chunk-processor.test.ts.
Previously, generated release/app/dist JS exceeded TypeScript's 20MB non-TS source limit
and disabled semantic analysis. Development tsconfig exclusions fix that without business edits.

Java: free Eclipse JDTLS from Red Hat java VSIX 1.54.0-923, running workspace JDK 21.
Actual YachiyoSandboxService class/method discovery and local references work.
Cross-file completeness must be corroborated; disabled automatic Gradle/Maven import means
Android dependency/type resolution is NOT certified. This avoids running build scripts or
importing toolchains/upstream projects as part of retrieval-only Java exploration.

Kotlin: free standalone JetBrains Kotlin LSP 263.6379.0, still an experimental upstream backend.
Actual LiteRtLmRunner object and jsonValue method discovery and file-local references work.
The Java callers of the Kotlin object were not returned. Do NOT infer no callers from an
empty Kotlin reference result; use rg and Java LSP. Full Android Gradle type resolution is
NOT certified. Serena's original direct-CDN URL returned 404; the official signed-redirect
download entry point and published SHA256 were used instead.

Index snapshot: TypeScript/JavaScript 1084, Java 125, Kotlin 2 (1211 files).
MCP provides 11 retrieval tools only: no shell, edits, memory mutation or project switching.
Use native Codex edits and update curated memories explicitly with apply_patch.
Verification evidence: .cache/serena/mcp-verification-{typescript,java,kotlin}.json and
corresponding mcp-stderr logs. Re-run scripts/verify-serena.py after infrastructure upgrades.
No APK build/device validation or full Android type analysis is implied by this setup.
