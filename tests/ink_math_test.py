"""Local image checks. Run with the same Pillow and PDFium packages as ink_math."""
import base64
import io
import sys
import tempfile
import unittest
from pathlib import Path
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bridge"))
from ink_math import bands, crop, encode, regions


class InkImages(unittest.TestCase):
    def test_step_bounds_and_red_detail(self):
        image = Image.new("RGB", (800, 400), "white")
        pen = ImageDraw.Draw(image)
        pen.rectangle((10, 45, 100, 80), fill="black")
        pen.rectangle((5, 84, 130, 86), fill="blue")
        pen.rectangle((40, 90, 80, 115), fill="black")
        pen.rectangle((370, 50, 640, 90), fill="black")
        pen.rectangle((10, 240, 360, 280), fill="blue")
        pen.ellipse((130, 235, 160, 285), outline="red", width=4)
        boxes = bands(image, None)
        self.assertEqual(len(boxes), 3)
        self.assertLess(boxes[0][1], .12)
        self.assertGreater(boxes[0][3], .28)
        request = dict(image=encode(image,800,94), correction=True)
        self.assertIsNone(crop(dict(request, rect=boxes[0])))
        x, y, r, b = crop(dict(request, rect=boxes[-1]))
        self.assertTrue(x < 130/800 < 160/800 < r < .25 and y < 235/400 < 285/400 < b)

    def test_a_drawing_is_cut_without_its_neighbours(self):
        def cut(*boxes, rect=(.3, .3, .7, .7)):
            page = Image.new("RGB", (1000, 1000), "white")
            pen = ImageDraw.Draw(page)
            for box in boxes:
                pen.rectangle(box, fill="black")
            image = crop(dict(image=encode(page, 1000, 95), rect=rect, side=1000, drawing=True))
            return Image.open(io.BytesIO(base64.b64decode(image))).size

        drawing = (350, 350, 650, 650)
        self.assertEqual(cut(drawing), (400, 400))
        # The end of the drawing on its left, and the caption of the one above.
        width, height = cut(drawing, (100, 400, 320, 600), (350, 100, 650, 315))
        self.assertTrue(370 <= width <= 382 and 380 <= height <= 388)
        # A label that reaches further in, or joins the drawing, is its own.
        self.assertEqual(cut(drawing, (280, 400, 345, 420)), (400, 400))
        self.assertEqual(cut((290, 350, 650, 650)), (400, 400))

    def test_print_registration_and_untouched_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            paper = Image.new("RGB", (700, 430), "white")
            pen = ImageDraw.Draw(paper)
            pen.rectangle((20, 70, 240, 100), fill="black")
            pen.rectangle((20, 300, 240, 330), fill="black")
            q = str(Path(directory) / "questions.pdf")
            a = str(Path(directory) / "answers.pdf")
            paper.save(q, quality=100)
            pen.line((320, 75, 490, 100), "blue", 5)
            pen.line((350, 320, 580, 330), "blue", 5)
            paper.save(a, quality=100)
            request = dict(file=a, questions=q, pages=[1], counts={"1": 2})
            found = regions(request)
            self.assertEqual(len(found), 2)
            self.assertTrue(all(row["registered"] and row["bands"][0][0] > .4 for row in found))
            quick = regions(dict(request, locateOnly=True))
            self.assertEqual([r["digest"] for r in found], [r["digest"] for r in quick])
            self.assertFalse(any("layer" in r or "image" in r for r in quick))
            unpaired = regions(dict(request, questions=None))
            self.assertTrue(all(not r["registered"] and "layer" not in r for r in unpaired))


if __name__ == "__main__":
    unittest.main()
