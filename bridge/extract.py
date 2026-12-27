"""Text and figures of one course file, for the source pipeline (bridge/pipeline.ts).

  uv run --no-project --python 3.12 --with pypdf==7.2.0 --with pypdfium2==4.30.0 \\
      --with pillow==11.0.0 --with ocrmac==1.0.0 --with fonttools==4.55.3 python extract.py <file>
  … python extract.py figure <file.pdf> <page> <out.jpg>
  … python extract.py pages <file.pdf> <out dir> <longest side px> <page>…
  … python extract.py batch-office <file.pptx|.docx>…
  … python extract.py crop <file.pdf> <page> <x> <y> <w> <h> <dpi> <longest side px> <out.png>
  … python extract.py outline <file.pdf>
  … python extract.py booktext <file.pdf>
  … python extract.py lines <file.pdf> <page>…
  … python extract.py clips <file.pdf> <out dir> <jpg|webp> <page width px> <quality> <page>[:<x0>:<y0>:<x1>:<y1>[+|-<x0>:<y0>:<x1>:<y1>]…]…
  … python extract.py shrink <out dir> <jpg|webp> <longest width px> <quality> <image>…

Text: prints {"pages": ["…", …], "figures": [n, …], "ocr": [page, …], "code": [[[first, last], …], …]}:
one string per PDF page or PPTX slide (one for a DOCX); for a PDF, how many pictures and drawings each
page has, which pages were read by OCR (macOS's Vision, through ocrmac) because they had no text layer
(a scan), and which of each page's lines (from 0) are program code, by the typewriter font they're
printed in. Those lines have the spaces and indents the page prints; pypdf drops them.

Batch: the text of several PowerPoint and Word files in one process (starting Python is most of the
time for a deck): a JSON array of {"path", "ok": true, "pages", "figures"} or {"path", "ok": false,
"error"}, one per file in order; one unreadable file doesn't stop the rest.

Slides are in the order the deck shows them (ppt/presentation.xml), not the order their files were
made in, and slides the deck no longer shows are left out; text, figure counts and `figure`'s slide
numbers all use that order.

Crop: renders the part of a PDF page in a box given as fractions of the page (0..1, from the top
left) straight from its vectors as a PNG, at up to 300 dpi and at most 2048 px on the longer side
(bridge/visual-compiler.ts). The pixel count is checked before anything is rendered. Prints
{"width", "height", "pageWidth", "pageHeight"} (pixels, then points).

Outline: a PDF's length, whether its pages are slides (wider than tall) and its bookmarks, {"pages": n,
"wide": false, "toc": [{"title", "page", "level"}, …]}, without reading its text (is it a textbook?
bridge/textbook.ts).

Booktext: {"pages": ["…", …]} of a whole textbook, quickly: only for finding its sections, never quoted.

Lines: each page's printed lines in reading order with their boxes as fractions of the page from the
top left, {"36": {"lines": [{"t", "x0", "y0", "x1", "y1"}, …], "drawings": [{"x0", …}, …]}}, so a proof
or an exercise can be named by its lines and shown as the page printed it, its drawings whole. A page
without text is read by OCR.

Clips: pages, or boxes on them, as pictures `<n>.jpg` or `<n>.webp` (in the order asked) for a study
page. The blank over and under what's printed in a box is trimmed; its width stays, for one scale. What
follows a "+" is a drawing that belongs to the box but reaches past its top or bottom: it is shown whole,
without the text beside it; what follows a "-" is one that belongs to other text, and is left out. Shrink: pictures already made, the same way, no wider than asked.

Figure: renders the drawings and pictures on one PDF page (their bounding box, or the whole page
when it is a slide or has none), or a PPTX slide's largest picture, as a JPEG at most 900 px wide.
"""
import functools, json, logging, posixpath, re, sys, unicodedata, zipfile
import xml.etree.ElementTree as ET

# pypdf logs every font it can't fully decode; the text still comes through.
logging.getLogger("pypdf").setLevel(logging.ERROR)

# Pictures or drawings smaller than this share of the page are rules, bullets and logos, not figures.
MIN_AREA = 0.02
MAX_WIDTH = 900


def numeric_order(name):
    return [int(d) if d.isdigit() else d for d in re.split(r"(\d+)", name)]


def xml_text(data):
    """A Word or PowerPoint part's text: paragraph ends become line breaks; every other tag goes."""
    xml = data.decode("utf8", "ignore")
    xml = re.sub(r"</(w:p|a:p)>", "\n", xml)
    text = re.sub(r"<[^>]+>", "", xml)
    return text.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", '"').replace("&apos;", "'")


def zip_target(base_dir, target):
    """A relationship's Target as a path in the zip: relative to base_dir, or from the root with a leading /."""
    if target.startswith("/"):
        return posixpath.normpath(target.lstrip("/"))
    return posixpath.normpath(posixpath.join(base_dir, target))


def local(tag):
    return tag.rsplit("}", 1)[-1]


