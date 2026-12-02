"""Text of one course file, page by page, for the source pipeline (bridge/pipeline.ts).

  uv run --no-project --python 3.12 --with pypdf==7.2.0 python extract.py <file>

Prints {"pages": ["…", …]} on stdout: one string per PDF page or PPTX slide, one for a DOCX.
A scanned PDF comes out with (nearly) empty pages; the pipeline reports it rather than guessing.
"""
import json, re, sys, zipfile


def office_pages(path, inner):
    with zipfile.ZipFile(path) as z:
        names = sorted((n for n in z.namelist() if re.match(inner, n)), key=lambda n: [int(d) if d.isdigit() else d for d in re.split(r"(\d+)", n)])
        out = []
        for n in names:
            xml = z.read(n).decode("utf8", "ignore")
            # Paragraph ends become line breaks; every other tag goes.
            xml = re.sub(r"</(w:p|a:p)>", "\n", xml)
            text = re.sub(r"<[^>]+>", "", xml)
            text = text.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", '"').replace("&apos;", "'")
            out.append(text)
        return out


def main(path):
    ext = path.lower().rsplit(".", 1)[-1]
    if ext == "pdf":
        import pypdf
        reader = pypdf.PdfReader(path)
        pages = [(p.extract_text() or "") for p in reader.pages]
    elif ext == "docx":
        pages = ["\n".join(office_pages(path, r"word/document\.xml"))]
    elif ext == "pptx":
        pages = office_pages(path, r"ppt/slides/slide\d+\.xml$")
    else:
        raise SystemExit(f"can't read .{ext} files")
    json.dump({"pages": pages}, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main(sys.argv[1])
