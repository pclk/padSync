// The classic novels Books offers on every device (public/books): `node scripts/build-classics.mjs`.
// Each comes from its Standard Ebooks repository (public domain text, CC0 edition), with its cover as
// a JPEG, which every importer can read, and the publisher's title pages out of the reading order.
// The web app serves the folder; the iPad and Mac apps bundle it, so adding a book needs no connection.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Resvg } from "@resvg/resvg-js";

const BOOKS = [
  ["jane-austen_pride-and-prejudice", "Pride and Prejudice", "Jane Austen", 1813],
  ["mary-shelley_frankenstein", "Frankenstein", "Mary Shelley", 1818],
  ["charlotte-bronte_jane-eyre", "Jane Eyre", "Charlotte Brontë", 1847],
  ["robert-louis-stevenson_treasure-island", "Treasure Island", "Robert Louis Stevenson", 1883],
  ["oscar-wilde_the-picture-of-dorian-gray", "The Picture of Dorian Gray", "Oscar Wilde", 1890],
  ["h-g-wells_the-time-machine", "The Time Machine", "H. G. Wells", 1895],
  ["bram-stoker_dracula", "Dracula", "Bram Stoker", 1897],
  ["f-scott-fitzgerald_the-great-gatsby", "The Great Gatsby", "F. Scott Fitzgerald", 1925],
];
const OUT_OF_ORDER = ["titlepage.xhtml", "imprint.xhtml", "halftitlepage.xhtml", "uncopyright.xhtml"];

const out = path.resolve(import.meta.dirname, "../public/books");
const work = mkdtempSync(path.join(tmpdir(), "padsync-classics-"));
mkdirSync(out, { recursive: true });
try {
  const list = BOOKS.map(([repo, title, author, year]) => {
    const id = repo.split("_")[1], dir = path.join(work, repo), src = path.join(dir, "src");
    execFileSync("git", ["clone", "-q", "--depth", "1", `https://github.com/standardebooks/${repo}.git`, dir], { stdio: "inherit" });

    const svg = path.join(src, "epub/images/cover.svg"), png = path.join(work, `${id}.png`), jpg = path.join(out, `${id}.jpg`);
    writeFileSync(png, new Resvg(readFileSync(svg, "utf8"), { fitTo: { mode: "width", value: 400 } }).render().asPng());
    execFileSync("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "72", png, "--out", jpg], { stdio: "ignore" });
    rmSync(svg);
    writeFileSync(path.join(src, "epub/images/cover.jpg"), readFileSync(jpg));

    const opf = path.join(src, "epub/content.opf");
    let xml = readFileSync(opf, "utf8").replace(/<item [^>]*images\/cover\.svg[^>]*>/, '<item href="images/cover.jpg" id="cover.jpg" media-type="image/jpeg" properties="cover-image"/>');
    if (!xml.includes("images/cover.jpg")) throw new Error(`${repo}: no cover in the package`);
    for (const page of OUT_OF_ORDER) xml = xml.replace(new RegExp(`<itemref idref="${page}"[^>]*>`), `<itemref idref="${page}" linear="no"/>`);
    writeFileSync(opf, xml);
    // The credits stay at the end, without the publisher's logo: importers can't draw it.
    const credits = path.join(src, "epub/text/colophon.xhtml");
    writeFileSync(credits, readFileSync(credits, "utf8").replace(/<img [^>]*logo\.svg[^>]*>/, ""));

    // An EPUB is a zip whose first file is `mimetype`, stored as it is.
    const epub = path.join(out, `${id}.epub`);
    rmSync(epub, { force: true });
    execFileSync("zip", ["-X0q", epub, "mimetype"], { cwd: src });
    execFileSync("zip", ["-X9qr", epub, "META-INF", "epub"], { cwd: src });
    console.log(`${title}: ${Math.round(statSync(epub).size / 1024)} KB, cover ${Math.round(statSync(jpg).size / 1024)} KB`);
    return { id, title, author, year };
  });
  writeFileSync(path.join(out, "classics.json"), JSON.stringify(list, null, 2) + "\n");
} finally {
  rmSync(work, { recursive: true, force: true });
}
