// The reader sees the same IDs, labels, parents and resolved weeks on every
// part. State the field names once. Leave tiny lists in the original format.
type Topic = { id: string; label: string; parent?: string; week?: number };

export function readingTree(topics: Topic[]) {
  if (topics.length < 4) return JSON.stringify(topics);
  return JSON.stringify({
    columns: ["id", "label", "parent", "week"],
    rows: topics.map(c => [c.id, c.label, c.parent ?? null, c.week ?? 0]),
  });
}

// Compact at delivery so the inputs used for resuming jobs and matching
// saved selections stay stable. Writers use a different concepts.json.
export function readingFiles(files: Record<string, string | Uint8Array>, phase?: string) {
  const tree = files["concepts.json"];
  if ((phase !== "breakdown" && phase !== "outline") || typeof tree !== "string") return files;
  return { ...files, "concepts.json": readingTree(JSON.parse(tree)) };
}
