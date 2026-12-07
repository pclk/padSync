import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Where goldens go: GOLDEN_OUT (check:golden's temp tree) or the Swift package's test resources. */
export const goldenRoot = () => process.env.GOLDEN_OUT ?? path.resolve(__dirname, "../../ios/Packages/PadModel/Tests/PadModelTests/Golden");

/** Writes one family's cases as stable JSON (2-space indent, a trailing newline). */
export function writeGolden(family: string, producer: Record<string, string>, cases: { name: string; input: unknown; output: unknown }[]) {
  const dir = goldenRoot();
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${family}.json`), JSON.stringify({ family, producer, cases }, null, 2) + "\n");
}

/** mulberry32: a small seeded generator, so a family's random cases are the same every run. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    let t = (a += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
