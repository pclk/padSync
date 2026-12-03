"""Text and figures of one course file, for the source pipeline (bridge/pipeline.ts).

  uv run --no-project --python 3.12 --with pypdf==7.2.0 --with pypdfium2==4.30.0 \\
      --with pillow==11.0.0 --with ocrmac==1.0.0 --with fonttools==4.55.3 python extract.py <file>
  … python extract.py figure <file.pdf> <page> <out.jpg>
  … python extract.py pages <file.pdf> <out dir> <longest side px> <page>…

Text: prints {"pages": ["…", …], "figures": [n, …], "ocr": [page, …]}: one string per PDF page or
PPTX slide (one for a DOCX); for a PDF, how many pictures and drawings each page has, and which
pages were read by OCR (macOS's Vision, through ocrmac) because they had no text layer (a scan).

Figure: renders the drawings and pictures on one PDF page (their bounding box, or the whole page
when it is a slide or has none), or a PPTX slide's largest picture, as a JPEG at most 900 px wide.
"""
import json, logging, re, sys, zipfile

# pypdf logs every font it can't fully decode; the text still comes through.
logging.getLogger("pypdf").setLevel(logging.ERROR)

# Pictures or drawings smaller than this share of the page are rules, bullets and logos, not figures.
MIN_AREA = 0.02
MAX_WIDTH = 900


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


def graphic_boxes(page):
    """Bounding boxes (left, bottom, right, top) of the page's pictures and drawings worth calling figures."""
    import pypdfium2.raw as raw
    w, h = page.get_size()
    boxes = []
    for obj in page.get_objects(max_depth=2):
        if obj.type not in (raw.FPDF_PAGEOBJ_IMAGE, raw.FPDF_PAGEOBJ_PATH, raw.FPDF_PAGEOBJ_SHADING):
            continue
        l, b, r, t = obj.get_pos()
        if (r - l) * (t - b) >= MIN_AREA * w * h or (obj.type == raw.FPDF_PAGEOBJ_PATH and (r - l) * (t - b) >= 0.002 * w * h):
            boxes.append((max(0, l), max(0, b), min(w, r), min(h, t)))
    return boxes


def ocr_page(page):
    from ocrmac import ocrmac
    img = page.render(scale=2).to_pil()
    found = ocrmac.OCR(img, recognition_level="accurate").recognize()
    # Vision's boxes are normalised with the origin at the bottom left: top to bottom, then left to right.
    found.sort(key=lambda r: (-round(r[2][1] + r[2][3], 2), r[2][0]))
    return "\n".join(r[0] for r in found)


def pdf_text(path):
    import pypdf, pypdfium2
    reader = pypdf.PdfReader(path)
    pages = [(p.extract_text() or "") for p in reader.pages]
    doc = pypdfium2.PdfDocument(path)
    figures, ocr = [], []
    for i in range(len(doc)):
        page = doc[i]
        boxes = graphic_boxes(page)
        figures.append(len(boxes))
        if len(pages[i].strip()) < 30:
            try:
                text = ocr_page(page)
            except Exception as e:  # noqa: BLE001 - a page OCR can't read stays empty
                print(f"ocr page {i + 1}: {e}", file=sys.stderr)
                continue
            if len(text.strip()) > len(pages[i].strip()):
                pages[i] = text
                ocr.append(i + 1)
                # A scanned page is one big picture of itself, not a figure.
                figures[i] = 0
    return {"pages": pages, "figures": figures, "ocr": ocr}


# Slide pictures smaller than this are logos and bullets.
MIN_SLIDE_PICTURE = 8000
PICTURE = re.compile(r"\.(png|jpe?g|gif|bmp|tiff?)$", re.I)


