// A signed-in bridge sends a draft and a checked snapshot while its job stays open.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { claudeModels } from "../../bridge/catalog.ts";
import { BASE, createRoom, rows, until } from "./devices.mjs";

export async function run(roomArg) {
  const owns = !roomArg;
  const room = roomArg ?? await createRoom("pipeline-workspace", { base: BASE });
  const api = (urlPath, body, token) => room.api(urlPath, {
    method: body ? "POST" : "GET",
    bearer: token,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const { mac, ipad, close } = await room.devices();
  try {
    const t = Date.now(),
      id = "live-" + t;
    await api("/api/sync", {
      since: 0,
      events: [],
      changes: [
        {
          id: id + "-source", kind: "source", notebookId: id, parentId: "", deleted: 0, hlc: t + "-0002-seed",
          data: { name: "Proofs.pdf", path: "Proofs.pdf", size: 4000, state: "new", class: "readable",
            origin: "folder", fingerprint: "proofs", modifiedAt: t, addedAt: t, seenAt: t },
        },
        {
          id: id + "-later", kind: "source", notebookId: id, parentId: "", deleted: 0, hlc: t + "-0003-seed",
          data: { name: "Later.pdf", path: "Week 02/Later.pdf", size: 5000, state: "new", class: "readable",
            origin: "folder", fingerprint: "later", modifiedAt: t, addedAt: t, seenAt: t },
        },
        {
          id,
          kind: "folder",
          notebookId: id,
          parentId: "",
          deleted: 0,
          hlc: t + "-0001-seed",
          data: {
            name: "Live pipeline",
            createdAt: t,
            course: { code: "CS1231S", concepts: [{ id: "C1", label: "Proof", week: 1 }] },
          },
        },
      ],
    });
    const { token } = await api("/api/tokens", { name: "Workspace test" });
    // Claude Code can publish the index and model details in separate cache files.
    const claudeRows = [
      { id: "claude-opus-5-5", name: "Opus 5.5", runtime: { effort_levels: ["low", "medium", "high", "xhigh", "max"], default_effort: "medium" } },
      { id: "claude-sonnet-5-5", name: "Sonnet 5.5", thinking: { type: "effort", effort_options: [{ id: "low" }, { id: "high" }] } },
    ];
    const snapshot = (models) => ({ fetchedAt: t, catalog: { surface: "cc", config: { models } } });
    await api("/api/bridge/catalog", { accounts: [
      { id: "claude", agent: "claude", label: "Claude", models: claudeModels([snapshot(claudeRows.map(({ id }) => ({ id }))), snapshot(claudeRows)]) },
      { id: "codex_work", agent: "codex", label: "Codex", models: [
        { id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }, { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
      ] },
      { id: "antigravity_personal", agent: "antigravity", label: "Antigravity", models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }] },
    ] }, token);
    await mac.page.goto(room.base + "/sources?course=" + id);
    await mac.page.getByTestId("source-row").getByText("Proofs.pdf", { exact: true }).first().click();
    assert.equal(await mac.page.getByLabel("Original file").inputValue(), id + "-source");
    await mac.page.getByRole("heading", { name: "Model output" }).waitFor();
    await mac.page.getByRole("button", { name: "Study pages", exact: true }).first().click();
    const coursePanel = mac.page.locator('aside[aria-label="Course panel"]');
    await coursePanel.getByRole("button", { name: "Plan", exact: true }).click();
    const permission = coursePanel.getByLabel("Let the pipeline consult other models", { exact: true });
    const pipelinePrefs = async (change) => {
      const saved = mac.page.waitForResponse(r => r.url().endsWith("/api/prefs") && r.request().method() === "PUT");
      await change();
      assert.equal((await saved).status(), 200);
    };
    assert.equal(await permission.isChecked(), false);
    await pipelinePrefs(() => permission.check());
    const allowOpus = coursePanel.locator('[data-subagent-model="claude/claude-opus-5-5"] input');
    assert.equal(await allowOpus.isChecked(), false);
    await pipelinePrefs(() => allowOpus.check());
    await pipelinePrefs(() => coursePanel.getByLabel(/Opus.*highest effort/).selectOption("medium"));
    await pipelinePrefs(() => permission.uncheck());
    const otherDevice = (await (await ipad.page.request.get(room.base + "/api/prefs")).json()).prefs;
    assert.deepEqual(otherDevice["ai.pipelineSubagents"], {
      enabled: false, models: { claude: { "claude-opus-5-5": { min: "low", max: "medium" } } },
    });
    assert.equal(otherDevice["ai.subagents"], undefined);
    await pipelinePrefs(() => permission.check());
    console.log("✓ Pipeline permissions sync across devices and leave chat untouched");
    await coursePanel.getByRole("button", { name: "Study pages", exact: true }).click();
    await mac.page.getByRole("button", { name: "Inspect sources", exact: true }).click({ timeout: 10000 });
    const inspection = mac.page.getByRole("dialog", { name: "Inspect sources" });
    await inspection.getByRole("group", { name: "Weeks to update" }).getByRole("button", { name: /^only$/i }).click();
    await inspection.getByText("0 of 2 files in this update").waitFor({ timeout: 5000 });
    const claimPipeline = (notebookId = id) => until(
      async () =>
        (
          await api(
            "/api/bridge/claim",
            { agents: ["codex", "claude", "antigravity"], features: ["pipeline"], notebookId },
            token,
          )
        ).job,
    );
    await inspection.getByLabel("PDF pages for Proofs.pdf").fill("17");
    await inspection.getByLabel("Auto-assign after scans").check();
    const assigning = mac.page.waitForRequest((req) => req.url().endsWith("/api/jobs") && req.method() === "POST");
    await inspection.getByRole("button", { name: "Assign weeks with AI · 1" }).click();
    const plan = JSON.parse((await assigning).postDataJSON().files.find((f) => f.path === "pipeline.json").text);
    assert.equal(plan.step, "assign");
    assert.deepEqual(plan.sources.map((s) => s.id), [id + "-source"]);
    assert.deepEqual(plan.pageRanges, { [id + "-source"]: "17" });
    const match = (await claimPipeline()).value;
    assert.equal(match.subagents.scope, "pipeline");
    assert.deepEqual(match.subagents.pref, { ...otherDevice["ai.pipelineSubagents"], enabled: true });
    await api("/api/bridge/jobs/" + match.id, {
      claimId: match.claimId, status: "done", output: "Matched one file.",
      files: [{ path: "result.json", mime: "application/json", text: JSON.stringify({
        version: 1, course: plan.course, step: "assign", assignments: [
          { id: id + "-source", fingerprint: "proofs", week: 1, topic: "C1", page: 17, pages: "17" },
        ], processed: [], failed: [], skipped: [], pages: [], deferredWeeks: [], touched: [], warnings: [],
      }) }],
    }, token);
    await mac.page.getByRole("button", { name: "Inspect sources", exact: true }).click({ timeout: 15000 });
    await inspection.getByText("AI · Week 1 · Proof · p. 17", { exact: true }).waitFor({ timeout: 5000 });
    assert.equal(await inspection.getByLabel("Auto-assign after scans").isChecked(), true);
    await inspection.getByLabel("Week for Proofs.pdf").selectOption("0");
    await inspection.getByText("0 of 2 files in this update").waitFor({ timeout: 5000 });
    await inspection.getByLabel("Week for Proofs.pdf").selectOption("");
    console.log("✓ Week matching samples only unassigned files and respects manual overrides");
    await inspection.getByText("1 of 2 files in this update").waitFor({ timeout: 5000 });
    await inspection.getByRole("button", { name: "Done", exact: true }).click();
    const checklist = mac.page.getByRole("region", { name: "Next run" });
    await checklist.getByRole("button", { name: "Show New files" }).click();
    assert.equal(await checklist.getByLabel("Proofs.pdf").isChecked(), true);
    assert.equal(await checklist.getByText("Later.pdf").count(), 0);
    if (process.env.SHOTS) await checklist.screenshot({ path: process.env.SHOTS + "/next-run.png" });
    await checklist.getByLabel("New files", { exact: true }).uncheck();
    assert.equal(await checklist.getByText("Select files to start").isDisabled(), true);
    await checklist.getByLabel("Proofs.pdf").check();
    await checklist.getByLabel("Lesson", { exact: true }).uncheck();
    assert.equal(await checklist.getByLabel("Notebooks").isChecked(), false);
    assert.equal(await checklist.getByLabel("Activities").isChecked(), false);
    await checklist.getByLabel("Overview", { exact: true }).uncheck();
    assert.equal(await checklist.getByRole("button", { name: /^Process/ }).isDisabled(), true);
    await checklist.getByLabel("Activities").check();
    assert.equal(await checklist.getByLabel("Lesson", { exact: true }).evaluate(el => el.indeterminate), true);
    assert.equal(await checklist.getByLabel("Notebooks").isChecked(), false);
    assert.equal(await checklist.getByText("Files to read").count(), 0);
    assert.equal(await checklist.getByRole("button", { name: "Update Activities" }).isDisabled(), true);
    await checklist.getByLabel("Lesson", { exact: true }).check();
    assert.equal(await checklist.getByLabel("Activities").isChecked(), true);
    assert.equal(await checklist.getByLabel("Notebooks").isChecked(), true);
    const pickerButton = mac.page.getByRole("button", { name: /^Course model ·/ });
    await pickerButton.click();
    const models = mac.page.getByRole("dialog", { name: "Course models" });
    const choices = models.getByRole("group", { name: "Model choices" });
    const search = models.getByRole("searchbox");
    const effort = (scope, name) => scope.getByRole("group", { name: "Reasoning effort" }).getByRole("button", { name, exact: true });
    await search.fill("opus claude");
    const opus = choices.getByRole("button", { name: /Opus/ }).first();
    const primary = await opus.getAttribute("value");
    assert.equal(primary, "claude:claude:claude-opus-5-5");
    await opus.click();
    await models.getByText("Model default · Medium", { exact: true }).waitFor({ timeout: 5000 });
    assert.deepEqual(await models.getByRole("group", { name: "Reasoning effort" }).getByRole("button").allTextContents(),
      ["Auto", "Low", "Medium", "High", "X-high", "Max"]);
    await effort(models, "High").click();
    assert.equal(await effort(models, "High").getAttribute("aria-pressed"), "true");
    if (process.env.SHOTS) await models.screenshot({ path: process.env.SHOTS + "/course-models.png" });
    const fallbacks = models.getByRole("button", { name: /^Fallbacks/ });
    const addFallback = models.getByRole("button", { name: "Add fallback" });
    await fallbacks.click();
    await addFallback.click();
    assert.equal(await opus.count(), 0);
    await choices.getByRole("button", { name: /Sonnet/ }).click();
    await effort(models, "Low").click();
    await addFallback.click();
    assert.equal(await choices.getByRole("button", { name: /Sonnet/ }).count(), 0);
    await choices.getByRole("button", { name: /Sol/ }).click();
    await models.getByRole("button", { name: "Move up" }).last().click();
    const backups = [{ model: "codex:codex_work:gpt-6.2-sol" }, { model: "claude:claude:claude-sonnet-5-5", effort: "low" }];
    await models.getByRole("button", { name: "Primary", exact: true }).click();
    assert.equal(await effort(models, "High").getAttribute("aria-pressed"), "true");
    assert.equal(await fallbacks.innerText(), "Fallbacks (2)");
    await models.getByRole("button", { name: /^Orchestrator \(concepts/ }).click();
    assert.equal(await search.inputValue(), "");
    await choices.getByRole("button", { name: /^Automatic/ }).click();
    assert.match(await models.getByRole("button", { name: /^Orchestrator \(concepts/ }).innerText(), /Astra · High/);
    await models.getByLabel("Save as pipeline default").check();
    await models.getByRole("button", { name: "Save changes" }).click();
    await models.waitFor({ state: "hidden", timeout: 5000 });
    const prefs = await (await ipad.page.request.get(room.base + "/api/prefs")).json();
    const synced = prefs.prefs["ai.pipeline"];
    assert.equal(synced.options.model, primary.split(":").slice(2).join(":"));
    assert.equal(synced.options.effort, "high");
    assert.deepEqual(synced.tasks.roles, { planner: {} });
    assert.deepEqual(synced.tasks.fallbacks, backups);
    const panel = mac.page.locator("fieldset").filter({ has: pickerButton });
    await mac.page.locator("[data-preset=saver]").click();
    assert.match(await panel.innerText(), /1 custom/);
    await mac.page.locator("[data-preset=moderate]").click();
    if (process.env.SHOTS) await panel.screenshot({ path: process.env.SHOTS + "/course-model-panel.png" });
    await effort(panel, "Medium").click();
    await panel.getByText("This course", { exact: true }).waitFor();
    assert.equal(await effort(panel, "Medium").getAttribute("aria-pressed"), "true");
    await pickerButton.click();
    await models.getByRole("button", { name: "Use for all tasks" }).click();
    assert.match(await models.getByRole("button", { name: /^Orchestrator \(concepts/ }).innerText(), /Opus 5.5 · Medium/);
    await models.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.match(await panel.innerText(), /1 custom/);
    await pickerButton.click();
    await models.getByRole("button", { name: /^Restore automatic/ }).click();
    await models.getByRole("button", { name: "Save changes" }).click();
    await models.waitFor({ state: "hidden" });
    assert.match(await pickerButton.innerText(), /^Automatic/);
    await pickerButton.click();
    await mac.page.getByRole("button", { name: /^Use pipeline default/ }).click();
    await models.waitFor({ state: "hidden" });
    assert.match(await panel.innerText(), /1 custom/);
    assert.equal(await effort(panel, "High").getAttribute("aria-pressed"), "true");
    console.log("✓ Course defaults, effort and ordered fallbacks sync, task exceptions survive preset changes, and a local override can be cleared");
    await mac.page.getByRole("button", { name: "Edit strategy", exact: true }).click();
    const settings = mac.page.getByRole("dialog", { name: "Edit strategy" });
    await settings.getByLabel("Source planning").selectOption("assisted");
    await settings.getByRole("button", { name: "Done" }).click();
    const planning = mac.page.waitForRequest((req) => req.url().endsWith("/api/jobs") && req.method() === "POST");
    await mac.page.getByRole("button", { name: "Plan update", exact: true }).click({ timeout: 10000 });
    const body = (await planning).postDataJSON();
    assert.equal(body.options.model, "gpt-6.3-astra");
    const draft = JSON.parse(body.files.find((f) => f.path === "pipeline.json").text);
    assert.equal(draft.step, "plan");
    assert.deepEqual(draft.outputs, {lesson:true, overview:false, practice:true});
    assert.equal(draft.roles.writer.model, primary);
    assert.equal(draft.roles.writer.effort, "high");
    assert.deepEqual(draft.roles.writer.backups, backups);
    assert.ok(!draft.roles.planner?.model);
    assert.equal(draft.version, 3);
    assert.deepEqual(draft.weekScope, [1]);
    assert.deepEqual(draft.only, [id + "-source"]);
    const proposal = (await claimPipeline()).value;
    const sourcePlan = { strategy: "Use proofs", criteria: ["Examples"], files: [
      { id: id + "-source", fingerprint: "proofs", path: "Proofs.pdf", pages: "17", week: 1, use: "read", reason: "Core lecture" },
    ] };
    await api("/api/bridge/jobs/" + proposal.id, {
      claimId: proposal.claimId, status: "done", output: "Plan ready.",
      files: [{ path: "result.json", mime: "application/json", text: JSON.stringify({
        version: 1, course: plan.course, step: "plan", sourcePlan, processed: [], failed: [], skipped: [], pages: [], deferredWeeks: [], touched: [], warnings: [],
      }) }],
    }, token);
    const approve = mac.page.getByRole("button", { name: "Approve · read 1 first" });
    await approve.waitFor({ timeout: 15000 });
    const queued = mac.page.waitForRequest((req) => req.url().endsWith("/api/jobs") && req.method() === "POST");
    await approve.click();
    const request = JSON.parse((await queued).postDataJSON().files.find((f) => f.path === "pipeline.json").text);
    assert.deepEqual(request.planning.approved, sourcePlan);
    assert.deepEqual(request.outputs, draft.outputs);
    console.log("✓ File and output selections survive source plan approval, including both Lesson choices");
    assert.equal(request.step, "process");
    assert.deepEqual(request.weekScope, [1]);
    assert.deepEqual(request.only, [id + "-source"]);
    assert.deepEqual(request.pageRanges, { [id + "-source"]: "17" });
    console.log("✓ Saved week assignment and PDF selection exclude later lectures before the bridge starts");
    const job = (await claimPipeline()).value;
    await mac.page.goto(room.base + "/sources?course=" + id + "&panel=workspace");
    const page = { doc: "cs1231s/w01/reference", week: 1, kind: "reference", title: "Live reference", solutions: {} };
    // The page's picture goes ahead of it, by name; the app puts it back (src/lib/run-pictures.ts).
    const picture = "0123456789abcdef".repeat(2), gif = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    await api("/api/bridge/jobs/" + job.id + "/pictures", {
      claimId: job.claimId, pictures: [{ id: picture, mime: "image/png", data: gif }],
    }, token);
    const task = {hint: "Try adding x twice.", explanation: "Two copies of x give twice its value."};
    const practice = "<!--padsync-practice-v1:" + Buffer.from(JSON.stringify({
      id: "a".repeat(32), concept: "C2", week: 1, title: "Doubling", language: "python",
      reason: "Use expressions.", sources: [{ file: "Lab", quote: "Double the input" }],
      questions: [
        {...task, kind: "predict", title: "Trace", task: "What prints?", starter: "print(2 + 2)", choices: ["2","4","22"], answer: 1},
        {...task, kind: "write", title: "Apply", task: "Set y to twice x.", starter: "", output: "value",
          tests: [{input: 4, expected: 8}, {input: -3, expected: -6}]},
      ],
    })).toString("base64") + "-->";
    const send = (state, provisional = false) =>
      api(
        "/api/bridge/jobs/" + job.id + "/workspace",
        {
          claimId: job.claimId,
          key: "page/" + page.doc,
          data: JSON.stringify({
            state,
            warnings: [],
            page: {
              ...page,
              provisional,
              tools: { C1: '<button onclick="this.textContent=1+1">Calculate</button>', C2: practice },
              html: `<section data-concept="C1"><p>Proof ${state}</p><img src="#picture-${picture}" alt="Slide 5"></section><section data-concept="C2"><p>Double a number</p></section>`,
            },
          }),
        },
        token,
      );
    await api("/api/bridge/jobs/" + job.id + "/workspace", {
      claimId: job.claimId, key: "usage",
      data: JSON.stringify({ calls: 2, reported: 2, input: 100, output: 30, phases: { maths: { calls: 2, input: 100, output: 30 } } }),
    }, token);
    await api("/api/bridge/jobs/" + job.id + "/workspace", {
      claimId: job.claimId, key: "recovery",
      data: JSON.stringify({ primary: "Opus", mechanical: [], fallbacks: [], reason: "Usage paused", task: "Read notes",
        failedCount: 1, failures: [{ id: "f", name: "Failed.pdf", error: "Try again" }], reading: true }),
    }, token);
    await api("/api/bridge/jobs/" + job.id, {
      claimId: job.claimId, output: "(6/149) Proofs.pdf\nUsage paused · retrying 4:20 PM",
    }, token);
    const progress = mac.page.getByRole("region", { name: "Live progress" });
    await progress.getByText("Usage paused", { exact: true }).first().waitFor({ timeout: 15000 });
    await api("/api/bridge/jobs/" + job.id + "/steps", {
      claimId: job.claimId,
      steps: [{ id: "a1", phase: "maths", status: "done", agent: "claude", account: "claude", model: "sonnet",
        title: "Read the maths: Proofs.pdf, page 17", createdAt: Date.now(), output: JSON.stringify({ "page-17.jpg": "Synthetic proof extraction" }) }],
    }, token);
    const preview = mac.page.locator(".pw-preview");
    await preview.getByText("Synthetic proof extraction").waitFor({ timeout: 15000 });
    assert.equal(await mac.page.getByLabel("Original file").inputValue(), id + "-source");
    await preview.getByRole("button", { name: "Follow live preview" }).click();
    assert.equal(await mac.page.getByLabel("Original file").inputValue(), "");
    assert.match(await mac.page.getByLabel("Original file").locator("option:checked").textContent(), /Proofs.pdf · p. 17/);
    await send("draft", true);
    await preview.getByRole("button", { name: "Week 1 draft" }).click({ timeout: 15000 });
    await preview.getByText(/Early draft/).waitFor();
    await preview.getByText("Proof draft").waitFor();
    assert.equal(await mac.page.getByText("Open notebook ↗").count(), 0);
    await preview.getByRole("button", { name: "Follow live preview" }).click();
    await preview.getByText("Synthetic proof extraction").waitFor();
    await send("draft");
    await mac.page.locator(".pw-preview").getByText("Proof draft").waitFor({ timeout: 20000 });
    assert.equal(await mac.page.getByText("Open notebook ↗").count(), 0);
    assert.equal(await mac.page.getByText("Open activity").count(), 0);
    const wsPath = "/api/jobs/" + job.id + "/workspace";
    const updated = await api(wsPath, { maxTokens: 75000, reviews: { [page.doc]: "hold" } });
    assert.equal(JSON.parse(updated.rows[0].data).maxTokens, 75000);
    await assert.rejects(api(wsPath, { maxTokens: -1 }), /400/);
    await assert.rejects(api(wsPath, { routing: { primary: "no such model" } }), /400/);
    await assert.rejects(api(wsPath, { routing: { primary: "claude:claude:sonnet", allowCode: true } }), /400/);
    await mac.page.getByRole("button", { name: /Models & recovery/ }).click();
    const dialog = mac.page.getByRole("dialog", { name: "Models & recovery" });
    await dialog.waitFor({ timeout: 5000 });
    await dialog.getByRole("button", { name: /^Pipeline model/ }).click();
    const pick = dialog.getByRole("group", { name: "Model choices" }).getByRole("button", { name: /Sonnet/ }).first();
    const model = await pick.getAttribute("value");
    assert.ok(model);
    await pick.click();
    assert.deepEqual(await dialog.getByRole("group", { name: "Reasoning effort" }).getByRole("button").allTextContents(),
      ["Auto", "Low", "High"]);
    await effort(dialog, "Low").click();
    await dialog.getByLabel("Retry failed files once", { exact: false }).check();
    await dialog.getByRole("button", { name: "Retry now" }).click();
    await dialog.waitFor({ state: "hidden" });
    const saved = JSON.parse((await api(wsPath + "?key=control")).rows[0].data);
    assert.equal(saved.routing.primary, model);
    assert.equal(saved.routing.effort, "low");
    assert.equal(saved.routing.mechanical, "primary");
    assert.deepEqual(saved.routing.fallbacks, []);
    assert.ok(saved.retryToken && saved.retryFailed);
    assert.equal(saved.maxTokens, 75000);
    assert.equal(saved.reviews[page.doc], "hold");
    await api("/api/bridge/jobs/" + job.id + "/workspace", {
      claimId: job.claimId, key: "recovery", data: JSON.stringify({ primary: model, selected: "Replacement · Work" }),
    }, token);
    await progress.getByText("Replacement · Work").waitFor({ timeout: 12000 });
    assert.equal(await progress.getByText(/Usage paused/).count(), 0);
    assert.equal(await progress.getByText("File 6 of 149").count(), 1);
    assert.equal(await progress.getByText("5 finished").count(), 1);
    assert.equal(await progress.getByText("3%").count(), 1);
    assert.equal(await progress.getByRole("progressbar").getAttribute("value"), "5");
    await send("ready");
    await mac.page.locator(".pw-preview").getByText("Proof ready").waitFor({ timeout: 20000 });
    assert.equal(await mac.page.getByText("Open notebook ↗").count(), 0);
    assert.ok(await until(async () => (await mac.page.locator('.pw-preview img[alt="Slide 5"]').getAttribute("src")) === "data:image/png;base64," + gif, 10000), "the preview has the page's picture");
    await ipad.page.goto(room.base + "/sources?course=" + id + "&panel=workspace");
    await ipad.page.locator(".pw-preview").getByText("Proof ready").waitFor({ timeout: 20000 });
    await ipad.page.getByRole("button", { name: "Inspector & chat" }).click();
    await ipad.page.getByRole("table", { name: "Reported tokens by stage" }).getByText("Reading maths").waitFor();
    await ipad.page.getByRole("button", { name: "Controls", exact: true }).click();
    await ipad.page.getByRole("button", { name: "Approve page", exact: true }).click();
    const link = mac.page.getByText("Open notebook ↗");
    await link.waitFor({ timeout: 25000 });
    const notebook = new URL(await link.getAttribute("href"), room.base).searchParams.get("id");
    await ipad.page.goto(room.base + "/notebook?id=" + notebook);
    assert.ok(
      await until(
        async () => (await rows(ipad.page, notebook, "section")).some((s) => s.data.html?.body.includes("Proof ready") && s.data.html.body.includes("data:image/png;base64," + gif)),
        25000,
      ),
    );
    await ipad.page.getByRole("button", { name: "Open activity" }).click({ timeout: 15000 });
    const frame = ipad.page.frameLocator("dialog iframe");
    await frame.getByRole("button", { name: "Calculate" }).click({ timeout: 10000 });
    await frame.getByRole("button", { name: "2" }).waitFor({ timeout: 10000 });
    assert.equal(await ipad.page.locator("dialog iframe").getAttribute("sandbox"), "allow-scripts");
    await ipad.page.locator("dialog[open]").getByText("Close", {exact:true}).click();
    await ipad.page.getByRole("button", { name: "Code practice", exact:true }).click({ timeout: 15000 });
    const player = ipad.page.frameLocator("dialog[open] iframe");
    await player.getByRole("button", { name: "4", exact:true }).click();
    await player.getByText("Check answer").click();
    await player.getByText("Next question").click();
    await player.getByLabel("Your code").fill("y = 8");
    await player.getByText("Check answer").click();
    await player.getByText("1 / 2 tests passed").waitFor({timeout:8000});
    await player.getByLabel("Your code").fill("y = 2 * x");
    await player.getByText("Check answer").click();
    await player.getByText("Practice complete").waitFor({timeout:8000});
    await ipad.page.locator("dialog[open]").getByText("Close", {exact:true}).click();
    assert.ok(await until(async () => (await rows(mac.page, id, "study")).some(s =>
      s.data.concept === "C2" && JSON.parse(s.data.codePractice || "{}").answers?.[1]?.done), 25000));
    await ipad.page.getByRole("button", { name: "Code practice", exact:true }).click();
    await player.getByText("Practice complete").waitFor({timeout:8000});
    assert.equal(await player.getByLabel("Your code").inputValue(), "y = 2 * x");
    await ipad.page.locator("dialog[open]").getByText("Close", {exact:true}).click();
    console.log("✓ Python runs inside the sandbox, extra cases catch a constant answer and progress syncs and resumes");
    await mac.page.getByRole("button", { name: /^Pages ·/ }).click();
    await mac.page.getByLabel("Published notebooks").selectOption(notebook);
    await mac.page.getByRole("button", { name: "Inspector & chat" }).click();
    await mac.page.getByRole("button", { name: "Controls", exact: true }).click();
    await mac.page.getByRole("combobox", { name: "Section", exact: true }).selectOption("C1");
    // The week has a Lesson, so it can be changed as a whole too.
    await mac.page.getByRole("combobox", { name: "Part of the lesson" }).selectOption("C1");
    await mac.page.getByText("Rewrite from scratch…").waitFor();
    await mac.page.getByRole("button", { name: "Revise section", exact: true }).click();
    assert.ok(
      await until(
        async () =>
          (await api("/api/jobs?notebookId=" + id)).jobs.some(
            (j) => j.id !== job.id && j.kind === "pipeline" && j.status === "queued" && j.question.startsWith("Revise the Week 1 lesson"),
          ),
        10000,
      ),
    );
    assert.equal((await api("/api/jobs/" + job.id)).job.status, "running");
    await api("/api/jobs/" + job.id + "/cancel", {});
    for (const queuedJob of (await api("/api/jobs?notebookId=" + id)).jobs.filter((j) => j.status === "queued"))
      await api("/api/jobs/" + queuedJob.id + "/cancel", {});
    console.log(
      "✓ Draft preview, checked notebook and working sandboxed activity on iPad, independent revision queued during the run",
    );

    // A single Assisted review can update multiple activities without selecting source files.
    const before = (await rows(ipad.page, notebook, "section")).filter(s => ["C1", "C2"].includes(s.data.html?.concept));
    assert.equal(before.length, 2);
    await mac.page.goto(room.base + "/sources?course=" + id + "&panel=pages");
    await checklist.getByLabel("New files", { exact: true }).uncheck({ timeout: 20000 });
    await checklist.getByLabel("Overview", { exact: true }).uncheck();
    await checklist.getByLabel("Notebooks", { exact: true }).uncheck();
    const updating = mac.page.waitForRequest(req => req.url().endsWith("/api/jobs") && req.method() === "POST");
    await checklist.getByRole("button", { name: "Update Activities" }).click({ timeout: 10000 });
    const update = JSON.parse((await updating).postDataJSON().files.find(f => f.path === "pipeline.json").text);
    assert.deepEqual(update.outputs, { lesson: false, practice: true, overview: false });
    assert.deepEqual(update.sources, []);
    assert.deepEqual(update.weeksToRender, [1]);
    assert.equal(update.step, "pages");
    const targets = update.activityLessons[0].sections.map(({ id, hlc, concept }) => ({ id, hlc, concept }));
    assert.deepEqual(targets.map(t => t.id).sort(), before.map(s => s.id).sort());
    const activityJob = (await claimPipeline()).value;
    const tools = { C1: "<button>New activity</button>", C2: "<button>Another activity</button>" };
    const activityPreview = targets.map(t => `<section data-concept="${t.concept}"><p>New activity</p></section>`).join("");
    await api("/api/bridge/jobs/" + activityJob.id, {
      claimId: activityJob.claimId, status: "done", output: "Activities ready.",
      files: [{ path: "result.json", mime: "application/json", text: JSON.stringify({
        version: 1, course: "CS1231S", step: "pages", processed: [], failed: [], skipped: [], deferredWeeks: [], touched: [], warnings: [],
        pages: [{ ...page, title: "Week 1 Activities", html: "", onlySection: "__activities__", tools,
          activityTarget: { sections: targets, preview: activityPreview } }],
      }) }],
    }, token);
    await mac.page.locator("[data-refresh-pending]").getByText("Preview changes").click({ timeout: 20000 });
    await mac.page.locator("[data-refresh-summary]").filter({ hasText: "2 page sections" }).waitFor({ timeout: 10000 });
    await mac.page.getByRole("button", { name: "Apply changes", exact: true }).click();
    assert.ok(await until(async () => {
      const after = await rows(ipad.page, notebook, "section");
      return before.every(old => {
        const saved = after.find(s => s.id === old.id);
        return saved?.data.html?.tool === tools[old.data.html.concept] && saved.data.html.body === old.data.html.body;
      });
    }, 20000));
    console.log("✓ Activities alone updates two exercises in one review across devices with the original Lesson text intact");

    // Old bridges marked a file processed even when nothing matched its topics.
    const course = id + "-reread", file = course + "-lab";
    const seed = (key, kind, data) => ({ id: key, notebookId: course, kind, parentId: "", deleted: 0, hlc: Date.now() + "-0001-seed", data });
    const pdfData = { class: "readable", origin: "folder", size: 4000, modifiedAt: t, addedAt: t, seenAt: t };
    await api("/api/sync", { since: 0, events: [], changes: [
      seed(course, "folder", { name: "Labs", createdAt: t, course: { code: "LAB", concepts: [{ id: "C1", label: "MATLAB", week: 1 }] } }),
      seed(file, "source", { ...pdfData, name: "Lab.pdf", path: "Lab.pdf", state: "processed", fingerprint: "lab",
        processed: { fingerprint: "lab", at: t, units: 0 } }),
      seed(course + "-pending", "source", { ...pdfData, name: "Next.pdf", path: "Next.pdf", state: "new", fingerprint: "next" }),
    ] });
    await mac.page.evaluate((cid) => localStorage.setItem("padsync.pipeline.sourcePlan." + cid,
      JSON.stringify({ mode: "only", week: 1, files: {}, lectures: false })), course);
    await mac.page.goto(room.base + "/sources?course=" + course);
    const lab = mac.page.getByTestId("source-row").filter({ hasText: "Lab.pdf" });
    await lab.getByText("No matches", { exact: true }).waitFor();
    await lab.getByText("Lab.pdf", { exact: true }).click();
    const posting = mac.page.waitForRequest((req) => req.url().endsWith("/api/jobs") && req.method() === "POST");
    await mac.page.getByTitle("Reprocess this file").click();
    const reread = JSON.parse((await posting).postDataJSON().files.find((f) => f.path === "pipeline.json").text);
    assert.deepEqual(reread.only, [file]);
    assert.equal(reread.weekScope, undefined);
    assert.equal(reread.planning.requireAll, true);
    assert.equal(reread.sources.find((s) => s.id === file).state, "processed");
    const retry = (await claimPipeline(course)).value;
    // Open the observer while history still lists the job as running. A workspace
    // update must retire its controls before the next 15-second history refresh.
    await ipad.page.goto(room.base + "/sources?course=" + course);
    const pause = ipad.page.getByRole("button", { name: "Pause after current calls", exact: true });
    await pause.waitFor({ timeout: 10000 });
    await api("/api/bridge/jobs/" + retry.id, {
      claimId: retry.claimId, status: "done", output: "Read one file.",
      files: [{ path: "result.json", mime: "application/json", text: JSON.stringify({
        version: 1, course: "LAB", step: "process", processed: [{ id: file, fingerprint: "lab", units: 1, dropped: 0, events: 0 }],
        failed: [], skipped: [], pages: [], deferredWeeks: [], touched: [], warnings: [],
        report: { version: 1, sources: [{ id: file, units: 1, dropped: [], droppedCount: 0, mathsPictures: [] }], weeks: [] },
      }) }],
    }, token);
    await pause.waitFor({ state: "hidden", timeout: 6000 });
    assert.ok(await until(async () => (await rows(ipad.page, course, "source")).some((s) => s.id === file && s.data.processed?.units === 1), 20000));
    console.log("✓ Reprocessing updates the selected file on both devices and leaves pending files out of the job");
  } finally {
    await close();
    if (owns) await room.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  run().catch((err) => { console.error(err); process.exit(1); });
}
