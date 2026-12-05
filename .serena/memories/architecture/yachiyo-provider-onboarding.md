# Dynamic Yachiyo provider onboarding

2026-10-24 / local0.0.26: no fixed upstream model IDs or provider catalog.
YACHIYO_DEFAULT_MODEL is intentionally empty (not discovered). Homepage
YachiyoApiOnboarding -> AndroidAppShell.handleApiKeySubmit only commits a trimmed
nonempty key via persistSettingsPatch. Never block saving on /models or chat probes.

AndroidAppShell's separate key-change effect -> mobile/yachiyo-model-refresh.ts ->
fetchYachiyoModels -> authenticated GET at the fixed configured /v1/models host.
createYachiyoApiSettingsPatch and selectYachiyoChatModelId merge retained per-ID
transport metadata, replace the list and select a current chat model. Preserve a
still-listed model, other providers' defaults and all nonempty conversation history.
Only unused Yachiyo drafts adopt a replacement. Ignore stale key/unmounted results.
Metadata uses normal encrypted settings persistence, not a second async credential
commit. No model-list failure rolls back the saved key. Headless snapshots do not
start without a selected model.

Tests: yachiyo-model-refresh.test.ts, android-app-shell.test.ts,
YachiyoApiOnboarding.test.tsx, shared/providers/definitions/yachiyo.test.ts.
Evidence: docs/development/YACHIYO-ONBOARDING-20261024.md. MuMu was offline;
independent Android13 verified offline save, stubbed discovery and restart retention.