def slide_pictures(z, n):
    """The pictures slide n shows (from its relationships), largest first: (zip name, bytes)."""
    rels = f"ppt/slides/_rels/slide{n}.xml.rels"
    if rels not in z.namelist():
        return []
    xml = z.read(rels).decode("utf8", "ignore")
    names = {"ppt/" + t.replace("../", "") for t in re.findall(r'Target="([^"]+)"', xml) if "media/" in t}
    found = [(name, z.getinfo(name).file_size) for name in names if name in z.namelist() and PICTURE.search(name)]
    return sorted((f for f in found if f[1] >= MIN_SLIDE_PICTURE), key=lambda f: -f[1])


def pptx_figures(path, count):
    with zipfile.ZipFile(path) as z:
        return [len(slide_pictures(z, i + 1)) for i in range(count)]


def pptx_figure(path, n, out):
    """A slide's figure: its largest picture (shapes drawn in PowerPoint aren't pictures; export to PDF for those)."""
    from io import BytesIO
    from PIL import Image
    with zipfile.ZipFile(path) as z:
        pics = slide_pictures(z, n)
        if not pics:
            raise SystemExit(f"slide {n} has no picture")
        img = Image.open(BytesIO(z.read(pics[0][0])))
    if img.mode in ("RGBA", "LA", "P"):
        img = img.convert("RGBA")
        bg = Image.new("RGB", img.size, "white")
        bg.paste(img, mask=img.split()[-1])
        img = bg
    img = img.convert("RGB")
    if img.width > MAX_WIDTH:
        img = img.resize((MAX_WIDTH, round(img.height * MAX_WIDTH / img.width)))
    img.save(out, "JPEG", quality=72, optimize=True)
    json.dump({"width": img.width, "height": img.height, "whole": False}, sys.stdout)


def figure(path, n, out):
    if path.lower().endswith(".pptx"):
        return pptx_figure(path, n, out)
    import pypdfium2
    doc = pypdfium2.PdfDocument(path)
    page = doc[n - 1]
    w, h = page.get_size()
    boxes = graphic_boxes(page)
    if w > h or not boxes:
        crop = (0, 0, 0, 0)  # a slide (or nothing found): the whole page
    else:
        l = min(b[0] for b in boxes); bot = min(b[1] for b in boxes); r = max(b[2] for b in boxes); t = max(b[3] for b in boxes)
        pad = 12
        l, bot, r, t = max(0, l - pad), max(0, bot - pad), min(w, r + pad), min(h, t + pad)
        crop = (l, bot, w - r, h - t)
    width = w - crop[0] - crop[2]
    scale = min(3.0, MAX_WIDTH / max(1, width))
    img = page.render(scale=scale, crop=crop).to_pil().convert("RGB")
    img.save(out, "JPEG", quality=72, optimize=True)
    json.dump({"width": img.width, "height": img.height, "whole": crop == (0, 0, 0, 0)}, sys.stdout)


def main(argv):
    if argv[1] == "pages":
        # pages <file.pdf> <out dir> <longest side px> <page>…: whole pages, for a model to read (or show).
        import pypdfium2
        from pathlib import Path
        doc = pypdfium2.PdfDocument(argv[2])
        side = int(argv[4])
        for number in map(int, argv[5:]):
            page = doc[number - 1]
            width, height = page.get_size()
            image = page.render(scale=min(3, side / max(width, height))).to_pil()
            image.convert("RGB").save(Path(argv[3]) / f"page-{number}.jpg", quality=85 if side > 1200 else 70, optimize=True)
            page.close()
        doc.close()
        return
    if argv[1] == "figure":
        return figure(argv[2], int(argv[3]), argv[4])
    path = argv[1]
    ext = path.lower().rsplit(".", 1)[-1]
    if ext == "pdf":
        out = pdf_text(path)
    elif ext == "docx":
        out = {"pages": ["\n".join(office_pages(path, r"word/document\.xml"))]}
    elif ext == "pptx":
        pages = office_pages(path, r"ppt/slides/slide\d+\.xml$")
        out = {"pages": pages, "figures": pptx_figures(path, len(pages))}
    else:
        raise SystemExit(f"can't read .{ext} files")
    json.dump(out, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main(sys.argv)
