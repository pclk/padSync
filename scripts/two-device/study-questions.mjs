// "Your questions" on the Overview, live across devices (course generation plan 2.2): a question added in
// the Mac's Study tab reaches the iPad through sync and fills the page's slot there, in the hint's
// own height, so the iPad's ink beside it doesn't move; ticking it off on the Mac shows it answered.
// A misconception resolved on the Mac is struck in the page's For-you block on the iPad, in place.
//   npm run build && npm run serve:devices, then: node scripts/two-device/study-questions.mjs
import { pathToFileURL } from "node:url";
import { BASE, createRoom, seedNotebook, until } from "./devices.mjs";

export async function run(roomArg) {
  const owns = !roomArg;
  const room = roomArg ?? await createRoom("study-questions", { base: BASE });
  const failures = [];
  const check = (ok, what, detail = "") => { console.log(`${ok ? "✓" : "✗"} ${what}${detail ? ` (${detail})` : ""}`); if (!ok) failures.push(what); };
  const stamp = Date.now();
  const code = `QC${String(stamp).slice(-4)}`;
  const folderId = `fold-${stamp}`;

  const slot = (page) => page.evaluate(() => {
    const el = document.querySelector("[data-study-questions]");
    const after = [...document.querySelectorAll(".html-page p")].find((p) => p.textContent?.includes("must not move"));
    return el && { summary: el.querySelector("summary")?.textContent ?? null, height: el.getBoundingClientRect().height, after: after?.getBoundingClientRect().top ?? null, items: [...el.querySelectorAll("li")].map((li) => li.textContent) };
  });

  const wrong = "Every symmetric relation is reflexive";
  const forYou = (page) => page.evaluate(() => {
    const li = document.querySelector(".for-you .basis li");
    return li && { settled: li.hasAttribute("data-settled"), line: getComputedStyle(li).textDecorationLine, height: li.closest("aside").getBoundingClientRect().height };
  });

  const { mac, ipad, close } = await room.devices();
  try {
    // Seed the course folder and Overview notebook directly in one API sync call.
    const { id } = await seedNotebook(room, {
      title: `${code} · Week 5 Overview`,
      doc: `${code.toLowerCase()}/w05/overview`,
      folderId,
      extraChanges: [
        {
          id: folderId,
          kind: "folder",
          notebookId: folderId,
          parentId: "",
          deleted: 0,
          data: { name: code, course: { code, concepts: [{ id: "C5", label: "Relations", week: 5 }, { id: "C5.1", label: "Equivalence relations", parent: "C5", week: 5 }], weeks: [{ n: 5 }] } },
        },
        {
          id: `study-${folderId}-C5.1`,
          kind: "study",
          notebookId: folderId,
          parentId: "",
          deleted: 0,
          data: { concept: "C5.1", questions: [], gaps: [{ id: "g1", text: wrong, at: stamp - 86_400_000, misconception: true }], conversations: [], recorded: [], updatedAt: stamp },
        },
      ],
      sections: [
        {
          concept: "C5.1",
          title: "C5.1 Equivalence relations",
          body: `<section data-concept="C5.1" data-title="C5.1 Equivalence relations"><h2>Equivalence relations</h2><p>Some relations behave like equality.</p>
<h3 data-frame>Your questions</h3>
<div class="your-questions-slot" style="display:flow-root" data-study-questions="C5.1" data-frame><p class="slot" data-frame>Ask them in the Survey dialogue, or write them on the pad.</p></div>
<p>After the slot: this line must not move.</p>
<aside class="for-you" data-personal data-frame><p class="label">For you</p><ul class="basis"><li><b>You thought:</b> ${wrong}</li></ul><p>Look at the empty relation again.</p></aside></section>`,
        },
      ],
    });

    // Both devices open the Overview in parallel.
    await Promise.all([
      ipad.page.goto(`${room.base}/notebook?id=${id}`, { waitUntil: "load" }),
      mac.page.goto(`${room.base}/notebook?id=${id}`, { waitUntil: "load" }),
    ]);
    const [before] = await Promise.all([
      until(() => slot(ipad.page), 30_000),
      until(() => mac.page.locator("[data-section-slot]").count(), 20_000),
    ]);
    check(!!before && before.value.summary === null, "the iPad's Overview shows the slot's hint before any question", JSON.stringify(before?.value));

    // The Mac asks a question in the Study tab, on that section.
    const tab = mac.page.getByRole("tab", { name: /^study$/i });
    await until(() => tab.count(), 15_000);
    await tab.first().click();
    const input = mac.page.getByLabel("Add a question");
    await input.waitFor({ timeout: 15_000 });
    await input.fill("Why does an equivalence relation need all three properties?");
    await input.press("Enter");
    const local = await until(async () => (await slot(mac.page))?.summary, 15_000);
    check(!!local, "the Mac's own Overview fills the slot at once", local?.value);

    // Sync carries it to the iPad, whose page fills the slot without being made again.
    const there = await until(async () => {
      const s = await slot(ipad.page);
      return s?.summary?.startsWith("1 question you asked") ? s : null;
    }, 45_000);
    check(!!there, "the iPad's Overview shows the question asked on the Mac", there ? `${there.ms} ms: ${there.value.items.join(" | ")}` : JSON.stringify(await slot(ipad.page)));
    if (there && before) {
      check(Math.abs(there.value.height - before.value.height) < 1, "the slot keeps the hint's height, so nothing moves", `${before.value.height} → ${there.value.height}`);
      check(Math.abs((there.value.after ?? 0) - (before.value.after ?? 0)) < 1, "the line after the slot stays where it was", `${before.value.after} → ${there.value.after}`);
    }

    // Ticked off on the Mac: answered on the iPad.
    await mac.page.getByRole("button", { name: /^Done: Why does an equivalence/ }).first().click();
    const answered = await until(async () => ((await slot(ipad.page))?.summary ?? "").includes("all answered"), 45_000);
    check(!!answered, "ticked off on the Mac, the iPad shows it answered", (await slot(ipad.page))?.summary ?? "");

    // The page's For-you block still says what you thought; resolved on the Mac, it's struck on both.
    const said = await forYou(ipad.page);
    check(said?.settled === false, "the iPad's For you lists the open misconception", JSON.stringify(said));
    // Practise asks the Mac once (nothing answers here: no bridge runs), and says so on the course's page.
    await mac.page.getByRole("link", { name: `Practise: Misconception: ${wrong}` }).first().click();
    const waiting = mac.page.getByText("Waiting for the Mac: transfer on C5.1", { exact: true });
    const asked = await until(() => waiting.isVisible(), 20_000);
    const jobs = await mac.page.evaluate((id) => JSON.parse(localStorage.getItem(`padsync.studytools.${id}`) ?? "[]"), folderId);
    check(!!asked && jobs.length === 1 && jobs[0].gapId === "g1", "Practise in the Mac's Study tab asks for one problem on it", JSON.stringify(jobs));
    check(!new URL(mac.page.url()).searchParams.has("gap"), "coming back to the course doesn't ask again", mac.page.url());
    await mac.page.goto(`${room.base}/notebook?id=${id}`, { waitUntil: "load" });
    await until(() => tab.count(), 15_000);
    await tab.first().click();
    await mac.page.getByRole("button", { name: `Done: Misconception: ${wrong}` }).first().click();
    const struck = await until(async () => { const s = await forYou(ipad.page); return s?.settled ? s : null; }, 45_000);
    check(struck?.value.line === "line-through", "resolved on the Mac, the iPad's page strikes it", struck ? `${struck.ms} ms` : JSON.stringify(await forYou(ipad.page)));
    check(!!struck && Math.abs(struck.value.height - said.height) < 0.5, "the block keeps its height", `${said?.height} → ${struck?.value.height}`);
  } catch (e) {
    check(false, "the run finished", e.stack ?? String(e));
  } finally {
    await close();
    if (owns) await room.close();
  }
  if (failures.length) throw new Error(`${failures.length} failed: ${failures.join("; ")}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  run().catch((err) => { console.error(err.message ?? err); process.exit(1); });
}
