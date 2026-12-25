// A rubric judge for the pipeline's pages (course generation plan 0.2): a model from another family than
// the writer's scores each concept's Reference section on tests/fixtures/corpus/RUBRIC.md's
// criteria, 0–2 with a reason, from the section as the student sees it (the shaded quotes are the
// sources; the plain sentences, the writing citing them). Calibrated against a person's scores
// before it is trusted. Offline only (scripts/pipeline-eval.ts judge); nothing here touches padSync.
// Erasable TypeScript only (see lib.ts).

export const JUDGE_CRITERIA = ["factualAccuracy", "mathNotationIntegrity", "citationGrounding", "missingNuance", "coherence", "pitch"] as const;
export type Criterion = (typeof JUDGE_CRITERIA)[number];

const MEANING: Record<Criterion, string> = {
  factualAccuracy: "Every claim agrees with the source it cites; no invented definitions, numbers or results.",
  mathNotationIntegrity: "The maths says what the source says, in its notation: signs, bounds, subscripts and quantifiers intact.",
  citationGrounding: "Each cited source supports the sentence citing it.",
  missingNuance: "Conditions, exceptions or edge cases the sources state are kept (2 = none dropped).",
  coherence: "It reads as one explanation, in a sensible order, not a pile of quotes.",
  pitch: "Plain, direct sentences a first-year student can follow; terms defined before use.",
};

/** One concept's scores, each with the judge's reason. */
export type Judgement = Record<Criterion, { score: 0 | 1 | 2; why: string }>;

/** A Reference page's concept sections as plain text, by concept id (generated pages only). */
export function sectionsOf(html: string): { concept: string; title: string; text: string }[] {
  const out: { concept: string; title: string; text: string }[] = [];
  for (const m of html.matchAll(/<section data-concept="([^"]+)" data-title="([^"]*)">([\s\S]*?)<\/section>/g)) {
    if (m[1].startsWith("review-")) continue;
    // The folded parts the student doesn't read first, and the page's own scaffolding, go.
    const body = m[3]
      .replace(/<details class="(?:made|more)"[\s\S]*?<\/details>/g, "")
      .replace(/<aside[\s\S]*?<\/aside>/g, "")
      .replace(/<figure class="quote[^"]*"[^>]*>/g, "\n[SOURCE] ")
      .replace(/<figcaption>/g, " — ")
      .replace(/<\/(p|div|li|h\d|blockquote|figure)>/g, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/[ \t]+/g, " ")
      .replace(/\n\s*\n+/g, "\n\n")
      .trim();
    out.push({ concept: m[1], title: m[2].replace(/&amp;/g, "&"), text: body.slice(0, 24_000) });
  }
  return out;
}

export function judgePrompt(file: string) {
  return [
    "You judge study material written for a university student, strictly. Each item in the file is one concept's section of a study page.",
    "Lines starting `[SOURCE]` are quoted word for word from the course's files; everything else was written by an AI from those sources and names what it rests on.",
    `\`${file}\` lists the sections. Score each on every criterion, 0 = fails, 1 = usable with a fix, 2 = good:`,
    ...JUDGE_CRITERIA.map((c) => `- \`${c}\`: ${MEANING[c]}`),
    "Judge only against the quoted sources in the section; don't reward or punish what isn't there to compare. Any 0 needs its reason to point at the sentence.",
    'Write `out/judge.json`: `{ "C5.1": { "factualAccuracy": { "score": 2, "why": "…" }, … }, … }`, every criterion for every section.',
  ].join("\n");
}

/** The judge's answer, kept only where it is well formed. */
export function checkJudgement(raw: unknown, concepts: string[]): Record<string, Judgement> {
  const out: Record<string, Judgement> = {};
  const r = (raw ?? {}) as Record<string, Record<string, { score?: unknown; why?: unknown }>>;
  for (const c of concepts) {
    const x = r[c];
    if (!x || typeof x !== "object") continue;
    const j = {} as Judgement;
    let ok = true;
    for (const k of JUDGE_CRITERIA) {
      const s = x[k]?.score;
      if (s !== 0 && s !== 1 && s !== 2) ok = false;
      else j[k] = { score: s, why: typeof x[k]?.why === "string" ? (x[k].why as string).slice(0, 400) : "" };
    }
    if (ok) out[c] = j;
  }
  return out;
}

