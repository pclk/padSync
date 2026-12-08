# Native app: compatibility manifests

Plan step 0.7: every wire or format change the native app makes, with who produces and reads it,
which old and new shapes are accepted, the order it deploys in (Worker first, then tolerant readers,
then producers) and how far it can be rolled back.

## 2.1 Native auth (`Authorization: Session-Token`)

- Producer: `ios/PadSync/Account/Account.swift`. Consumers: `worker/src/api/native-auth.ts`, `router.ts`.
- Old shapes: the browser `padsync_session` cookie keeps working unchanged; the hybrid app's copied cookie too.
- Order: Worker (new routes, caller parsing) → app build that signs in natively.
- Rollback: an older app keeps using the cookie; native sessions just expire (30 days) or are revoked.

## 1.4 `device.phone` preferences (D7)

- Producer: the native iPhone app (`DeviceSettingsStore.prefKey`) and the web on an iPhone (`deviceKind()`).
- Consumer: `worker/src/api/account.ts` (`PREF_SCHEMAS`, per-setting merge).
- Old shapes: `device.ipad` and `device.desktop` unchanged. An older Worker answers 400 to `device.phone`;
  the app keeps the change pending (it is retried, never lost).
- Order: Worker → web (`DeviceKind` gains `phone`) → app build.
- Presence: the web on an iPhone now says `deviceKind: "phone"`; capture targets, live follow and the
  library's "on your iPad" read only `ipad`/`desktop`, so phone activity never takes over following.
- Rollback: removing the key from the Worker makes phone backups 400 again; data stays on devices.

## 3.3 Card scheduling settings as device settings

- Keys `padsync.cards.retention` and `padsync.cards.newPerDay` join `DEVICE_SETTING_KEYS`.
- Producers: web `useSetting` (already wrote them locally), native `CardsModel`.
- Consumer: Worker prefs schema (strict per key: an older Worker refuses the whole backup with these
  keys, so the Worker deploys first).
- The new-card allowance is one across notebooks per device per local day (§11 decision 6), in both runtimes.

## Sync: cursor marks and a new generation on a proven restore (FT-003 scenario 3)

- Producer: `worker/src/core.ts` (`SyncResult.mark`, `Broadcast.mark`, the snapshot's `mark`; a
  new generation when a cursor of this generation is past the head).
- Consumers: `src/lib/sync.ts` and `ios/Packages/PadData` (`AppDatabase.keepMark`, `SyncEngine.preparePush`),
  which keep the mark with its cursor and send it back with `since`.
- Old shapes: a request without `mark` is checked as before (generation and `since > head` only); an
  old client ignores `mark` in replies and frames. An old client of the same generation past the
  head now also rotates the generation, which only makes other devices pull again.
- Order: Worker first (it accepts and sends `mark`), then the web and app builds that send it.
- Rollback: an older Worker ignores the unknown `mark` field (zod strips it) and answers as before.
