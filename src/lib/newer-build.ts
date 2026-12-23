// A course run takes up to an hour and its pages are made for the app that asked for them, so a page
// still on the previous build (public/sw.js serves it until "Reload") updates before it starts one.

/** UpdatePrompt shows its bar again when it hears this, even after "Later". */
export const UPDATE_WANTED = "padsync-update-wanted";

/** Whether a newer padSync is downloaded, or arrives within `ms`, while this page runs the old one. */
export async function newerBuild(ms = 6000): Promise<boolean> {
  const sw = typeof navigator === "undefined" ? undefined : navigator.serviceWorker;
  // The first install has no older build to replace.
  if (!sw?.controller) return false;
  const look = async () => {
    const reg = await sw.getRegistration();
    if (!reg) return false;
    if (!reg.waiting && !reg.installing) await reg.update();
    const next = reg.installing;
    if (next) await new Promise<void>((done) => next.addEventListener("statechange", () => { if (next.state !== "installing") done(); }));
    return !!reg.waiting;
  };
  return Promise.race([look().catch(() => false), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);
}

/** Refuses to start a run from an old page, and offers the reload. */
export async function requireNewestBuild() {
  if (!(await newerBuild())) return;
  window.dispatchEvent(new Event(UPDATE_WANTED));
  throw new Error("A new version of padSync is ready. Press Reload, then start this again, so its pages come out complete.");
}
