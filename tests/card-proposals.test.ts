// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyCardProposals, liveCards, parseCardChanges, proposalCardId, readProposalReceipt, setCardTarget } from "@/lib/cards";
import { db } from "@/lib/db";
import { createNotebook } from "@/lib/store";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// PS-022: a returned cards.json's proposals are applied once each, however often its files are
// hidden and shown again, or the page reloads.

const FILE = JSON.stringify([
  { front: "What is an equivalence relation?", back: "Reflexive, symmetric and transitive." },
  { front: "{{c1::Equivalence classes}} partition the set." },
]);

beforeEach(async () => {
  await db.entities.clear();
  await db.meta.clear();
});

describe("applying a job's card proposals", () => {
  it("adds a proposal's card once, however often it is applied", async () => {
    const nb = await createNotebook("Deck");
    const { changes } = parseCardChanges(FILE, new Map());
    const all = changes.map((change, index) => ({ index, change }));
    expect(await applyCardProposals("job-1", all, nb)).toBe(2);
    expect(await applyCardProposals("job-1", all, nb)).toBe(0);
    expect((await liveCards(nb)).map((c) => c.id).sort()).toEqual([proposalCardId("job-1", 0), proposalCardId("job-1", 1)].sort());
    expect(Object.keys(await readProposalReceipt("job-1"))).toEqual(["0", "1"]);
  });

  it("applies the rest later without adding the first again", async () => {
    const nb = await createNotebook("Deck");
    const { changes } = parseCardChanges(FILE, new Map());
    expect(await applyCardProposals("job-2", [{ index: 0, change: changes[0] }], nb)).toBe(1);
    expect(await applyCardProposals("job-2", changes.map((change, index) => ({ index, change })), nb)).toBe(1);
    expect(await liveCards(nb)).toHaveLength(2);
  });

  it("adds nothing twice even if the receipt was lost (a crash before it was saved)", async () => {
    const nb = await createNotebook("Deck");
    const { changes } = parseCardChanges(FILE, new Map());
    const all = changes.map((change, index) => ({ index, change }));
    await applyCardProposals("job-3", all, nb);
    await db.meta.delete("cards.proposal.job-3");
    await applyCardProposals("job-3", all, nb);
    expect(await liveCards(nb)).toHaveLength(2);
  });
});

/** Lets React and IndexedDB work in short act() slices until `done` holds (act defers updates until it returns). */
async function until(done: () => boolean, ms = 3000) {
  for (const end = Date.now() + ms; !done() && Date.now() < end; ) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(done()).toBe(true);
}

describe("the proposals in returned files", () => {
  it("can't apply a proposal again after the files are hidden and shown, or the page reloads", async () => {
    const nb = await createNotebook("Deck");
    setCardTarget({ notebookId: nb, sectionId: "" });
    const { CardChanges } = await import("@/components/cards/CardChanges");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const mount = async () => {
      const root = createRoot(host);
      await act(async () => root.render(createElement(CardChanges, { jobId: "job-ui", text: FILE })));
      await until(() => !!host.firstChild);
      return root;
    };
    let root = await mount();
    // Untick the second, apply the first.
    const boxes = () => [...host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
    await act(async () => boxes()[1].click());
    const apply = () => [...host.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Apply"))!;
    await act(async () => apply().click());
    // Done when it says so: the cards and then the receipt are saved.
    await until(() => !!host.textContent?.includes("Applied 1 card change."));
    expect(await liveCards(nb)).toHaveLength(1);
    // Hide and show again: the first is marked applied and can't be ticked.
    await act(async () => root.unmount());
    root = await mount();
    expect(boxes()[0].disabled).toBe(true);
    expect(host.textContent).toContain("Applied");
    expect(apply().textContent).toBe("Apply 1 change");
    await act(async () => apply().click());
    await until(() => !!host.textContent?.includes("Applied 1 card change."));
    expect(await liveCards(nb)).toHaveLength(2);
    // Everything applied: a reload shows that, with nothing to apply.
    await act(async () => root.unmount());
    root = await mount();
    expect(host.textContent).toContain("These card changes were applied.");
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Apply"))).toBe(false);
    expect(await liveCards(nb)).toHaveLength(2);
    await act(async () => root.unmount());
  });
});
