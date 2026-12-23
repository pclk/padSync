"""Local PDF registration and crops. Only pages explicitly supplied by the pipeline are opened."""
import base64
import hashlib
import io
import json
import sys
from pathlib import Path


def encode(image, side, quality):
    out = io.BytesIO()
    copy = image.copy()
    copy.thumbnail((side, side))
    copy.save(out, "JPEG", quality=quality, optimize=True)
    return base64.b64encode(out.getvalue()).decode()


def regions(request):
    from PIL import Image, ImageChops
    import pypdfium2 as pdf

    def render(doc, n):
        page = doc[n-1]
        image = page.render(scale=min(4, 2100 / max(page.get_size()))).to_pil().convert("RGB")
        page.close()
        return image

    def dark(image):
        return image.convert("L").point(lambda v: 255 if v < 200 else 0)

    def runs(mask):
        # Group rows of print, joining a fraction's numerator, rule and denominator.
        rows = []
        for y, present in enumerate(mask.getprojection()[1]):
            if not present:
                continue
            if not rows or y - rows[-1][1] > mask.height * .035:
                rows.append([y, y])
            rows[-1][1] = y
        return rows

    def block(image, box, n, qpage, index, certain, blank=None):
        piece = image.crop(box)
        ink = dark(piece).getbbox()
        if not ink:
            return
        x, y, r, b = ink
        trim = (max(0,x-16),max(0,y-16),min(piece.width,r+16),min(piece.height,b+16))
        piece = piece.crop(trim)
        details = {}
        if certain and blank is not None and not request.get("locateOnly"):
            # Only remove matching print on a registered pair. Keep original
            # coordinates, ink colours, and a separate untouched review image.
            delta = ImageChops.difference(piece, blank.crop(box).crop(trim))
            added = delta.convert("L").point(lambda v: 255 if v > 15 else 0)
            layer = Image.composite(piece, Image.new("RGB", piece.size, "white"), added)
            if dark(layer).histogram()[255] > 100:
                details["layer"] = encode(layer,1600,94)
        red, green, blue = piece.split()
        marks = ImageChops.subtract(red, ImageChops.lighter(green,blue)).histogram()
        return dict(page=n, questionPage=qpage, index=index, registered=certain,
                    red=sum(marks[100:]) > 35,
                    digest=hashlib.sha256(piece.tobytes()).hexdigest(), image=encode(piece,1600,92), **details)

    ans = pdf.PdfDocument(request["file"])
    questions = pdf.PdfDocument(request["questions"]) if request.get("questions") else None
    out = []
    for n in request["pages"]:
        image = render(ans, n)
        w,h = image.size
        mask = dark(image)
        # Use the question sheet only when the printed pixels actually coincide.
        found = False
        if questions and str(n) in request["counts"] and n <= len(questions):
            blank = render(questions,n)
            if image.size == blank.size:
                paper = dark(blank)
                rows = runs(paper)
                missing = ImageChops.subtract(paper,mask).histogram()[255]
                added = ImageChops.subtract(mask,paper).histogram()[255]
                total = paper.histogram()[255]
                if total > 150 and missing < .04 * total and added > 100 and rows:
                    found = True
                    edges = [0]
                    ink = mask.getprojection()[1]
                    for before, after in zip(rows, rows[1:]):
                        # Prefer a clear gap. Never cut through the printed question.
                        mid = (before[1]+after[0])//2
                        choices = [j for j in range(before[1]+5, after[0]-4) if not any(ink[j-4:j+5])]
                        edges.append(min(choices, key=lambda j:abs(j-mid), default=mid))
                    edges.append(h)
                    for i,(start,end) in enumerate(zip(edges,edges[1:])):
                        # Overlap ambiguous seams to preserve notes that extend above
                        # or below a problem. The model must identify its printed prompt.
                        margin = int(h*.085)
                        upper = start if not i or not any(ink[start-12:start+12]) else max(rows[i-1][1],start-margin)
                        lower = end
                        piece = image
                        if end < h and any(ink[end-12:end+12]):
                            # Long fractions can wrap below the *next* prompt on the
                            # right. Retain that working but hide the adjoining prompt.
                            lower = min(h,end+int(h*.115))
                            next_y, last = rows[i+1]
                            bounds = paper.crop((0,next_y,w,last+1)).getbbox()
                            if bounds and lower > next_y:
                                piece = image.copy()
                                piece.paste("white",(0,next_y-2,bounds[2]+2,lower))
                        out.append(block(piece,(0,upper,w,lower),n,n,i,len(rows)==request["counts"][str(n)],blank))
        if not found:
            out.append(block(image,(0,0,w,h),n,None,0,False))
    # Keep a possible continuation with its prompt. It is only accepted when
    # the readers explicitly confirm this link and the final result checks out.
    by_page = {row["page"]:row for row in out if row}
    for n,row in by_page.items():
        prior = by_page.get(n-1)
        if (not prior or not prior["registered"] or row["questionPage"] or
                str(n) in request["counts"] or row["registered"]):
            continue
        top, bottom = [Image.open(io.BytesIO(base64.b64decode(r["image"]))) for r in (prior,row)]
        if bottom.height > bottom.width:
            continue  # dense or unrelated sheet, keep it separate
        sheet = Image.new("RGB",(max(top.width,bottom.width),top.height+24+bottom.height),"white")
        sheet.paste(top)
        sheet.paste("#aaaaaa",(0,top.height+11,sheet.width,top.height+13))
        sheet.paste(bottom,(0,top.height+24))
        prior.update(image=encode(sheet,1800,92),red=prior["red"] or row["red"],endPage=n,
                     digest=hashlib.sha256((prior["digest"]+row["digest"]).encode()).hexdigest())
        if prior.get("layer"):
            sheet.paste(Image.open(io.BytesIO(base64.b64decode(prior["layer"]))))
            prior["layer"] = encode(sheet,1800,94)
            prior["seam"] = round((top.height+12)/sheet.height,4)
        out.remove(row)
    ans.close()
    if questions:
        questions.close()
    if request.get("locateOnly"):
        for row in out:
            if row:
                del row["image"]
    else:
        for row in out:
            if row and row.get("layer"):
                row["bands"] = bands(Image.open(io.BytesIO(base64.b64decode(row["layer"]))), row.get("seam"))
    return [row for row in out if row]


