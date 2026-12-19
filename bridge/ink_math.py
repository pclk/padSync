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

    def block(image, box, n, qpage, index, certain):
        piece = image.crop(box)
        ink = dark(piece).getbbox()
        if not ink:
            return
        x, y, r, b = ink
        piece = piece.crop((max(0,x-16),max(0,y-16),min(piece.width,r+16),min(piece.height,b+16)))
        red, green, blue = piece.split()
        marks = ImageChops.subtract(red, ImageChops.lighter(green,blue)).histogram()
        return dict(page=n, questionPage=qpage, index=index, registered=certain,
                    red=sum(marks[100:]) > 35,
                    digest=hashlib.sha256(piece.tobytes()).hexdigest(), image=encode(piece,1600,92))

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
                        out.append(block(piece,(0,upper,w,lower),n,n,i,len(rows)==request["counts"][str(n)]))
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
        out.remove(row)
    ans.close()
    if questions:
        questions.close()
    if request.get("locateOnly"):
        for row in out:
            if row:
                del row["image"]
    return [row for row in out if row]


def crop(request):
    from PIL import Image
    im = Image.open(io.BytesIO(base64.b64decode(request["image"]))).convert("RGB")
    if "rect" in request:
        x,y,r,b = request["rect"]
        if not (0 <= x < r <= 1 and 0 <= y < b <= 1):
            raise ValueError("Invalid crop")
        im = im.crop((int(x*im.width),int(y*im.height),round(r*im.width),round(b*im.height)))
    return encode(im, request.get("side",1600), 88)


if __name__ == "__main__":
    data = json.loads(Path(sys.argv[1]).read_text())
    if "validate" in data:
        from ink_validate import validate
        print(json.dumps([validate(item) for item in data["validate"]]))
    elif "crops" in data:
        print(json.dumps([crop(item) for item in data["crops"]]))
    else:
        print(json.dumps(regions(data)))
