// FT-008: the Share sheet → inbox → Library import, the recent-notebooks widget's links, and card
// reminders. The simulator part is automated on the three-store harness (native-harness.mjs); the
// real system surfaces (the Files share sheet, the Home Screen widget, permission prompts and
// notification banners) need a person on a device: `checklist` prints their steps, and `inspect`
// reads the app's state for them.
//
//   node scripts/apple-integrations.mjs verify       (simulator, automated; npm run build first)
//   node scripts/apple-integrations.mjs checklist    (the device steps)
//   node scripts/apple-integrations.mjs inspect --port <control port>   (a running Debug app)
import { checker, harness, until, wait } from "./two-device/native-harness.mjs";

const [cmd] = process.argv.slice(2);
const flag = (n) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };

/** A small valid one-page PDF saying `text`. */
function pdf(text) {
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>"];
  const stream = `BT /F1 24 Tf 72 700 Td (${text}) Tj ET`;
  objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let out = "%PDF-1.4\n";
  const offs = objs.map((o, i) => { const at = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(out).toString("base64");
}

const CHECKLIST = `On a device (iPad with the Debug or release app, signed in), record each result in the step's handoff:

Share sheet (PS-001, PS-063, PS-064)
 1. Open padSync on Settings. In Files, select two PDFs with the same name and one corrupt PDF
    (rename a .txt to .pdf); Share → padSync. Switch to padSync: it shows the Library and imports.
    Expect one notebook per valid PDF, and an error naming the corrupt one; it stays in the inbox
    (inspect: inboxFiles has it) and importing again retries it.
 2. Repeat with padSync left on Cards.

Widget (PS-060)
 3. Add the padSync widget to the Home Screen. Open a notebook, go back to the Library: the widget
    lists it. Quit padSync; tap the entry: that notebook opens (cold). With padSync in the
    background, tap another entry: it opens (warm).
 4. Delete a notebook shown in the widget, then tap its entry: padSync says it was deleted.

Reminders (PS-004, PS-005)
 5. Settings → Notifications → padSync off. Have cards due; background padSync. No crash, and
    inspect shows pendingReminders [] .
 6. Turn notifications on, open padSync (allow if asked), background it: inspect lists
    padsync.cards.* reminders and the badge shows the waiting count within the daily new-card limit.
 7. When a reminder arrives, tap it: padSync shows Cards. Delete the last card, background:
    inspect shows pendingReminders [] and badgeCount 0.`;

async function verify() {
  const { check, done } = checker();
  const h = await harness();
  try {
    const state = () => fetch(`http://127.0.0.1:${h.ipad.port}/apple-state`).then((r) => r.json());
    // Settings open (the native shell; "openWeb" routes the path natively since plan 12.2).
    await h.ipad.action("openWeb", { path: "/settings" });
    await wait(4000);
    const before = (await h.ipad.state()).rows.filter((r) => r.kind === "notebook" && !r.deleted).length;
    let broken = 0;
    for (const park of ["/settings", "/cards"]) {
      await h.ipad.action("openWeb", { path: park });
      await wait(3000);
      const tag = park.slice(1);
      const seeded = await h.ipad.action("seedInbox", { files: [
        { name: "Lecture.pdf", base64: pdf(`${tag} one`) },
        { name: "Lecture.pdf", base64: pdf(`${tag} two`) },
        { name: "Broken.pdf", base64: Buffer.from("not a pdf at all").toString("base64") },
      ] });
      check(new Set(seeded.names).size === 3, `three shares with two same names stored apart (from ${park})`, seeded.names.join(", "));
      broken++;
      await h.ipad.action("checkInbox");
      // Two files make two notebooks, so none opens: the shell stays where it was (plan 6.3).
      const routed = await until(async () => (await state()).activeRoute === "shell", 10_000);
      check(!!routed, `the app imports natively and stays in the shell when files wait (from ${park})`);
      const imported = await until(async () => {
        const s = await state();
        // Every broken PDF so far stays, to retry; the valid ones are gone into notebooks.
        return s.inboxFiles.length === broken && s.notebooks.length >= before + 2 * broken ? s : null;
      }, 90_000);
      const s = imported?.value ?? (await state());
      const made = s.notebooks.filter((n) => /^Lecture/.test(n.title));
      check(!!imported, `both valid PDFs become notebooks and only the broken one stays in the inbox (from ${park})`, `${made.length} Lecture notebooks, inbox: ${s.inboxFiles.map((f) => f.name).join(", ")}`);
      check(s.inboxFiles.every((f) => /Broken/.test(f.name)), "what stays is the broken PDF, to retry");
    }
    const lectures = (await state()).notebooks.filter((n) => /^Lecture/.test(n.title));
    check(lectures.length === 4, "exactly one notebook per valid PDF", `${lectures.length}`);

    // The widget's links.
    const target = lectures[0];
    await h.ipad.action("openWeb", { path: "/" });
    await wait(1000);
    await h.ipad.action("openURL", { url: `padsync://notebook/${target.id}` });
    const opened = await until(async () => (await state()).activeRoute === `notebook:${target.id}`, 15_000);
    check(!!opened, "a widget link opens that notebook");
    await h.ipad.action("closeNotebook");
    await wait(1500);
    const recent = (await state()).recentNotebooks;
    check(recent.some((n) => n.id === target.id), "closing it lists it in the widget's recent notebooks", `${recent.length} recent`);
    // A link to a notebook that's gone.
    await h.ipad.action("openURL", { url: "padsync://notebook/no-such-notebook" });
    await wait(3000);
    const after = await h.ipad.health();
    check(after.ok, "a link to a deleted notebook doesn't crash the app", (await state()).activeRoute);
    // Reminders without permission (the simulator can't grant it without a person): none pending.
    await h.ipad.action("scheduleReminders").catch(() => {});
    const r = await state();
    check(r.pendingReminders.length === 0 || r.notificationAuthStatus === "authorized", "without notification permission, no reminders are pending", `${r.notificationAuthStatus}, ${r.pendingReminders.length} pending`);
  } catch (e) {
    check(false, "the run finished", e.stack ?? String(e));
  } finally {
    await h.close();
  }
  done();
}

if (cmd === "verify") await verify();
else if (cmd === "checklist") console.log(CHECKLIST);
else if (cmd === "inspect") console.log(JSON.stringify(await (await fetch(`http://127.0.0.1:${flag("port")}/apple-state`)).json(), null, 1));
else { console.log("usage: apple-integrations.mjs verify|checklist|inspect --port <n>"); process.exitCode = 1; }
