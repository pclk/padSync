# Reviewing generated study material

Structural checks (`tests/corpus-fidelity.test.ts`) confirm every explanation and card cites a
source, keeps its maths and renders it. They can't tell whether it's *right*. A reviewer judges
each item on these five criteria, 0–2 each (0 = fails, 1 = usable with a fix, 2 = good):

| Criterion | What to look for |
|---|---|
| `factualAccuracy` | Every claim agrees with the cited source; no invented definitions, numbers or results. |
| `mathNotationIntegrity` | The maths says what the source says, in its notation: signs, bounds, subscripts and quantifiers intact. |
| `citationGrounding` | Each cited source actually supports the sentence citing it, at the cited slide, page or time. |
| `cardUsability` | (Cards) One idea, answerable from memory, the back answers exactly the front; not a list to recite. |
| `missingNuance` | Conditions, exceptions or edge cases the source states that the item drops (2 = none dropped). |

Any 0 is a finding: write what's wrong and where in the item's **Notes**. `node scripts/corpus-check.mjs`
writes `rubric.md` in its output folder, one row per item ready to fill in; copy the completed
table into the checklist of `docs/course-generation-plan.md` step 0.2 with the reviewer and date,
and set `approval` in `manifest.json`.

## Approving the corpus

1. Read each fixture against its `expected` entry in `manifest.json`: page order, and per page the
   text, maths, pictures, citations and notes that must survive. Correct anything wrong.
2. For degraded fixtures, confirm `expectedMissing` lists exactly what was planted.
3. Replace `generated-study.json` with a real run (`node scripts/pipeline-eval.ts <course> pages --weeks <n> --out …`, then copy its explanations and cards into the
   same shape), then fill the rubric.
4. Set `"approval": { "status": "approved", "reviewer": "…", "date": "YYYY-MM-DD", "notes": "…" }`.
