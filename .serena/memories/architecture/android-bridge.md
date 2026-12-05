# JS to Android bridge map

Snapshot: 2026-10-11, fd90b9c5.
Typed native wrappers: src/renderer/platform/native/yachiyo_agent.ts,
yachiyo_device_access.ts, yachiyo_sandbox.ts, yachiyo_model_manager.ts,
yachiyo_downloads.ts, yachiyo_memory.ts and yachiyo_scheduler.ts.
Capability gating: src/renderer/platform/native/feature-gated-plugin.ts.
Platform adapters: src/shared/types/adapters.ts and renderer platform/mobile_platform.ts.
Capacitor registerPlugin names, TS payload contracts and Java plugin method names must agree.

Native implementation: android/app/src/main/java/io/github/yachiyoclaw/.
Sandbox lifetime: sandbox/YachiyoSandboxService.java and related sandbox/plugin/process factory.
Native model owners: model/LiteRtLmRunner.kt and model/GgufRunner.kt. Model engines return tool
requests; native inference must never execute phone or workspace tools directly.

Renderer disappearance/process death is not the same as service lifetime. Check native task
persistence/recovery and foreground service constraints before promising headless execution.
Validate listener cleanup, async resolve/reject and serialized payloads on both ends of a bridge.
Use Java/Kotlin LSP only where real project parsing is verified; parsing does not prove Android
Gradle build/import or device runtime correctness.
