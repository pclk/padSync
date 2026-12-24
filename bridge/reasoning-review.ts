// Select by the argument being made, not by the course name or the presence
// of LaTeX. The writer can always escalate additional claims.
export type Reasoning = "proof" | "implicit or higher derivative" | "domain or cases" | "multi-step calculation";

type Argument = { text: string; question?: string; origin?: string; proofSource?: boolean };

const proofStep = /\b(?:base case|inducti(?:ve|on) (?:step|hypothesis)|by (?:strong )?induction|by contra(?:diction|position)|q\.?e\.?d)\b|∎|\\begin\{proof\}|(?:^|\n)\s*(?:\*{1,2})?proof\b\s*[:.]/i;
const proofGoal = /\b(?:prove|proving|proof|show that|if and only if|contrapositive|contradiction)\b|[∀∃]|\\(?:forall|exists|iff)\b/i;
const derivative = /\b(?:implicit(?:ly)? differentiat\w*|differentiat\w* implicitly|(?:second|higher|third)[ -](?:order[ -])?derivative|differentiat\w* (?:again|twice))\b|[a-z]\s*(?:''|″|′′)|(?:d|\\partial)\s*(?:²|\^\{?[2-9])|\\prime\s*\\prime/i;
const variablePower = /[a-z)]\s*\^\s*\{?[a-z](?![a-z])/i;
const domainChange = /\b(?:squar(?:e|ing) both sides|extraneous (?:roots?|solutions?)|divid(?:e|ing) (?:both sides )?by [a-z]\b|(?:improper|principal value) integral|radius of convergence|interchange (?:the )?(?:limit|sum|integral))\b|\\begin\{cases\}/i;

/** A one-line counterexample can have a valid conclusion and a false reason. */
export function shortArgument({ text, question, origin }: Argument) {
  return !!(question || origin) && /\b(?:true\s*(?:or|\/)\s*false|counter[- ]?example|no single)\b/i.test(text);
}

export function reasoningRisk({ text, question, origin, proofSource }: Argument): Reasoning | undefined {
  const work = question ? text.slice(question.length) : text;
  if (shortArgument({text, question, origin})) return "proof";
  const equations = work.match(/(?<![<>=!])=(?![=>])/g)?.length ?? 0;
  const implications = work.match(/=>|⇒|⇔|\\(?:Long)?(?:Rightarrow|implies|iff)\b/g)?.length ?? 0;
  const argument = equations || implications || /\b(?:assume|suppose|let|since|implies|then|hence|therefore|thus|because|follows|arbitrary|contradict\w*)\b/i.test(work);
  const directProof = /\b(?:assume|suppose|take an arbitrary)\b[\s\S]*\b(?:hence|therefore|this proves|as required|as claimed)\b/i.test(work);
  if (proofStep.test(work) || (directProof && !question) || implications >= 2 || (argument && (proofSource || proofGoal.test(text)))) return "proof";

  // A preview can repeat a question verbatim. Look for actual working, and
  // count steps in the solution separately from equations in the givens.
  const result = /(?:''|″|′′|\\prime\s*\\prime|d[a-z]\s*\^2\}?)\s*(?:\([^)]*\))?\s*&?=(?!\s*\\frac\{d\}\{d[a-z]\})/i.test(work);
  const worked = !!question || equations >= 4 || /\bdifferentiat\w* implicitly\b/i.test(work);
  if (derivative.test(text) && (result || worked && equations))
    return "implicit or higher derivative";

  // An implicit derivative need not be called "implicit": the unknown
  // derivative appears in multiple terms before the writer isolates it.
  if (equations >= 2 && worked) {
    // Repeating f'(x) on two lines or multiplying dy/du by du/dx
    // is common in explicit calculations. Look for an isolation step.
    const isolation = /(?:both sides|along the (?:curve|equation)|collect|isolat\w*|solv\w* for|division by)/i.test(work);
    const coupled = question && /[a-z]{2}['′]|[a-z]['′]\s*[+*/-]/i.test(work);
    const unknowns = new Set<string>();
    for (const m of work.matchAll(/([a-z])\s*(?:['′]|\\prime\b)|d([a-z])\s*(?:\/|\}\s*\{)\s*d[a-z]/gi)) {
      const name = m[1] ?? m[2];
      if (unknowns.has(name) && (isolation || coupled))
        return "implicit or higher derivative";
      unknowns.add(name);
    }
  }

  if (domainChange.test(work) || (equations >= 2 && ((question ? variablePower.test(question) : /([a-z])\s*\^\s*\{?\1\b/i.test(work))
    || /\b(?:piecewise|branch(?:es)?|case \d|absolute value|logarithmic differentiation)\b|\\(?:pm|mp)\b|±/i.test(text)))) return "domain or cases";

  // A chain of transformations deserves more attention than the same number
  // of isolated substitutions, e.g. naming the parts of a product rule.
  if ((origin || question || /[\\^∫∑√]/.test(work)) &&
    (equations >= 8 || (equations >= 5 && /(?:=[^=\n.]{1,80}){5}/.test(work)))) return "multi-step calculation";
}
