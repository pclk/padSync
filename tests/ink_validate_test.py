"""Run via uv run --no-project --python 3.12 --with sympy==1.14.0 python -B tests/ink_validate_test.py"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bridge"))
from ink_validate import validate


class CalculusCheck(unittest.TestCase):
    def test_supported_questions(self):
        cases = [
            (r"Evaluate \(\lim_{x\to\infty}\frac{x^2+2x+3}{3x^2-2x+4}\)", r"\frac{1}{3}"),
            (r"\(\frac{d}{dx}(\frac{x^4+1}{x})\)", r"\frac{3x^4-1}{x^2}"),
            (r"\(\frac{d}{dx}\ln(2\cos x)\)", r"-\tan x"),
            (r"If \(y=\frac{x}{x+5}\), find \(\frac{d^2y}{dx^2}\)", r"-10(x+5)^{-3}"),
            (r"If \(y=x^x\), find \(\frac{dy}{dx}\)", r"x^x(1+\ln x)"),
            (r"If \(xy-\ln y=1\), find \(\frac{dy}{dx}\)", r"\frac{y^2}{1-xy}"),
            (r"If \(xy-\ln y=1\), find \(\frac{d^2y}{dx^2}\)", r"\frac{y^3(3-2xy)}{(1-xy)^3}"),
        ]
        for question, answer in cases:
            with self.subTest(question=question):
                self.assertEqual(validate(dict(question=question, answer=answer)), "verified")

    def test_correction_and_unknown(self):
        q = r"If \(y=\frac{x}{x+5}\), find \(\frac{d^2y}{dx^2}\)"
        self.assertEqual(validate(dict(question=q, answer=r"10(x+5)^{-3}")), "mismatch")
        for value in ["", "x^999999999", r"\frac{1}", "x + unknown", "1/0", "x." * 60]:
            self.assertEqual(validate(dict(question=q, answer=value)), "unknown")
        self.assertEqual(validate(dict(question="Find the area", answer="1")), "unknown")


if __name__ == "__main__":
    unittest.main()