def bands(layer, seam):
    """Projection gutters offer crop anchors, never evidence of a formula."""
    w, h = layer.size
    mask = layer.convert("L").point(lambda v: 255 if v < 190 else 0)
    if seam:
        mid = round(seam*h)
        mask.paste(0, (0,mid-4,w,mid+4))

    def groups(projection, gap):
        spans = []
        for n, present in enumerate(projection):
            if present:
                if not spans or n - spans[-1][1] > gap:
                    spans.append([n,n])
                spans[-1][1] = n+1
        return spans

    result = []
    # Keep fraction bars and scripts together. Split widely separated side work.
    for y,b in groups(mask.getprojection()[1], max(6, w*.009)):
        strip = mask.crop((0,y,w,b))
        for x,r in groups(strip.getprojection()[0], w*.08):
            ink = strip.crop((x,0,r,b-y))
            if ink.histogram()[255] < 70:
                continue
            _,top,_,bottom = ink.getbbox()
            result.append([round(v,4) for v in (x/w,(top+y)/h,r/w,(bottom+y)/h)])
    return result[:32]


def without_scraps(im, reach, gap):
    """Drop what a box a little too wide caught of its neighbours: ink at an edge, no further in
    than `reach`, with a clear gap before the drawing. Sizes are pixels across and down."""
    from PIL import Image, ImageChops
    mask = ImageChops.difference(im, Image.new("RGB", im.size, "white")).convert("L").point(lambda v: 255 if v > 24 else 0)
    box = [0, 0, *im.size]

    def scrap(line, far, space):
        if not any(line[:3]):
            return 0
        clear = 0
        for i, ink in enumerate(line[:far + space]):
            clear = 0 if ink else clear + 1
            if clear == space:
                return i + 1 - space
        return 0

    # Top and bottom first and again last: a strip of the row above can bridge the gaps at the sides.
    for axis in (1, 0, 1):
        line = list(mask.crop(tuple(box)).getprojection()[axis])
        far = min(reach[axis], len(line) // 4)
        before, after = scrap(line, far, gap[axis]), scrap(line[::-1], far, gap[axis])
        if any(line[before:len(line) - after]):
            box[axis] += before
            box[axis + 2] -= after
    return im.crop(tuple(box))


def crop(request):
    from PIL import Image
    im = Image.open(io.BytesIO(base64.b64decode(request["image"]))).convert("RGB")
    if request.get("correction"):
        # Focus on the actual pen stroke inside this expression, not nearby
        # annotations. Never infer a sign from red pixels alone.
        from PIL import ImageChops
        x,y,r,b = request["rect"]
        w,h = im.size
        left,top = int(w*x),int(h*y)
        red,green,blue = im.crop((left,top,round(w*r),round(h*b))).split()
        mask = ImageChops.subtract(red,ImageChops.lighter(green,blue)).point(lambda v: 255 if v>75 else 0)
        bounds = mask.getbbox()
        if not bounds or mask.histogram()[255] < 10:
            return None
        x1,y1,x2,y2 = bounds
        return [max(0,(left+x1)/w-.015),max(0,(top+y1)/h-.03),
                min(1,(left+x2)/w+.025),min(1,(top+y2)/h+.04)]
    if "rect" in request:
        x,y,r,b = request["rect"]
        if not (0 <= x < r <= 1 and 0 <= y < b <= 1):
            raise ValueError("Invalid crop")
        page = im.size
        im = im.crop((int(x*im.width),int(y*im.height),max(int(x*im.width)+1,round(r*im.width)),max(int(y*im.height)+1,round(b*im.height))))
        if request.get("drawing"):
            im = without_scraps(im, [round(.04*n) for n in page], [max(3, round(.004*n)) for n in page])
    if request.get("zoom") and max(im.size)<1200:
        factor = min(2.5,1200/max(im.size))
        im = im.resize((max(1,round(im.width*factor)),max(1,round(im.height*factor))),Image.Resampling.LANCZOS)
    return encode(im, request.get("side",1600), 92 if request.get("zoom") else 88)


if __name__ == "__main__":
    data = json.loads(Path(sys.argv[1]).read_text())
    if "validate" in data:
        from ink_validate import validate, validate_step
        print(json.dumps([validate_step(item) if "line" in item else validate(item) for item in data["validate"]]))
    elif "crops" in data:
        print(json.dumps([crop(item) for item in data["crops"]]))
    else:
        print(json.dumps(regions(data)))