/** The absence of a score is different from a failing score. */
export function judgeMeans(j: Record<string, Judgement>): Partial<Record<Criterion, number>> {
  const all = Object.values(j);
  if (!all.length) return {};
  return Object.fromEntries(JUDGE_CRITERIA.map((c) => [c, Math.round((all.reduce((n, x) => n + x[c].score, 0) / all.length) * 100) / 100]));
}

/**
 * How far the judge agrees with a person (plan 0.2): the share of scores within one point, and
 * every 0 the person gave that the judge didn't. Trusted at ≥ 85% within one and no missed 0.
 */
export function agreement(judge: Record<string, Judgement>, person: Record<string, Partial<Record<Criterion, number>>>) {
  if (!person || typeof person !== "object" || Array.isArray(person)) throw new Error("Expected a map of concept IDs to rubric scores.");
  let pairs = 0;
  let within = 0;
  const missing: string[] = [];
  const missedZeros: string[] = [];
  for (const [concept, scores] of Object.entries(person)) {
    if (!scores || typeof scores !== "object" || Array.isArray(scores) || Object.keys(scores).some(k => !JUDGE_CRITERIA.includes(k as Criterion)))
      throw new Error(`Expected rubric criteria for ${concept}.`);
    for (const c of JUDGE_CRITERIA) {
      const p = scores[c];
      if (p === undefined) continue;
      if (p !== 0 && p !== 1 && p !== 2) throw new Error(`Expected 0, 1 or 2 for ${concept} ${c}.`);
      const score = judge[concept]?.[c]?.score;
      if (p === 0 && score !== 0) missedZeros.push(`${concept} ${c}`);
      if (score !== 0 && score !== 1 && score !== 2) {
        missing.push(`${concept} ${c}`);
        continue;
      }
      pairs++;
      if (Math.abs(score - p) <= 1) within++;
    }
  }
  const share = pairs ? within / pairs : 0;
  return { pairs, withinOne: Math.round(share * 1000) / 1000, missing, missedZeros,
    trusted: pairs >= 20 && share >= 0.85 && !missedZeros.length && !missing.length };
}

/** Both means use the same sections. Report omissions separately from falling scores. */
export function compareJudgements(a: Record<string, Judgement>, b: Record<string, Judgement>,
  expected?: { before: string[]; after: string[] }) {
  const union = [...new Set([...Object.keys(a), ...Object.keys(b)])];
  const { before, after } = expected ?? { before: union, after: union };
  const candidates = new Set(after);
  const paired = before.filter(id => candidates.has(id) && a[id] && b[id]);
  const means = (j: Record<string, Judgement>) => judgeMeans(Object.fromEntries(paired.map(id => [id, j[id]])));
  const ma = means(a);
  const mb = means(b);
  const lines = paired.length ? JUDGE_CRITERIA.map((c) => `${mb[c] === ma[c] ? " " : mb[c]! > ma[c]! ? "+" : "−"} judged ${c.padEnd(22)} ${String(ma[c]).padStart(8)} → ${String(mb[c]).padStart(8)}`) : [];
  const worse: string[] = [];
  for (const concept of paired) {
    const ja = a[concept];
    const jb = b[concept];
    for (const c of JUDGE_CRITERIA) if (jb[c].score < ja[c].score) worse.push(`${concept}: ${c} ${ja[c].score} → ${jb[c].score} (${jb[c].why})`);
  }
  return { lines, worse, paired: paired.length, baseline: ma, candidate: mb,
    missingBefore: before.filter(id => !a[id]), missingAfter: after.filter(id => !b[id]) };
}
