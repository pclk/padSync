// The illustrator supplies coordinates and plain text. Only this module writes markup,
// including when reading a cached drawing. Keep the same scale on paper and in review.
import { z } from "zod";
import { esc } from "./page-tree.ts";

const colors = { ink: "#273348", blue: "#444ec0", green: "#007765", orange: "#af4d0c", grey: "#8290a2" };
const color = z.enum(["ink", "blue", "green", "orange", "grey"]);
const x = z.int().min(2).max(398), y = z.int().min(2).max(198);
const words = (max: number) => z.string().trim().min(1).max(max).refine(s =>
  !/[\\<>\p{Cc}\p{Cf}]/u.test(s));
const shape = z.union([
  z.tuple([z.enum(["arrow", "line", "dash", "box"]), color, x, y, x, y]),
  z.tuple([z.literal("curve"), color, x, y, x, y, x, y]),
  z.tuple([z.literal("circle"), color, x, y, z.int().min(2).max(98)]),
  z.tuple([z.literal("dot"), color, x, y]),
  z.tuple([z.literal("text"), color, x, y, words(36)]),
]);
export const sketch = z.strictObject({
  caption: words(240),
  shapes: z.array(shape).min(2).max(64),
});

type Shape = z.infer<typeof shape>;
export type Sketch = z.infer<typeof sketch>;
export interface Illustration { svg: string; caption: string }

function figure(caption: string, height: number, body: string): Illustration {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${esc(caption)}" width="400" height="${height}" viewBox="0 0 400 ${height}" style="display:block;max-width:100%;height:auto;margin:auto" font-family="Arial, sans-serif" font-size="16" text-anchor="middle" fill="none" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect width="400" height="${height}" fill="white"/>${body}</svg>`;
  return { svg, caption };
}

const round = (n: number) => Math.round(n * 10) / 10;

// System fonts can have the subscript digits but lack letters such as ₘ and ₙ.
// Lower a whole index together so Aₘ₁ stays legible in both the PNG review and the Lesson.
function label(text: string): string {
  return esc(text).replace(/[₀-₎ₐ-ₜᵢ-ᵪⱼ]+/gu, index =>
    `<tspan font-size="12" baseline-shift="-4">${esc(index.normalize("NFKC"))}</tspan>`);
}

// Draw arrowheads directly. A marker URL could be stripped on import or collide
// with another SVG on the same page.
function draw(op: Shape): string {
  const [kind, tint, a, b, c, d, e, f] = op;
  const paint = colors[tint];
  switch (kind) {
    case "text": return `<text x="${a}" y="${b + 5}" fill="${paint}">${label(c)}</text>`;
    case "dot": return `<circle cx="${a}" cy="${b}" r="3.5" fill="${paint}"/>`;
    case "circle": return `<circle cx="${a}" cy="${b}" r="${c}" stroke="${paint}"/>`;
    case "box": return `<rect x="${a}" y="${b}" width="${c-a}" height="${d-b}" rx="5" stroke="${paint}" fill="${paint}" fill-opacity="0.06"/>`;
    case "curve": return `<path d="M${a} ${b}Q${c} ${d} ${e} ${f}" stroke="${paint}"/>`;
    case "line":
    case "dash": return `<path d="M${a} ${b}L${c} ${d}" stroke="${paint}"${kind==="dash" ? ' stroke-dasharray="5 5"' : ""}/>`;
    case "arrow": {
      const length = Math.hypot(c-a, d-b);
      const angle = round(Math.atan2(d-b, c-a) * 180 / Math.PI);
      return `<g transform="translate(${a} ${b}) rotate(${angle})"><path d="M0 0H${round(length-8)}" stroke="${paint}" stroke-width="3"/><path d="M${round(length)} 0l-12 5 2-5-2-5Z" fill="${paint}"/></g>`;
    }
  }
}

