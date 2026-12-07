# Reference concept trees

A person's concept tree for a real course, to measure the pipeline's proposals against
(`node scripts/pipeline-eval.ts <COURSE> tree-eval --runs 3 --reference tests/fixtures/trees/<COURSE>.json`,
docs/course-generation-plan.md 0.3). One file per course, `<COURSE>.json`:

```json
{
  "course": "CS1231S",
  "author": "who wrote it, and from what (the syllabus, the lecture list)",
  "concepts": [
    { "id": "C5", "label": "Relations", "week": 5 },
    { "id": "C5.1", "label": "Equivalence relations", "parent": "C5" },
    { "id": "C5.2", "label": "Partitions", "parent": "C5" }
  ]
}
```

- Ids follow the pipeline's form (`C` and numbers, at most four levels); they needn't match a
  proposal's, since concepts are matched by their labels' words.
- Give each top-level concept the week it is first taught; children take their parent's.
- Aim for the grain a student revises at: a lecture's two to six ideas, not every slide heading.

The evaluation prints each proposal's recall (reference concepts it found), precision, how many it
put in the right week, its shape by depth and week, and the labels that didn't match, for a person
to check (a missed match may only be worded differently). The bar: 85% recall and 80% agreement
between proposals.
