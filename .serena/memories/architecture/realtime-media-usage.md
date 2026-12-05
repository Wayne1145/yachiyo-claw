# Realtime, media and usage — 2026-10-23 development snapshot

Baseline fd90b9c5; live-provider acceptance is pending user credentials. Full notes:
docs/development/REALTIME-MEDIA-USAGE.md. This memory was updated through native
file editing because this project's Serena configuration deliberately disables memory-write tools.

Interactive entry: AndroidInteractive.tsx -> useInteractiveRealtime.ts ->
mobile/realtime-runtime.ts -> native media/YachiyoRealtimePlugin.java.
Actual PCM audio travels over authenticated WSS; never run normal ASR/chat/TTS alongside it.
Keystore context realtime/credentials/v1; no query-string keys. OpenAI Realtime GA
and DashScope Qwen Omni have separate schemas/rates/history types. User-requested
Qwen3.8-Omni-Flash-Realtime is an editable template, not confirmed available.
New OpenAI Live session.start protocol is not implemented by these adapters.

realtime-context.ts reuses feature lifecycles, buildToolsForSession and broker-wrapped
executors. Preserve parameter approval/audit. Realtime validates tool arguments,
deduplicates call IDs, returns errors, then resumes. Normal Agent loops were changed
only for additive usage accounting. Backgrounding/leaving ends the call.
Transcripts and tool outcomes persist to the linked chat/task. realtime-history.ts
preserves timestamps/order when ASR arrives late or final text replaces partial text.
Camera is synchronously bound before the first Agent request; recheck revocation after
approval, and wait briefly for a live frame. Continuous video is per-call consent, <=1fps.

Live2D Android 1.5 DPR cap removed: high2.5, nativeDPR, supersample4, GPU limit/fallback
still apply. Source texture atlases are4096x4096; rendering cannot invent extra detail.
Actual framebuffer dimensions are displayed in quality settings.

usage-statistics.ts: metadata only,90 days/10k; per-step plus only unreported final
residual, never double totals. Every regeneration gets a unique accounting ID.
Reasoning/cache are subsets; cache-rate denominator includes only actual reports.
HeadlessAgentRuntime writes via YachiyoUsagePlugin; usage UI merges by ID.
sub2api endpoints: /v1/sub2api/billing multiplier, /v1/usage wallet/quota/subscription.
Yachiyo host remains fixed. Unsupported endpoints mean unknown, not zero.

BackgroundBrowser.java is an offscreen UI-thread WebView, without a Capacitor bridge.
It is not full desktop Chromium/Playwright. Agent DOM operations no longer launch
Activities; explicit preview uses ControlledWebViewActivity with address/navigation.
Keep BrowserNavigationPolicy, SafeBrowsing, file/content restrictions and broker checks.
workspace_preview defaults to registration only; open=true requests approval before visible UI.
Parse browser wait's ready flag from object JSON. Landscape breakpoint is480 CSSpx,
because1920x1080 at3.5DPR is only549 CSSpx wide and otherwise hides the character.

Serena TS/Java symbol overviews and RealtimeCall references were queried successfully.
This does not imply full Gradle Android type resolution or Kotlin->Java reference support.
Host gates, available MuMu Android12 smoke, real-provider tests and Android11/13/15-16
acceptance must be reported separately; never claim the unavailable tests passed.
Selective rollback baseline: .cache/checkpoints/20261023-interactive/.
Preserve pre-existing .serena/.codex/.workbuddy/.gitignore/tsconfig changes.

2026-10-24 UI follow-up (0.0.24, not published): interactive mode selector has
chat/agent/realtime, always enabled/visible. Realtime hides typing and replaces it
with RealtimeVoiceControls. Switching away closes the call. Missing credentials
open a configuration dialog with a settings route and a dismiss action.
Input mute is separate from output mute; YachiyoRealtimePlugin sends silence,
not captured samples, while muted. Native RMS meter events are bounded to 10Hz.
RealtimeVadControl overlays a live level below a threshold range; local preview
is explicit, releases tracks on close, and never runs alongside native capture.
Threshold is normalized/persisted, debounced and sent as a provider-specific VAD
session update. GA updates include session.type=realtime. Local meter is a guide,
not calibrated to server speech probability. Dynamic camera enable still requires
per-call consent. useVersion exposes native version before remote update checks.

Live-provider verification follow-up: MuMu received session.updated and completed
one short answer with native PCM playback using qwen3.8-omni-flash-realtime / Tina.
The earlier display-case model ID stalls initialization; Cherry is rejected at
generation time for this model. Version 0.0.25 defaults use the verified pair.
normalizeRealtimeSettings repairs only this known official DashScope template,
not custom gateways, other models or explicitly selected different voices.
Microphone ASR and camera round trips are still not certified by this short test.

Final v0.0.25 follow-up: ensureRealtimeToolTask prepares internal tools regardless
of the previous chat/Agent UI mode, without granting phone control or changing
approval policy. Realtime settings hide ordinary model/reasoning selectors.
MuMu live Qwen sandbox_bash -> one-shot approval -> printf marker / exitCode0 ->
function_call_output -> assistant continuation passed. ARM-translated PRoot failed;
installing the same universal APK with --abi x86_64 fixed the emulator runtime.
Sandbox status now reports the actual process ABI. Final signed Release built and
installed preserving data, signer matched official v0.0.23. Android11/13/15 Realtime
settings smoke passed; Android11 WebView83/software-GPU Live2D did not pass.
See docs/releases/v0.0.25-validation.md for final evidence and remaining limits.

Late release safeguard: GitHub reports existing Capacitor internal HTTP proxy
document-navigation vulnerability. YachiyoNavigationGuardPlugin, registered in
MainActivity, returns true only for decoded /_capacitor_http_interceptor_ prefixes;
other paths defer to Capacitor. Upstream workaround, not a dependency upgrade.
5 regression cases and MuMu app-origin navigation interception passed. Native
suite now131 tests/41 suites, log gate125 files. Existing dependency alerts remain.