def pptx_slide_paths(z):
    """The deck's slides in the order it shows them: <p:sldIdLst> in ppt/presentation.xml, through
    its relationships. A deck without those parts falls back to the slide files' numbers."""
    names = set(z.namelist())
    pres, rels = "ppt/presentation.xml", "ppt/_rels/presentation.xml.rels"
    if pres in names and rels in names:
        try:
            targets = {}
            for el in ET.fromstring(z.read(rels)).iter():
                if local(el.tag) == "Relationship" and el.get("TargetMode") != "External" and el.get("Id"):
                    targets[el.get("Id")] = zip_target("ppt", el.get("Target", ""))
            out = []
            for el in ET.fromstring(z.read(pres)).iter():
                if local(el.tag) == "sldId":
                    rid = next((v for k, v in el.attrib.items() if local(k) == "id" and k.startswith("{")), None)
                    path = targets.get(rid)
                    if path in names:
                        out.append(path)
            return out
        except ET.ParseError:
            pass
    return sorted((n for n in names if re.match(r"ppt/slides/slide\d+\.xml$", n)), key=numeric_order)


def docx_text(path):
    with zipfile.ZipFile(path) as z:
        return {"pages": [xml_text(z.read("word/document.xml"))]}


def pptx_text(path):
    with zipfile.ZipFile(path) as z:
        slides = pptx_slide_paths(z)
        return {"pages": [xml_text(z.read(s)) for s in slides], "figures": [len(slide_pictures(z, s)) for s in slides]}


def office_text(path):
    ext = path.lower().rsplit(".", 1)[-1]
    if ext == "docx":
        return docx_text(path)
    if ext == "pptx":
        return pptx_text(path)
    raise ValueError(f"can't read .{ext} files in a batch")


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


def image_text(img):
    from ocrmac import ocrmac
    found = ocrmac.OCR(img, recognition_level="accurate").recognize()
    # Vision's boxes are normalised with the origin at the bottom left: top to bottom, then left to right.
    found.sort(key=lambda r: (-round(r[2][1] + r[2][3], 2), r[2][0]))
    return "\n".join(r[0] for r in found)


def ocr_page(page):
    return image_text(page.render(scale=2).to_pil())


IMAGE_EXTENSIONS = ("jpg", "jpeg", "png", "webp", "gif")


def still(path, side):
    from PIL import Image, ImageOps
    with Image.open(path) as src:
        if src.format not in ("JPEG", "PNG", "WEBP", "GIF") or getattr(src, "is_animated", False):
            raise ValueError("Expected one still image")
        if src.width * src.height > 50_000_000:
            raise ValueError("Image exceeds 50 megapixels")
        src.draft("RGB", (side, side))
        img = ImageOps.exif_transpose(src)
        img.thumbnail((side, side), Image.Resampling.LANCZOS)
        if "A" in img.getbands() or "transparency" in img.info:
            rgba = img.convert("RGBA")
            img = Image.new("RGB", rgba.size, "white")
            img.paste(rgba, mask=rgba.getchannel("A"))
        return img.convert("RGB")


# bridge/math-pages.ts takes ten spaces between words for a formula that's missing from the text, so
# a gap inside a line of code stays under that.
WIDEST_GAP = 9
NARROW = set("fijlrtI")
# Characters the two PDF readers can write differently.
ALIKE = str.maketrans({"\u2018": "'", "\u2019": "'", "\u201b": "'", "\u201c": '"', "\u201d": '"', "\u201f": '"',
                       "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2013": "-", "\u2212": "-", "\u00ad": None})


@functools.lru_cache(maxsize=None)
def unspaced(char):
    """A character as both PDF readers give it: nothing for a space, two letters for a ligature."""
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", char).translate(ALIKE))


def printed(page, widths):
    """The characters a page prints, in drawing order: (text, font, place along its line, place down the
    page, width, height), the way up the page is read. Adds to `widths` how wide each font's letters are."""
    import ctypes
    import pypdfium2.raw as raw
    layer, turn, out = page.get_textpage(), page.get_rotation() % 360, []
    x, y, flags, box = ctypes.c_double(), ctypes.c_double(), ctypes.c_int(), raw.FS_RECTF()
    name = ctypes.create_string_buffer(256)
    for i in range(raw.FPDFText_CountChars(layer)):
        code = raw.FPDFText_GetUnicode(layer, i)
        text = unspaced(chr(code)) if 0 < code < 0x110000 else ""
        if not text or raw.FPDFText_IsGenerated(layer, i):
            continue
        size = raw.FPDFText_GetFontInfo(layer, i, name, len(name), flags)
        font = name.value.decode("utf8", "replace") if 0 < size <= len(name) else ""
        raw.FPDFText_GetCharOrigin(layer, i, x, y)
        raw.FPDFText_GetLooseCharBox(layer, i, box)
        along, down = {0: (x.value, -y.value), 90: (y.value, x.value), 180: (-x.value, y.value), 270: (-y.value, -x.value)}[turn]
        w, h = abs(box.right - box.left), abs(box.top - box.bottom)
        if turn % 180:
            w, h = h, w
        out.append((text, font, along, down, w, h))
        if h > 0 and text.isascii() and text.isalpha():
            letters = widths.setdefault(font, {})
            low, high = letters.get(text, (w / h, w / h))
            letters[text] = min(low, w / h), max(high, w / h)
    layer.close()
    return out


def typewriter_fonts(widths):
    """The fonts that print every letter equally wide, an i like an n."""
    found = set()
    for font, letters in widths.items():
        low, high = min(w for w, _ in letters.values()), max(w for _, w in letters.values())
        if font and len(letters) >= 3 and set(letters) & NARROW and set(letters) - NARROW and 0 < low and high <= 1.01 * low:
            found.add(font)
    return found


