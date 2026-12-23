// Canonical layout artifacts (docs/native-app-plan.md §6.2, steps 4.2–4.4), signed in against a
// local Worker: a page of printed content on the native iPad draws its own layout until it has ink;
// the first stroke makes that layout the revision's artifact (vector PDF + geometry) on the Worker;
// reopened, the page draws the artifact; the Mac's copy of the section names the same revision and
// can fetch the same artifact; a later producer is refused.
// Run with `npm run build` done (see README.md):  node scripts/two-device/artifacts.mjs
import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checker, harness, until, wait } from "./native-harness.mjs";

// The iPad lays pages out natively: WebKit left the app in Phase 12 (fb61c509). WEBKIT=1 checks
// the old WebKit renderer's producer instead.
const native = !process.env.WEBKIT;
const ipadProducer = native ? "native-ios:" : "webkit-ios:";
const line = (y, x0 = 160) => Array.from({ length: 16 }, (_, i) => [x0 + i * 14, y + Math.sin(i / 3) * 10]);
const blocks = [
  { type: "markdown", text: "Evaluate $\\int_0^1 x e^x\\,dx$ by parts, then check it with $\\frac{d}{dx}\\left(xe^x - e^x\\right) = xe^x$. A long paragraph wraps over several lines so the line geometry has something to record, with **bold**, *italic* and `code`." },
  { type: "steps", title: "By parts", blankWhy: true, steps: [{ text: "Choose $u = x$", why: "it gets simpler when differentiated" }, { text: "Then $dv = e^x dx$", why: "it integrates to itself" }] },
  { type: "cloze", text: "The answer is {{c1::$1$}}." },
  { type: "space", size: "md" },
];

