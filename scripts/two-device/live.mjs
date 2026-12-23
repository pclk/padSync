// Live following, measured: how soon the Mac starts following an iPad that scrolls straight after
// opening, how smooth its scroll is while the iPad scrolls (stalled screen frames), and whether "Sent to
// AI" moves during the scroll. Uses the room's sync config, so it sets Scroll follow first (FOLLOW_MS,
// default 33: live 30 fps). Run against a local Worker (README.md): node scripts/two-device/live.mjs
import { pathToFileURL } from "node:url";
import { BASE, createRoom, seedNotebook, until, wait } from "./devices.mjs";

export async function run(roomArg) {
  const followMs = Number(process.env.FOLLOW_MS ?? 33);
  const owns = !roomArg;
  const room = roomArg ?? await createRoom("live", { base: BASE, fastSync: { followMs, liveInkMs: 33, debounceMs: 50, editSyncMs: 0 } });
  const restoreFollow = !owns && process.env.FOLLOW_MS ? await room.setSyncConfig({ followMs }) : null;
  const failures = [];
  const check = (ok, what, detail = "") => {
    console.log(`${ok ? "✓" : "✗"} ${what}${detail ? ` (${detail})` : ""}`);
    if (!ok) failures.push(what);
  };

  const sections = Array.from({ length: 14 }, (_, i) => ({
    concept: `T${i + 1}`,
    title: `Topic ${i + 1}`,
    body: `<section data-concept="T${i + 1}" data-title="Topic ${i + 1}"><h2>Topic ${i + 1}</h2>${`<p>${"Lorem ipsum dolor sit amet. ".repeat(14)}</p>`.repeat(5)}</section>`,
  }));

  let mac, ipad, close = async () => {};
  // Scrolls the iPad page smoothly for `ms` at `px` a frame, like a finger flick held steady.
  const ipadScroll = (ms, px) => ipad.page.evaluate(([dur, stepPx]) => new Promise((done) => {
    const t0 = performance.now();
    const step = () => {
      window.scrollBy(0, stepPx);
      if (performance.now() - t0 < dur) requestAnimationFrame(step);
      else done();
    };
    requestAnimationFrame(step);
  }), [ms, px]);
  // Records the Mac's scroll position every screen frame until stopped.
  const startRecording = () => mac.page.evaluate(() => {
    window.__ys = [];
    window.__rec = true;
    const step = () => { window.__ys.push(window.scrollY); if (window.__rec) requestAnimationFrame(step); };
    requestAnimationFrame(step);
  });
  const stopRecording = () => mac.page.evaluate(() => ((window.__rec = false), window.__ys));
  const sentSection = () => mac.page.evaluate(() => {
    const badge = [...document.querySelectorAll("[data-section-id]")].find((el) => /Sent to AI/.test(el.textContent ?? ""));
    return badge?.getAttribute("data-section-id") ?? null;
  });

  try {
    ({ mac, ipad, close } = await room.devices());
    const { id } = await seedNotebook(room, { title: "Live follow check", doc: "check/live", sections });
    // 1. Both open the notebook; the iPad starts scrolling at once. When does the Mac start to move?
    await Promise.all([
      ipad.page.goto(`${room.base}/notebook?id=${id}`, { waitUntil: "load" }),
      mac.page.goto(`${room.base}/notebook?id=${id}`, { waitUntil: "load" }),
    ]);
    await Promise.all([
      until(() => ipad.page.$("[data-section-id]"), 20_000),
      until(() => mac.page.$("[data-section-id]"), 20_000),
    ]);
    await Promise.all([room.waitForWs(ipad.page, 10_000), room.waitForWs(mac.page, 10_000)]);
    const startY = await mac.page.evaluate(() => scrollY);
    const scrolling = ipadScroll(1500, 6);
    const moved = await until(async () => (await mac.page.evaluate(() => scrollY)) > startY + 20, 15_000);
    await scrolling;
    check(!!moved && moved.ms < 3000, "Mac starts following an iPad that scrolls straight after opening", moved ? `${moved.ms} ms` : "never moved");
    // Wait until both scroll positions settle instead of sleeping 2.5 s.
    let lastPair = "";
    await until(async () => {
      const pair = `${Math.round(await ipad.page.evaluate(() => scrollY))}:${Math.round(await mac.page.evaluate(() => scrollY))}`;
      const same = pair === lastPair;
      lastPair = pair;
      return same;
    }, 3_000, 120);

    // 2. Smoothness while the iPad scrolls steadily: share of screen frames where the Mac didn't move.
    await startRecording();
    await ipadScroll(2500, 5);
    await wait(300);
    const ys = await stopRecording();
    // Only the stretch where the Mac was moving: from its first move to its last.
    const steps = ys.slice(1).map((y, i) => y - ys[i]);
    const first = steps.findIndex((d) => d !== 0), last = steps.length - 1 - [...steps].reverse().findIndex((d) => d !== 0);
    const moving = first < 0 ? [] : steps.slice(first, last + 1);
    const stalls = moving.filter((d) => d === 0).length;
    const share = moving.length ? stalls / moving.length : 1;
    const biggest = Math.max(0, ...moving);
    check(moving.length > 30 && share < 0.15, "Mac scroll is smooth while the iPad scrolls", `${moving.length} frames moving, ${(share * 100).toFixed(0)}% stalled, biggest step ${biggest.toFixed(0)} px`);

    // 3. "Sent to AI" follows during the scroll, not only once it stops: scroll fast across several
    // sections and look at which one it marks while the iPad is still moving.
    await mac.page.mouse.click(400, 500); // the Mac's page stays put, so only the mark can move
    const marks = [await sentSection()];
    const fast = ipadScroll(3000, 25);
    for (let i = 0; i < 6; i++) {
      await wait(450);
      marks.push(await sentSection());
    }
    await fast;
    const changes = new Set(marks.filter(Boolean)).size;
    check(changes >= 3, '"Sent to AI" moves while the iPad scrolls', marks.map((s) => s?.slice(0, 4) ?? "-").join(" → "));
  } finally {
    await close();
    await restoreFollow?.();
    if (owns) await room.close();
  }
  if (failures.length) throw new Error(`${failures.length} failed: ${failures.join("; ")}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  run().catch((err) => { console.error(err.message ?? err); process.exit(1); });
}