def gap_between(a, b, fonts):
    """Whether a line leaves a space between two characters printed one after the other, one or both in typewriter."""
    if a[1] in fonts and b[1] in fonts:
        return round((b[2] - a[2]) / a[4]) > 1
    # Beside a sentence's own words, but not before its comma: a box drawn round the code leaves a gap there too.
    words = (a[0][-1].isalnum() or a[0][-1] in ")]}>\"';") and b[0][0].isalnum()
    return words and (a[1] in fonts or b[1] in fonts) and b[2] - a[2] - a[4] >= 0.15 * a[5]


def code_lines(text, glyphs, fonts):
    """A page's text with its lines of code spaced and indented as the page prints them, and where those
    lines are, a [first, last] for each piece of code. Each of the text's lines is found among the
    characters printed, in order. Only white space ever changes: a line that isn't found stays as it is."""
    stream = [(ch, k) for k, g in enumerate(glyphs) for ch in g[0]]
    drawn = "".join(ch for ch, _ in stream)
    lines, blocks, at = text.split("\n"), [], 0
    for j, line in enumerate(lines):
        chars = [(n, ch) for n, c in enumerate(line) for ch in unspaced(c)]
        key = "".join(ch for _, ch in chars)
        if not key:
            continue
        if not drawn.startswith(key, at):
            # Out of step: only a line that is on the page just once says where it goes on.
            if len(key) < 6 or drawn.count(key) != 1:
                continue
            at = drawn.find(key)
        # The line's own characters, each with the one printed for it.
        row = {}
        for m, (n, _) in enumerate(chars):
            row.setdefault(n, glyphs[stream[at + m][1]])
        row, at = list(row.items()), at + len(key)
        _, _, along, down, w, h = row[0][1]
        level = all(0 < g[4] and abs(g[3] - down) <= 0.15 * h for _, g in row)
        if level and all(g[1] in fonts for _, g in row) and all(b[2] - a[2] >= 0.5 * a[4] for (_, a), (_, b) in zip(row, row[1:])):
            block = blocks[-1] if blocks else None
            if block:
                last, above = block[-1][0], block[-1][1][0][1]
                near = 0.5 * h <= down - above[3] <= 3.5 * h * (j - last) and abs(above[4] - w) <= 0.02 * w
            if block and near and not any(x.strip() for x in lines[last + 1:j]):
                block.append((j, row))
            else:
                blocks.append([(j, row)])
            continue
        # A sentence with code in it: only a space missing from the code, or beside it.
        out, last = "", 0
        for (n, a), (m, b) in zip(row, row[1:]):
            if m == n + 1 and a[4] > 0 and abs(a[3] - b[3]) <= 0.15 * a[5] and gap_between(a, b, fonts):
                out, last = out + line[last:m] + " ", m
        lines[j] = out + line[last:]
    kept = []
    for block in blocks:
        numbers = [lines[j].strip() for j, _ in block]
        # Line numbers in a column of their own, and a bulleted list set in typewriter, aren't code.
        if all(n.isdigit() and int(n) == int(numbers[0]) + k for k, n in enumerate(numbers)) or any(n.startswith("\u2022") for n in numbers):
            continue
        # LaTeX can give each character a cell wider than itself: measure the cell where two characters touch.
        steps = sorted((b[2] - a[2]) / a[4] for _, row in block for (_, a), (_, b) in zip(row, row[1:]))
        steps = [s for s in steps if 0.9 <= s < 1.6]
        cell = steps[len(steps) // 2] if steps else 1
        left = min(row[0][1][2] for _, row in block)
        for j, row in block:
            line, (last, g) = lines[j], row[0]
            out = " " * round((g[2] - left) / (cell * g[4])) + line[:last].strip() + line[last]
            for (_, a), (n, b) in zip(row, row[1:]):
                between = line[last + 1:n]
                gap = round((b[2] - a[2] - cell * a[4]) / (cell * b[4]))
                out, last = out + (between if between.strip() else " " * min(gap, WIDEST_GAP)) + line[n], n
            lines[j] = out + line[last + 1:].rstrip()
        kept.append([block[0][0], block[-1][0]])
    return "\n".join(lines), kept


def code_layout(doc, pages):
    """Puts back the white space pypdf lost in program code, in place, and returns each page's lines of code."""
    widths, fonts = {}, []
    for page in doc:
        fonts.append({g[1] for g in printed(page, widths)})
    typewriter = typewriter_fonts(widths)
    code = [[] for _ in pages]
    for i in range(min(len(pages), len(fonts))):
        if fonts[i] & typewriter:
            # A form feed is a line break here, as it is to cleanText (bridge/pipeline.ts).
            pages[i], code[i] = code_lines(pages[i].replace("\f", "\n"), printed(doc[i], {}), typewriter)
    return code


def pdf_text(path):
    import pypdf, pypdfium2
    reader = pypdf.PdfReader(path)
    pages = [(p.extract_text() or "") for p in reader.pages]
    doc = pypdfium2.PdfDocument(path)
    try:
        code = code_layout(doc, pages)
    except Exception as e:  # noqa: BLE001 - the words are all there without it
        print(f"code layout: {e}", file=sys.stderr)
        code = [[] for _ in pages]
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
                pages[i], code[i] = text, []
                ocr.append(i + 1)
                # A scanned page is one big picture of itself, not a figure.
                figures[i] = 0
    return {"pages": pages, "figures": figures, "ocr": ocr, "code": code}


# Slide pictures smaller than this are logos and bullets.
MIN_SLIDE_PICTURE = 8000
PICTURE = re.compile(r"\.(png|jpe?g|gif|bmp|tiff?)$", re.I)


def slide_pictures(z, slide):
    """The pictures a slide (its path in the zip) shows, from its relationships, largest first: (zip name, size)."""
    rels = posixpath.join(posixpath.dirname(slide), "_rels", posixpath.basename(slide) + ".rels")
    names = set(z.namelist())
    if rels not in names:
        return []
    try:
        root = ET.fromstring(z.read(rels))
    except ET.ParseError:
        return []
    found = set()
    for el in root.iter():
        target = el.get("Target", "")
        if local(el.tag) == "Relationship" and el.get("TargetMode") != "External" and "media/" in target:
            name = zip_target(posixpath.dirname(slide), target)
            if name in names and PICTURE.search(name):
                found.add((name, z.getinfo(name).file_size))
    return sorted((f for f in found if f[1] >= MIN_SLIDE_PICTURE), key=lambda f: (-f[1], f[0]))


def pptx_figure(path, n, out):
    """A slide's figure: its largest picture (shapes drawn in PowerPoint aren't pictures; export to PDF for those)."""
    from io import BytesIO
    from PIL import Image
    with zipfile.ZipFile(path) as z:
        slides = pptx_slide_paths(z)
        if not 1 <= n <= len(slides):
            raise SystemExit(f"slide {n} out of range")
        pics = slide_pictures(z, slides[n - 1])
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
    if path.lower().rsplit(".", 1)[-1] in IMAGE_EXTENSIONS:
        if n != 1:
            raise ValueError("Image has only one page")
        img = still(path, 1100)
        img.save(out, "JPEG", quality=82, optimize=True)
        print(json.dumps({"width": img.width, "height": img.height}))
        return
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


MAX_CROP_DPI = 300
MAX_CROP_SIDE = 2048
MAX_CROP_PIXELS = MAX_CROP_SIDE * MAX_CROP_SIDE


def crop(path, number, x, y, w, h, dpi, side, out):
    import math
    import pypdfium2
    for v in (x, y, w, h, dpi):
        if not math.isfinite(v):
            raise SystemExit("crop box must be finite numbers")
    x, y = min(max(x, 0.0), 1.0), min(max(y, 0.0), 1.0)
    w, h = min(max(w, 0.0), 1.0 - x), min(max(h, 0.0), 1.0 - y)
    if w < 0.005 or h < 0.005:
        raise SystemExit("crop box is empty")
    dpi = min(max(dpi, 36.0), MAX_CROP_DPI)
    side = min(max(side, 64), MAX_CROP_SIDE)
    doc = pypdfium2.PdfDocument(path)
    try:
        if number < 1 or number > len(doc):
            raise SystemExit(f"no page {number} (the file has {len(doc)})")
        page = doc[number - 1]
        width, height = page.get_size()
        cw, ch = w * width, h * height
        scale = dpi / 72
        if max(cw, ch) * scale > side:
            scale = side / max(cw, ch)
        # Checked before rendering: the bitmap is never allocated beyond the budget.
        if math.ceil(cw * scale) * math.ceil(ch * scale) > MAX_CROP_PIXELS:
            raise SystemExit("crop would be too many pixels")
        # pypdfium2 crops by how much to cut from each side (left, bottom, right, top), in points.
        cut = (x * width, height - (y + h) * height, width - (x + w) * width, y * height)
        img = page.render(scale=scale, crop=cut).to_pil()
        img.save(out, "PNG", optimize=True)
        json.dump({"width": img.width, "height": img.height, "pageWidth": width, "pageHeight": height}, sys.stdout)
        page.close()
    finally:
        doc.close()


def trim_white_margins(image):
    """Keep every non-white pixel, plus breathing room for tiny exponents at the edges."""
    from PIL import Image, ImageChops
    box = ImageChops.difference(image, Image.new("RGB", image.size, "white")).getbbox()
    if not box:
        return image
    left, top, right, bottom = box
    return image.crop((max(0, left - 16), max(0, top - 16),
                       min(image.width, right + 16), min(image.height, bottom + 16)))


def clear_of_ink(page, top, bottom, left, right):
    """Move a clip's edges out past print they would slice, to the next blank row: a scan's text often
    gives a matrix or a fraction a box that is too short. Only print joined to what's inside, or the
    last pixels of a line, and never far; a neighbour's stray edge does less harm than a lost row."""
    reach, gap = round(page.height * 0.016), max(2, round(page.height * 0.0015))
    low, high = max(0, top - 3 * reach), min(page.height, bottom + 3 * reach)
    dark = page.crop((left, low, right, high)).convert("L").point(lambda v: 1 if v < 128 else 0)
    width, data = dark.width, dark.tobytes()
    inked = [data.count(1, y * width, (y + 1) * width) > 1 for y in range(high - low)]
    at = lambda y: 0 <= y - low < len(inked) and inked[y - low]

    def rows(edge, step):  # from the edge to the first blank gap that way
        n = 0
        while n <= reach and any(at(edge + step * (n + k)) for k in range(gap)):
            n += 1
        return n

    def settle(edge, out):  # `edge` is the first row outside, `out` the way there
        if not at(edge) or not at(edge - out):
            return edge
        more = rows(edge, out)
        return edge + out * more if more <= (reach if rows(edge, -out) > reach else 2 * gap) else edge

    return max(0, settle(top - 1, -1) + 1), min(page.height, settle(bottom, 1))


def without_slivers(image, reach):
    """White out a neighbour's last or first pixels at a clip's edge: print that touches the edge and
    ends at a blank gap within `reach` rows. What runs on further is the clip's own."""
    dark = image.convert("L").point(lambda v: 1 if v < 128 else 0)
    width, data = dark.width, dark.tobytes()
    inked = lambda y: data.count(1, y * width, (y + 1) * width) > 1
    image = image.copy()
    for rows in (range(image.height), range(image.height - 1, -1, -1)):
        if not image.height or not inked(rows[0]):
            continue
        end = next((n for n, y in enumerate(rows) if n + 1 < len(rows) and not inked(y) and not inked(rows[n + 1])), None)
        if end is not None and end <= reach:
            image.paste("white", (0, min(rows[0], rows[end]), width, max(rows[0], rows[end]) + 1))
    return image


def trim_blank_rows(image):
    """Drop the blank over and under what's printed, a scan's specks not counted as print."""
    small = image.convert("L").reduce(8)
    box = small.point(lambda v: 255 if v < 225 else 0).getbbox()
    if not box:
        return image
    return image.crop((0, max(0, box[1] * 8 - 16), image.width, min(image.height, box[3] * 8 + 16)))


def inspect_page(path, number):
    """Show one suspect page. Compare edge strength at two scales as a blur warning."""
    import base64, io, pypdfium2
    from PIL import ImageFilter, ImageStat
    doc = pypdfium2.PdfDocument(path)
    page = doc[number - 1]
    image = page.render(scale=min(3, 1100 / max(page.get_size()))).to_pil().convert("RGB")
    mono = image.convert("L")
    def edges(img):
        return ImageStat.Stat(img.filter(ImageFilter.FIND_EDGES).crop((2, 2, img.width-2, img.height-2))).rms[0]
    soft = False
    if min(image.size) > 8:
        sharp = edges(mono)
        soft = sharp > 0 and edges(mono.filter(ImageFilter.GaussianBlur(1))) > sharp * 0.72
    buf = io.BytesIO()
    image.thumbnail((760, 760))
    image.save(buf, "JPEG", quality=78)
    print(json.dumps({"image": base64.b64encode(buf.getvalue()).decode(), "soft": soft}))


def page_layouts(path, numbers):
    """Fingerprint visible content. Offer a crop only below a verified band of prose."""
    import hashlib, pypdfium2
    doc = pypdfium2.PdfDocument(path)
    result = {}
    for number in numbers:
        page = doc[number - 1]
        width, height = page.get_size()
        image = page.render(scale=min(3, 1400 / max(width, height))).to_pil().convert("RGB")
        digest = hashlib.sha256(str(image.size).encode() + image.tobytes()).hexdigest()
        item = {"digest": digest}
        # Only trim a plain-text introduction, separated from the remaining ink by
        # white space. No OCR, illustrations, table rules or handwriting in this band.
        if not page.get_rotation():
            text = page.get_textpage()
            top = max((o.get_pos()[3] for o in page.get_objects()
                       if o.type != pypdfium2.raw.FPDF_PAGEOBJ_TEXT), default=0)
            ink = image.convert("L").point(lambda x: 255 if x < 241 else 0)
            ys = ink.getprojection()[1]
            for j in range(int(image.height * .77), int(image.height * .22), -1):
                # Check each gap once, immediately above its next inked line.
                if j + 7 >= len(ys) or not ys[j+7] or any(ys[j-6:j+7]):
                    continue
                y = height * (1 - j / image.height)
                if top > y:
                    continue
                prefix = text.get_text_bounded(bottom=y).strip()
                if len(prefix) < 65 or not re.fullmatch(r"[A-Za-z\s,.:;?!’'“”()-]+", prefix):
                    continue
                if not prefix.endswith((".", ":", "?")):
                    continue
                item.update(prefix=prefix, cut=j / image.height)
                break
            text.close()
        result[number] = item
        page.close()
    doc.close()
    print(json.dumps(result))


def outline(path):
    import pypdfium2
    doc = pypdfium2.PdfDocument(path)
    toc = []
    for item in doc.get_toc():
        if item.page_index is not None and (item.title or "").strip():
            toc.append({"title": item.title.strip()[:200], "page": item.page_index + 1, "level": item.level})
    # The cover is often its own shape: a page from the middle says what the rest are.
    width, height = doc[len(doc) // 2].get_size()
    print(json.dumps({"pages": len(doc), "wide": width > height, "toc": toc[:3000]}))
    doc.close()


def book_text(path):
    import pypdfium2
    doc = pypdfium2.PdfDocument(path)
    pages = []
    for i in range(len(doc)):
        page = doc[i]
        text = page.get_textpage()
        words = text.get_text_bounded().replace("\r\n", "\n").replace("\r", "\n")
        text.close()
        if len(words.strip()) < 30:
            try:
                from ocrmac import ocrmac
                found = ocrmac.OCR(page.render(scale=1.5).to_pil(), recognition_level="fast").recognize()
                found.sort(key=lambda r: (-round(r[2][1] + r[2][3], 2), r[2][0]))
                words = "\n".join(r[0] for r in found)
            except Exception as e:  # noqa: BLE001 - a page OCR can't read stays empty
                print(f"ocr page {i + 1}: {e}", file=sys.stderr)
        pages.append(words)
        page.close()
    doc.close()
    print(json.dumps({"pages": pages}))


def page_lines(page):
    """The page's words joined into printed lines, in the file's own reading order (which follows columns)."""
    width, height = page.get_size()
    text = page.get_textpage()
    lines = []
    for i in range(text.count_rects()):
        left, bottom, right, top = text.get_rect(i)
        words = re.sub(r"\s+", " ", text.get_text_bounded(left, bottom, right, top)).strip()
        if not words:
            continue
        x0, y0, x1, y1 = left / width, 1 - top / height, right / width, 1 - bottom / height
        last = lines[-1] if lines else None
        # The same line: level with it, and next along it. A wide gap is another column.
        if last:
            level = min(last["y1"], y1) - max(last["y0"], y0)
            if level >= 0.4 * min(last["y1"] - last["y0"], y1 - y0) and -0.01 <= x0 - last["x1"] <= 0.06:
                last["t"] += " " + words
                last.update(x1=max(last["x1"], x1), y0=min(last["y0"], y0), y1=max(last["y1"], y1))
                continue
        lines.append({"t": words, "x0": x0, "y0": y0, "x1": x1, "y1": y1})
    text.close()
    if not lines:
        from ocrmac import ocrmac
        found = ocrmac.OCR(page.render(scale=2).to_pil(), recognition_level="accurate").recognize()
        # Vision's boxes are (x, y, width, height) from the bottom left.
        found.sort(key=lambda r: (-round(r[2][1] + r[2][3], 2), r[2][0]))
        lines = [{"t": t, "x0": x, "y0": 1 - y - h, "x1": x + w, "y1": 1 - y} for t, _, (x, y, w, h) in found]
    for line in lines:
        for k in ("x0", "y0", "x1", "y1"):
            line[k] = round(min(1.0, max(0.0, line[k])), 4)
    return lines


def drawings_in(image, lines):
    """Boxes of the drawings on a page, found by their ink: a scan's text has none of them. Strokes that
    touch make one piece; a piece far taller than a line of print is a drawing, with the labels around it."""
    width = 600
    small = image.convert("L").resize((width, max(1, round(image.height * width / image.width))))
    height = small.height
    ink = small.point(lambda v: 1 if v < 200 else 0).tobytes()
    parent, boxes, above = [], [], []
    join = lambda p, q: (min(p[0], q[0]), min(p[1], q[1]), max(p[2], q[2]), max(p[3], q[3]))
    near = lambda p, q, dx, dy: p[0] - dx < q[2] and q[0] < p[2] + dx and p[1] - dy < q[3] and q[1] < p[3] + dy

    def root(i):
        while parent[i] != i:
            i = parent[i]
        return i

    for y in range(height):
        row, k = [], 0
        for run in re.finditer(rb"\x01+", ink[y * width:(y + 1) * width]):
            a, b = run.span()
            while k < len(above) and above[k][1] < a:
                k += 1
            touching = {root(piece) for start, _, piece in above[k:k + b - a + 2] if start <= b}
            piece, box = min(touching, default=len(parent)), (a, y, b, y + 1)
            if not touching:
                parent.append(piece)
                boxes.append(box)
            for other in touching:
                parent[other] = piece
                box = join(box, boxes[other])
            boxes[piece] = box
            row.append((a, b, piece))
        above = row
    pieces = [box for i, box in enumerate(boxes) if parent[i] == i]

    def merged(some, dx, dy):
        out = []
        for box in some:
            while near_one := next((o for o in out if near(box, o, dx, dy)), None):
                out.remove(near_one)
                box = join(box, near_one)
            out.append(box)
        return out

    # Not a rule, a bracket, a page's frame or the header.
    big = [p for p in pieces if 0.04 * width <= p[2] - p[0] <= 0.95 * width and 0.03 * height <= p[3] - p[1] <= 0.6 * height and p[1] > 0.06 * height]
    # A drawing's labels are short; a sentence beside it isn't one. (A garbled scan can put a "line" over a whole drawing.)
    printed = [(l["x0"] * width, l["y0"] * height, l["x1"] * width, l["y1"] * height) for l in lines if l["y1"] - l["y0"] < 0.025]
    said = [q for q in printed if q[2] - q[0] > 0.15 * width]
    beside = lambda p: any(q[0] - 2 <= (p[0] + p[2]) / 2 <= q[2] + 2 and q[1] - 1 <= (p[1] + p[3]) / 2 <= q[3] + 1 for q in said)
    loose = [q for q in printed if q not in said] + [p for p in pieces if p not in big and p[3] - p[1] < 0.06 * height and not beside(p)]
    out = []
    for box in merged(big, 0.01 * width, 0.006 * height):
        for dx, dy in ((0.018, 0.01), (0.012, 0.006)):
            for p in [p for p in loose if near(box, p, dx * width, dy * height)]:
                box = join(box, p)
        out.append(box)
    return [{"x0": round(b[0] / width, 4), "y0": round(b[1] / height, 4), "x1": round(b[2] / width, 4), "y1": round(b[3] / height, 4)}
            for b in sorted(merged(out, 0, 0), key=lambda b: (b[1], b[0]))]


def lines_of(path, numbers):
    import pypdfium2
    doc = pypdfium2.PdfDocument(path)
    out = {}
    for n in numbers:
        page = doc[n - 1]
        lines = page_lines(page)
        out[n] = {"lines": lines, "drawings": drawings_in(page.render(scale=900 / page.get_width()).to_pil(), lines)}
        page.close()
    print(json.dumps(out))
    doc.close()


def with_drawings(page, box, drawings):
    """A clip and the drawings that reach past its top or bottom, the text beside them there left out."""
    from PIL import Image
    left, top, right, bottom = box
    bands = {True: [], False: []}  # over the clip, under it
    for x0, y0, x1, y1 in drawings:
        if y0 < top:
            bands[True].append((x0, y0, x1, min(y1, top)))
        if y1 > bottom:
            bands[False].append((x0, max(y0, bottom), x1, y1))
    gap = round(page.height * 0.008)

    def band(parts):
        first, last = min(p[1] for p in parts), max(p[3] for p in parts)
        image = Image.new("RGB", (right - left, last - first), "white")
        for x0, y0, x1, y1 in parts:
            x0, x1 = max(left, x0), min(right, x1)
            if x1 > x0:
                image.paste(page.crop((x0, y0, x1, y1)), (x0 - left, y0 - first))
        return image

    clip = page.crop(box)
    if not drawings:
        clip = without_slivers(clip, round(page.height * 0.008))
    stack = [clip]
    if bands[True]:
        stack[:0] = [band(bands[True])] + ([gap] if max(p[3] for p in bands[True]) < top else [])
    if bands[False]:
        stack += ([gap] if min(p[1] for p in bands[False]) > bottom else []) + [band(bands[False])]
    size = lambda part: part if isinstance(part, int) else part.height
    out, y = Image.new("RGB", (right - left, sum(map(size, stack))), "white"), 0
    for part in stack:
        if not isinstance(part, int):
            out.paste(part, (0, y))
        y += size(part)
    return out


def save_picture(image, out, i, kind, quality):
    from pathlib import Path
    if kind == "webp":
        image.save(Path(out) / f"{i}.webp", "WEBP", quality=quality, method=6)
    else:
        image.save(Path(out) / f"{i}.jpg", "JPEG", quality=quality, optimize=True)


def clips(path, out, kind, width, quality, specs):
    import pypdfium2
    doc = pypdfium2.PdfDocument(path)
    last = None
    for i, spec in enumerate(specs):
        asked, *drawings = re.split(r"(?=[+-])", spec)
        number, *box = asked.split(":")
        # Boxes on one page come together: it is drawn once.
        if last is None or last[0] != number:
            page = doc[int(number) - 1]
            last = (number, page.render(scale=min(5, width / page.get_width())).to_pil().convert("RGB"))
            page.close()
        image = last[1]
        if box:
            x0, y0, x1, y1 = (min(1.0, max(0.0, float(v))) for v in box)
            if x1 - x0 < 0.01 or y1 - y0 < 0.004:
                raise ValueError("empty box")
            left, right = round(x0 * image.width), round(x1 * image.width)
            top, bottom = clear_of_ink(image, round(y0 * image.height), round(y1 * image.height), left, right)
            sides = (image.width, image.height, image.width, image.height)
            whole = {"+": [], "-": []}
            for d in drawings:
                whole[d[0]].append(tuple(round(min(1.0, max(0.0, float(v))) * n) for v, n in zip(d[1:].split(":"), sides)))
            if whole["-"]:
                image = image.copy()  # the next box may be on the same page
                for x0, y0, x1, y1 in whole["-"]:
                    image.paste("white", (x0 - 3, y0 - 3, x1 + 3, y1 + 3))
            image = trim_blank_rows(with_drawings(image, (left, top, right, bottom), whole["+"]))
        else:
            image = trim_white_margins(image)
        save_picture(image, out, i, kind, quality)
    doc.close()


def _label(draw, at, text, size):
    from PIL import ImageFont
    font = ImageFont.load_default(size=size)
    left, top, right, bottom = draw.textbbox(at, text, font=font)
    draw.rectangle((left - 4, top - 3, right + 4, bottom + 3), fill="#c00000")
    draw.text(at, text, font=font, fill="white")


def sheets(out, plan):
    """Each part's pictures on one sheet, named, for a model to look over: [{"label", "pictures": [{"label", "file"}]}]."""
    from pathlib import Path
    from PIL import Image, ImageDraw
    WIDTH, HEAD, TALL = 900, 34, 1900
    for i, part in enumerate(json.loads(Path(plan).read_text())):
        columns, y = [[]], 0
        for p in part["pictures"]:
            with Image.open(p["file"]) as source:
                image = source.convert("RGB")
            image = image.resize((WIDTH, max(1, round(image.height * WIDTH / image.width))), Image.LANCZOS)
            if y and y + image.height > TALL:
                columns.append([])
                y = 0
            columns[-1].append((p["label"], image))
            y += image.height + HEAD
        height = HEAD + max(sum(im.height + HEAD for _, im in c) for c in columns)
        sheet = Image.new("RGB", (len(columns) * (WIDTH + 20), height), "#dddddd")
        draw = ImageDraw.Draw(sheet)
        _label(draw, (8, 6), part["label"], 20)
        for k, column in enumerate(columns):
            y = HEAD
            for name, image in column:
                _label(draw, (k * (WIDTH + 20) + 8, y + 6), name, 20)
                sheet.paste(image, (k * (WIDTH + 20), y + HEAD))
                y += image.height + HEAD
        sheet.thumbnail((2000, 2000))
        sheet.save(Path(out) / f"{i}.jpg", "JPEG", quality=72, optimize=True)


def ruled(path, out, plan):
    """Whole pages with rulers in fractions of the page and the boxes cut from them so far, for a
    model to say where to cut instead: [{"page", "boxes": [{"label", "box"}]}]."""
    import pypdfium2
    from pathlib import Path
    from PIL import Image, ImageDraw
    doc = pypdfium2.PdfDocument(path)
    for i, item in enumerate(json.loads(Path(plan).read_text())):
        page = doc[item["page"] - 1]
        image = page.render(scale=1300 / page.get_width()).to_pil().convert("RGB")
        page.close()
        edge = 60
        sheet = Image.new("RGB", (image.width + edge, image.height + edge), "white")
        sheet.paste(image, (edge, edge))
        draw = ImageDraw.Draw(sheet)
        for n in range(21):
            x, y = edge + round(image.width * n / 20), edge + round(image.height * n / 20)
            draw.line((x, edge - 10, x, sheet.height), fill="#9ec5ff", width=1)
            draw.line((edge - 10, y, sheet.width, y), fill="#9ec5ff", width=1)
            if n < 20:
                draw.text((x + 2, 24), f"{n / 20:.2f}", fill="#0044aa", font_size=18)
            draw.text((6, y - 9 if n else y), f"{n / 20:.2f}", fill="#0044aa", font_size=18)
        for b in item["boxes"]:
            x0, y0, x1, y1 = (edge + round(v * size) for v, size in zip(b["box"], (image.width, image.height) * 2))
            draw.rectangle((x0, y0, x1, y1), outline="#c00000", width=3)
            _label(draw, (x0 + 6, y0 + 4), b["label"], 18)
        sheet.save(Path(out) / f"{i}.jpg", "JPEG", quality=72, optimize=True)
    doc.close()


def shrink(out, kind, width, quality, files):
    from PIL import Image
    for i, file in enumerate(files):
        with Image.open(file) as source:
            image = source.convert("RGB")
        if image.width > width:
            image = image.resize((width, max(1, round(image.height * width / image.width))), Image.LANCZOS)
        save_picture(image, out, i, kind, quality)


def main(argv):
    if argv[1] == "outline":
        return outline(argv[2])
    if argv[1] == "booktext":
        return book_text(argv[2])
    if argv[1] == "lines":
        return lines_of(argv[2], [int(n) for n in argv[3:]])
    if argv[1] == "clips":
        return clips(argv[2], argv[3], argv[4], int(argv[5]), int(argv[6]), argv[7:])
    if argv[1] == "sheets":
        return sheets(argv[2], argv[3])
    if argv[1] == "ruled":
        return ruled(argv[2], argv[3], argv[4])
    if argv[1] == "shrink":
        return shrink(argv[2], argv[3], int(argv[4]), int(argv[5]), argv[6:])
    if argv[1] == "layouts":
        return page_layouts(argv[2], map(int, argv[3:]))
    if argv[1] == "inspect":
        return inspect_page(argv[2], int(argv[3]))
    if argv[1] == "pages":
        # pages <file.pdf> <out dir> <longest side px> <page>…: whole pages, for a model to read (or show).
        import pypdfium2
        from pathlib import Path
        if argv[2].lower().rsplit(".", 1)[-1] in IMAGE_EXTENSIONS:
            if argv[5:] != ["1"]:
                raise ValueError("Image has only one page")
            img = still(argv[2], int(argv[4]))
            img.save(Path(argv[3]) / "page-1.jpg", quality=87, optimize=True)
            return
        doc = pypdfium2.PdfDocument(argv[2])
        side = int(argv[4])
        for spec in argv[5:]:
            num, _, fraction = spec.partition(":")
            number = int(num)
            page = doc[number - 1]
            width, height = page.get_size()
            image = page.render(scale=min(3, side / max(width, height))).to_pil()
            image = image.convert("RGB")
            if fraction and 0 < float(fraction) < .8:
                image = image.crop((0, round(float(fraction) * image.height), image.width, image.height))
            if side > 1200:
                image = trim_white_margins(image)
            image.save(Path(argv[3]) / f"page-{number}.jpg", quality=85 if side > 1200 else 70, optimize=True)
            page.close()
        doc.close()
        return
    if argv[1] == "figure":
        return figure(argv[2], int(argv[3]), argv[4])
    if argv[1] == "crop":
        return crop(argv[2], int(argv[3]), *map(float, argv[4:8]), float(argv[8]), int(argv[9]), argv[10])
    if argv[1] == "batch-office":
        results = []
        for path in argv[2:]:
            try:
                results.append({"path": path, "ok": True, **office_text(path)})
            except Exception as e:  # noqa: BLE001 - one bad file is reported, the rest still read
                results.append({"path": path, "ok": False, "error": f"{type(e).__name__}: {e}"})
        json.dump(results, sys.stdout, ensure_ascii=False)
        return
    path = argv[1]
    ext = path.lower().rsplit(".", 1)[-1]
    if ext == "pdf":
        out = pdf_text(path)
    elif ext in IMAGE_EXTENSIONS:
        img = still(path, 2600)
        try:
            text = image_text(img)
        except Exception as e:
            print(f"image OCR unavailable: {e}", file=sys.stderr)
            text = ""
        out = {"pages": [text], "figures": [1], "ocr": [1] if text.strip() else []}
    elif ext in ("docx", "pptx"):
        out = office_text(path)
    else:
        raise SystemExit(f"can't read .{ext} files")
    json.dump(out, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main(sys.argv)
