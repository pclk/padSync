# Bayes' rule

The posterior is \(P(A \mid B) = \frac{P(B \mid A) P(A)}{P(B)}\), where *every* term is a probability [Lecture 3, slide 8].

\[P(B) = \sum_i P(B \mid A_i) P(A_i)\]

1. Write down the prior \(P(A)\) [Problem sheet 2, Q1].
2. Multiply by the likelihood `p * q` — the code keeps its `*` literal.

- Watch for: \(a*b*c\) is not emphasis [Lecture 3 at 21:40].