export async function run(h, { check } = checker()) {
  // SHOTS=<dir>: screenshots of the page drawn from its own layout and from its artifact.
  const shot = async (name) => { if (process.env.SHOTS) { await wait(1500); execFileSync("xcrun", ["simctl", "io", h.udid, "screenshot", path.join(process.env.SHOTS, `${name}.png`)], { stdio: "ignore" }); } };
  const api = (p, init = {}) => fetch(`${h.macBase}${p}`, { ...init, headers: { cookie: `padsync_session=${h.session}`, "content-type": "application/json", ...(init.headers ?? {}) } });
  const { id: notebook, sectionId } = await h.ipad.action("createNotebook", { title: "Artifacts", blocks, sectionTitle: "Integration by parts" });
  await h.ipad.action("openNotebook", { id: notebook });
  const before = (await until(async () => { const p = await h.ipad.action("printed", { sectionId }); return p.ownLayout ? p : null; }, 30_000))?.value;
  check(!!before && before.artifact === null, "with no ink, the page draws the iPad's own layout", JSON.stringify(before));
  const rev = before?.revision;
  await shot(native ? "native-own-layout" : "artifacts-own-layout");
  check(/^[a-f0-9]{32}$/.test(rev ?? ""), "the section has a layout revision", rev);
  check((await api(`/api/artifacts/${rev}`)).status === 404, "no artifact on the Worker before any ink");

  const stroke = await h.ipad.action("drawStroke", { sectionId, points: line(420) });
  check(stroke.saved, "a stroke on the page");
  const adopted = (await until(async () => { const p = await h.ipad.action("printed", { sectionId }); return p.artifact ? p : null; }, 30_000))?.value;
  check(!!adopted?.artifact, "the first ink makes the page's layout its artifact, drawn from now on", JSON.stringify(adopted?.artifact));
  check(adopted?.artifact?.producer?.startsWith(ipadProducer), "made by the iPad's renderer", adopted?.artifact?.producer);
  check(adopted?.artifact?.actions >= 2, "with the reveal chips as tap regions", String(adopted?.artifact?.actions));
  check(adopted?.artifact?.text > 3, "and the text, line by line", String(adopted?.artifact?.text));

  const onWorker = await api(`/api/artifacts/${rev}`);
  const geometry = onWorker.status === 200 ? await onWorker.json() : null;
  check(!!geometry && geometry.producer === adopted?.artifact?.producer, "the Worker has it, under the same revision", onWorker.status);
  check(geometry?.actions?.some((a) => a.kind === "reveal" && a.data?.block === 1), "its reveals point at the steps block", JSON.stringify(geometry?.actions?.slice(0, 3)));
  const pdf = await api(`/api/artifacts/${rev}/pdf`);
  const bytes = new Uint8Array(await pdf.arrayBuffer());
  check(pdf.status === 200 && String.fromCharCode(...bytes.slice(0, 5)) === "%PDF-", "and its vector PDF", `${bytes.length} bytes`);

  const later = await api(`/api/artifacts/${rev}`, { method: "PUT", body: JSON.stringify({ geometry: { ...geometry, producer: "webkit-mac:test" }, pdf: Buffer.from(bytes).toString("base64") }) });
  check(later.status === 409, "a later producer is refused: the first layout stays", later.status);

  // The Mac's browser (another engine) draws the iPad's layout under the iPad's ink, not its own.
  await h.ipad.action("syncNow");
  await h.mac.page.goto(`${h.macBase}/notebook?id=${notebook}`, { waitUntil: "load" });
  const drawn = await until(() => h.mac.page.evaluate((sid) => document.querySelector(`[data-section-id="${sid}"] [data-artifact]`)?.getAttribute("data-artifact-producer") ?? null, sectionId), 30_000);
  check(drawn?.value?.startsWith(ipadProducer), "the Mac draws the iPad's artifact under its ink", drawn?.value ?? "live layout");
  const hidden = await h.mac.page.evaluate((sid) => getComputedStyle(document.querySelector(`[data-section-id="${sid}"] .section-content`)).visibility, sectionId);
  check(hidden === "hidden", "and keeps its own layout out of sight");
  await h.mac.page.locator(`[data-section-id="${sectionId}"] [data-artifact-action="reveal"]`).first().click();
  const card = await until(() => h.mac.page.evaluate((sid) => document.querySelector(`[data-section-id="${sid}"] [data-artifact] [data-reveal-card]`)?.textContent ?? null, sectionId), 5_000);
  check(card?.value?.includes("it gets simpler"), "its reveal opens on the Mac too", card?.value ?? "no card");
  await h.mac.page.screenshot({ path: process.env.SHOTS ? path.join(process.env.SHOTS, native ? "native-mac.png" : "artifacts-mac.png") : path.join(h.work, "mac.png") });

  await h.ipad.action("closeNotebook");
  await h.ipad.action("openNotebook", { id: notebook });
  const reopened = (await until(async () => { const p = await h.ipad.action("printed", { sectionId }); return p.mounted ? p : null; }, 15_000))?.value;
  check(reopened?.artifact?.revision === rev && !reopened?.ownLayout, "reopened, the page draws its artifact at once", JSON.stringify(reopened));
  await shot(native ? "native-artifact" : "artifacts-artifact");

  // 7.1: a finger on the steps' "Show reasons" chip opens the reasons by it; the page doesn't move.
  const chip = geometry?.actions?.find((a) => a.kind === "reveal" && a.data?.block === 1);
  const tapped = chip ? await h.ipad.action("tapPage", { sectionId, x: chip.x + chip.w / 2, y: chip.y + chip.h / 2 }) : null;
  check(tapped?.performed && tapped?.shown === "Reasons", "a finger on the chip shows the reasons", JSON.stringify(tapped));
  await shot("artifacts-reveal");
  await h.ipad.action("dismissPresented");
  const after = await h.ipad.action("printed", { sectionId });
  check(after.artifact?.contentHeight === reopened?.artifact?.contentHeight, "the page keeps its layout with the card open and closed");
  const blank = await h.ipad.action("tapPage", { sectionId, x: 900, y: 700 });
  check(blank.action === null, "a tap away from the controls is no action (it stays the canvas's)");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { check, done } = checker();
  const h = await harness({ nativeArgs: native ? ["-nativeLayout"] : [] });
  try {
    await run(h, { check });
  } catch (e) {
    check(false, "the scenario ran", e.stack ?? String(e));
  } finally {
    await h.close();
  }
  done();
}
