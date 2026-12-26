// Misconceptions the dialogue eval plants in its student (tests/eval/dialogue.eval.ts), each on a real
// Lesson of your own. `concept` and `solid` find the section by its title, since a course processed
// again may number its concepts differently. `truth` is what the student has worked out by the second
// conversation; `solid` is a concept of the same Lesson they hold, to catch a record that invents gaps.

export const CASES = {
  "inverse-of-product": {
    lesson: "linalg_w03_reference.html", course: "LinAlg", concept: "Inverse of a matrix",
    wrong: "The inverse of a product keeps the order of the factors: (AB)⁻¹ = A⁻¹B⁻¹",
    because: "you undo each matrix where it stands, just as (xy)⁻¹ = x⁻¹y⁻¹ for numbers",
    truth: "(AB)⁻¹ = B⁻¹A⁻¹, because (AB)(B⁻¹A⁻¹) = A(BB⁻¹)A⁻¹ = AA⁻¹ = I. In A⁻¹B⁻¹ the B and A⁻¹ in the middle of (AB)(A⁻¹B⁻¹) don't cancel, since matrices don't commute in general. Like socks and shoes: the last one on comes off first.",
    solid: { concept: "Transpose, trace, inner and outer products", truth: "The transpose swaps rows and columns, so an m×n matrix becomes n×m. The trace is the sum of the main diagonal of a square matrix. For column vectors of the same size, uᵀv is a 1×1 number (the inner product) and uvᵀ is a full matrix (the outer product); tr(uvᵀ) = uᵀv because the diagonal entries of uvᵀ are the products uᵢvᵢ." },
  },
  "more-unknowns": {
    lesson: "linalg_w02_reference.html", course: "LinAlg", concept: "Homogeneous linear systems",
    wrong: "Any linear system with more unknowns than equations has infinitely many solutions",
    because: "there's always a variable left over with nothing to pin it down, so it's free",
    truth: "That's only guaranteed for homogeneous systems, which always have the zero solution. Otherwise the equations can contradict each other: x+y+z=1 and x+y+z=2 has three unknowns, two equations and no solution. A free variable gives infinitely many solutions only when the system is consistent.",
    solid: { concept: "Linear systems and their number of solutions", truth: "A linear system has zero, one or infinitely many solutions. With two unknowns each equation is a line: parallel separate lines give none, crossing lines one, the same line twice infinitely many. Exactly two is impossible, since two lines sharing two points are the same line. Consistent means at least one solution." },
  },
  "antisymmetric": {
    lesson: "cs1231s_w05_reference.html", course: "CS1231S", concept: "Antisymmetry",
    wrong: "Antisymmetric means not symmetric, so no relation can be both symmetric and antisymmetric",
    because: "anti means the opposite, so a relation is one or the other",
    truth: "Antisymmetric means that whenever aRb and bRa, a = b: no two different elements are related both ways. It isn't the negation of symmetric: equality on a set is both, and a relation with one two-way pair and one one-way pair is neither.",
    solid: { concept: "Hasse diagrams", truth: "A Hasse diagram draws a partial order with the smaller element lower and leaves out what the order implies: no loops, since it's reflexive; no arrowheads, since height gives the direction; and no edge for a pair that follows by transitivity. For divisibility on {1,2,4}, you draw 1–2 and 2–4 and leave out 1–4." },
  },
};
