import { recordLag } from "./lags";
import { clockKnown, onRoomFrame, sendRoomFrame, serverNow, type RoomFrame } from "./sync-socket";
import type { PresenceData } from "./types";

// Live scroll-follow: while the iPad scrolls, where it is goes over the sync socket every few tens of
// milliseconds (Settings → Performance "Scroll follow", followMs), so a following Mac scrolls with it.
// The room passes these frames on and never stores them (worker/src/index.ts). The saved presence row
// still says where the iPad is for a device that opens the notebook later; with live frames on, it is
// written once the scrolling stops instead of every 800 ms.

export interface ViewFrame extends RoomFrame, PresenceData {
  t: "view";
  notebookId: string;
}

/** Sends the iPad's place at most every `intervalMs`, the latest one last, so the follower ends where it stopped. */
export class LiveViewSender {
  private last = -Infinity;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private latest: (() => PresenceData | null) | null = null;

  constructor(private notebookId: string) {}

  /** `read` is called when the frame goes, so a delayed frame carries where the page is by then. */
  update(intervalMs: number, read: () => PresenceData | null) {
    this.latest = read;
    if (!intervalMs || this.timer) return;
    const wait = this.last + intervalMs - performance.now();
    if (wait <= 0) this.flush();
    else this.timer = setTimeout(() => { this.timer = null; this.flush(); }, wait);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private flush() {
    const data = this.latest?.();
    if (!data) return;
    const frame: ViewFrame = { t: "view", notebookId: this.notebookId, ...data, at: clockKnown() ? Math.round(serverNow()) : data.at };
    if (sendRoomFrame(frame)) this.last = performance.now();
  }
}

/** Hears the iPad's live place in this notebook; returns the unsubscribe. */
export function watchLiveView(notebookId: string, onView: (data: PresenceData) => void) {
  return onRoomFrame((raw) => {
    if (raw.t !== "view") return;
    const f = raw as ViewFrame;
    if (f.notebookId !== notebookId || f.deviceKind !== "ipad" || typeof f.offsetY !== "number") return;
    if (clockKnown() && typeof f.at === "number") recordLag("follow", serverNow() - f.at);
    onView({ device: f.device, deviceKind: f.deviceKind, sectionId: f.sectionId, offsetY: f.offsetY, ...(f.view ? { view: f.view } : {}), at: f.at });
  });
}
