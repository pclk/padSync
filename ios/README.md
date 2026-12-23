# padSync for iPad and iPhone

The iPad is the main study and writing device. The iPhone is for card
review, approvals, captures and remote control of Mac jobs. Both run the same Swift
app, store changes locally and sync when connected. The shared packages
[PadModel](Packages/PadModel/) and [PadData](Packages/PadData/) also serve
the Mac.

On iPhone, sign in to the same account as the Mac. Open **Jobs → +**, choose
a course and start **Scan folder** or **Process pending files**. To choose
individual files, use **Process selected files → Choose files**, review the
selection and confirm the count. Open the job for the file list, live steps
and per-file results. The Mac app
prepares the job by default. Choose **Desktop browser** if you manage that
course in a tab. Check recent Mac activity and the synced pending file count.
Open a job to pause or resume a run, review pages or cancel work. **Retry**
prepares a new scan or processing request for you to confirm. Job controls
require a connection.

Start with [the iOS app chapter](../docs/developer/06-ios.md) for PencilKit,
printed layouts, offline packs and recovery. The app uses WebKit in limited
places, including recovery from older builds and isolated course previews and chat replies.
The renderer under `ios/PadSync/Renderer/` ships with the Mac.

## Build and run

Install Xcode with iOS 26 support and add your Apple ID under **Settings →
Accounts**. Run commands from the repository root.

```bash
brew install xcodegen
npm ci
(cd ios && xcodegen)
open ios/PadSync.xcodeproj
```

Choose the PadSync scheme and an iPad or iPhone simulator, then press ⌘R.
Regenerate the project after pulling changes to its sources, `ios/project.yml` or the shared chat renderer. XcodeGen builds the offline reader with Node.

## Install on a device

1. Copy `ios/Config/Local.xcconfig.example` to `ios/Config/Local.xcconfig`
   and enter the signing team's id as `DEVELOPMENT_TEAM`.
2. Enable Developer Mode in **Settings → Privacy & Security** on the device.
   Connect by USB, unlock it and trust the Mac.
3. List the available devices and install the relevant targets. Use
   `--targets ipad` or `--targets iphone` for just one.

```bash
node .claude/skills/ship/scripts/install.mjs --list
node .claude/skills/ship/scripts/ship.mjs --targets ipad,iphone --config Release
```

If prompted on first launch, trust the developer under **Settings → General
→ VPN & Device Management**. A Personal Team build needs periodic
reinstallation. Rebuild with the same app identity to keep local data.

## Test

```bash
swift test --package-path ios/Packages/PadModel
swift test --package-path ios/Packages/PadData
node .claude/skills/verify/scripts/verify.mjs --run --only ios-unit
```

Set `PADSYNC_IOS_SIMULATOR` to an available iPad simulator UDID to override
the verifier's default. For changes to sync or recovery, follow the
[two-device setup](../scripts/two-device/README.md) and
[native harness instructions](../docs/developer/12-testing-and-operations.md).
A simulator can exercise storage and sync. Check Pencil feel and hardware
gestures on a physical iPad.