export function compileSketch(data: Sketch): Illustration | undefined {
  let labelled = false, geometry = false;
  for (const [type,, a, b, c, d] of data.shapes) {
    if (type === "text") {
      if (b < 10 || b > 190 || Math.min(a, 400-a) < c.length * 4) return;
      labelled = true;
    } else {
      if (type === "arrow" && Math.hypot(c-a, d-b) < 14) return;
      if (type === "box" && (c <= a || d <= b)) return;
      if (type === "circle" && Math.min(a, 400-a, b, 200-b) < c+2) return;
      geometry = true;
    }
  }
  if (labelled && geometry) return figure(data.caption, 200, data.shapes.map(draw).join(""));
}

// For an exact dot-product identity we can construct and label the entire proof
// locally, even on the first render of an old lesson. Never infer it from a
// theorem number, course name or an isolated mention of angles.
export function anglePair(text: string) {
  const formula = text.replace(/\\(?:mathbf|boldsymbol|vec|left(?![a-z])|right(?![a-z])|[,;!])/g, "")
    .replace(/\\(?:[lr]?Vert|\|)/g, "‖").replace(/[\s{}]/g, "");
  const pair = /\\cos\\theta=\\[dt]?frac([a-zA-Z])\\cdot([a-zA-Z])‖\1‖‖\2‖/.exec(formula);
  if (pair && pair[1] !== pair[2]) return { u: pair[1], v: pair[2] };
}

export function cosineDiagram({ u, v }: { u: string; v: string }): Illustration {
  const left = `‖${v} − ${u}‖²`;
  const common = `= ‖${u}‖² + ‖${v}‖² − 2`;
  const shapes: Shape[] = [
    ["arrow","blue",65,134,165,24], ["arrow","green",65,134,320,134],
    ["arrow","orange",165,24,320,134], ["dot","ink",65,134],
    ["text","blue",97,68,u], ["text","green",193,149,v],
    ["text","orange",274,67,`${v} − ${u}`], ["text","ink",117,112,"θ"],
    ["text","orange",92,178,left], ["text","orange",92,203,left],
    ["text","ink",188,178,common], ["text","ink",188,203,common],
    ["text","blue",302,178,`‖${u}‖ ‖${v}‖ cos θ`], ["text","blue",271,203,`${u} · ${v}`],
  ];
  return figure(`The arrow from the tip of ${u} to the tip of ${v} is ${v} − ${u}. The cosine rule and the dot product give the same squared length, so the two blue terms are equal.`, 224,
    '<path d="M65 134L165 24L320 134Z" fill="#f6f7fd"/><path d="M89.2 107.4A36 36 0 0 1 101 134" stroke="#6471c2" stroke-width="1.6"/>' +
    shapes.map(draw).join(""));
}

export function signDiagram({ u, v }: { u: string; v: string }): Illustration {
  const cases = [45, 90, 135].map((degrees, i) => {
    const ox = [26, 165, 320][i];
    const [tx, ty] = [[76, 55], [165, 34], [270, 55]][i];
    const label = [">", "=", "<"][i];
    const shapes: Shape[] = [
      ["arrow","blue",ox,105,tx,ty], ["arrow","green",ox,105,ox+64,105],
      ["dot","ink",ox,105], ["text","blue",tx,ty-16,u], ["text","green",ox+46,119,v],
      ["text","ink",65+134*i,148,`${u} · ${v} ${label} 0`], ["text","ink",65+134*i,174,degrees+"°"],
    ];
    const arc = i === 1 ? "M0 -17H17V0" : `M${i===0?16:-16} -16A22.63 22.63 0 0 1 22.63 0`;
    return `<path transform="translate(${ox} 105)" d="${arc}" stroke="#6471c2" stroke-width="1.5"/>` + shapes.map(draw).join("");
  });
  return figure(`For nonzero vectors, ${u} · ${v} changes from positive to zero to negative as the angle passes through 90°.`, 194, cases.join(""));
}
