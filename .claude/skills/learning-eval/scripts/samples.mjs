import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { home, save } from "../../quality-report/scripts/history.mjs";
import { read } from "../../quality-report/scripts/collect.mjs";

export const cases = [
  [
    "LinAlg",
    "padSync/Courses/LinAlg/Chapter1_2026_YIWS Week 1.pdf",
    [3, 6, 7, 8, 9],
    "Vectors as arrows",
    "Vector addition and scalar multiplication",
  ],
  [
    "CS1231S",
    "padSync/Courses/CS1231S/Lectures/Lecture03_LogicOfQuantifiedStatements_full.pdf",
    [3, 9, 15, 19, 26],
    "Predicates and domains",
    "Universal and existential quantification",
  ],
  [
    "CS2030S",
    "Notes/course material/CS2030S/Slides/L03.pdf",
    [6, 7, 8, 9, 10],
    "Subtyping and instanceof",
    "Polymorphism and method dispatch",
  ],
  [
    "MA1521",
    "padSync/Courses/MA1521/Lectures (L2 group)/L2 Week 01 2nd (Fri) soln.pdf",
    [5, 6, 7, 8, 9],
    "Derivative as a limit",
    "Differentiating a quadratic by definition",
  ],
];
const extract = `import pymupdf as pdf, sys
src = pdf.open(sys.argv[1])
dest = pdf.open()
for n in sys.argv[3:]:
    i = int(n)-1
    assert 0 <= i < len(src)
    dest.insert_pdf(src,from_page=i,to_page=i,links=False,annots=False)
dest.save(sys.argv[2],garbage=4,deflate=True,no_new_id=True)`;
export const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
export function sample([course, path, pages, ...labels], dir = home()) {
  const root = join(dir, "samples-v1"),
    folder = join(root, course);
  const file = join(folder, "Lecture Week 01.pdf"),
    info = join(root, course + ".json");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!existsSync(info)) {
    const tmp = file + "." + process.pid + ".tmp";
    execFileSync("uv", [
      "run",
      "--offline",
      "--with",
      "pymupdf",
      "python",
      "-c",
      extract,
      join(homedir(), path),
      tmp,
      ...pages.map(String),
    ]);
    renameSync(tmp, file);
    save(info, { course, pages, labels, digest: hash(file) });
  }
  const manifest = read(info);
  if (
    hash(file) !== manifest.digest ||
    JSON.stringify([pages, labels]) !== JSON.stringify([manifest.pages, manifest.labels])
  )
    throw Error("Changed course sample. Version the dataset before comparing.");
  return { ...manifest, root, file };
}
