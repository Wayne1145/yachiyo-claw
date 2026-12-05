# Persistence and concurrency regression invariants

Snapshot: 2026-10-11, fd90b9c5.
Task persistence: src/renderer/storage/TaskSessionStorage.ts/IndexedDBTaskSessionStorage.
Its update(id, updates) supports a functional patch and reads/patches/writes in one IndexedDB
readwrite transaction. Store layer: src/renderer/stores/taskSessionStore.ts/updateTaskSession.
Ordinary conversation state: src/renderer/stores/chatStore.ts and session orchestration.

Token estimation: src/renderer/packages/token-estimation/result-persister.ts/ResultPersister.
Patch token metadata against the latest messages, never persist an old whole-message array.
v0.0.23 fixed a race where token estimation erased the newly inserted assistant placeholder
while the provider kept streaming, leaving invisible output and apparent non-responsiveness.
Preserve newest content, placeholder IDs and live stream state when asynchronous persistence
completes. Add a regression test for any persistence or streaming change affecting this path.

Chat/task synchronization is another writer; review conversation-sync.ts when modifying message
merges. Treat cancellation, tool failures, navigation and late callbacks as concurrent events.
