// The localStorage keys that make up one device's settings, backed up per kind of device
// (src/lib/device-settings.ts). Plain data, so the server can check a backup against it too.
export const DEVICE_SETTING_KEYS = [
  "padsync.rail",
  "padsync.prompts",
  "padsync.gestures",
  "padsync.gestureTuning",
  "padsync.lasso",
  "padsync.tool",
  "padsync.toolSidebar",
  "padsync.panel",
  "padsync.follow",
  "padsync.layoutMode",
  "padsync.layoutIdleMs",
  "padsync.theme",
  "padsync.showCopyButtons",
  "padsync.sectionSpan",
  "padsync.dialogueAudio",
  // Card scheduling (plan 3.3): retention and the one daily new-card allowance, per device.
  "padsync.cards.retention",
  "padsync.cards.newPerDay",
] as const;
export type DeviceSettingKey = (typeof DEVICE_SETTING_KEYS)[number];
