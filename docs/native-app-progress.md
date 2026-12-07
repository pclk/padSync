# Native app: progress

Tracks the work orders of docs/native-app-plan.md as they land on the `native-app` branch. Each
entry: what landed, how it was checked, what's left. Device-only checks (physical iPad/iPhone,
Pencil, camera) are listed as pending for the owner.

| Step | State | Notes |
| --- | --- | --- |
| 0.3 Golden fixtures | done | `tests/golden/*.golden.ts` → `ios/Packages/PadModel/Tests/PadModelTests/Golden`; `npm run golden:update`, `npm run check:golden` |
| 1.1 PadModel package | done (partial) | Pure logic lives in `ios/Packages/PadModel`. Store/Sync stay in the app target (moving them is a no-behaviour refactor, deferred). |
| 3.3 FSRS-7 port | done | Matches ts-fsrs 6.0.0 on 60 histories, due to the ms |
| 3.7 Library logic | done | `Library.swift`, goldens incl. collation |
| 2.1 Worker native auth | done | `worker/src/api/native-auth.ts`, tests in `tests/worker-native-auth.test.ts` |
| 2.2 iOS sign-in | done (core) | `Account.swift`; sign-in UI in Settings (shell) |
| 1.6 Legacy migration | done | `LegacyMigration.swift`, reader tested on real WebKit IndexedDB |
| 5.x Shell | in progress | |
| 6.1 iPad library | in progress | |
| 6.3 PDF import | done (native) | EPUB pending (W-3.8b) |
| 3.8b EPUB import | pending | |
