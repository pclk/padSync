import { Renderer, Tokenizer, type MarkedExtension, type TokenizerAndRendererExtension } from "marked";
import { tex } from "./tex";

// Keep these conveniences local to chat. Notebook blocks also use Marked, but their
// layout is part of the printed page people write on.
const environment = /^\\begin\{([bBpvV]?matrix|array|cases|aligned|alignedat|gathered|split|smallmatrix|(?:align|alignat|gather|equation)\*?)\}/;

function expression(src: string) {
  const env = src.match(environment);
  if (env) {
    const end = "\\end{" + env[1] + "}";
    const at = src.indexOf(end, env[0].length);
    if (at < 0) return;
    const raw = src.slice(0, at + end.length);
    return { raw, text: raw, display: true };
  }
  // A row gap such as \\[4pt] belongs to the matrix. Consume escape pairs
  // together so neither this nor an escaped dollar can end the expression.
  const m = src.match(/^\$\$((?:\\[\s\S]|(?!\$\$)[^\\])+?)\$\$/)
    ?? src.match(/^\\\[((?:\\(?!\])[\s\S]|[^\\])+?)\\\]/)
    ?? src.match(/^\\\(((?:\\(?!\))[\s\S]|[^\\])+?)\\\)/)
    // Multiline environments are common even inside single dollars. Don't
    // extend ordinary dollar pairs across lines of prose (prices, source code).
    ?? src.match(/^\$((?=\s*\\begin\{)(?:\\[\s\S]|[^$`\\])+)\$/)
    ?? src.match(/^\$(?!\$)((?:\\[^\n]|[^$`\\\n])+)\$/);
  if (!m || !m[1].trim()) return;
  if (/^\$\d/.test(m[0]) && /\s\$$/.test(m[0])) return;
  const display = m[0].startsWith("$$") || m[0].startsWith("\\[") || (m[0].startsWith("$") && m[1].includes("\n"));
  return { raw: m[0], text: m[1].trim(), display };
}

function formula(source: string, display: boolean) {
  const html = tex(source, display, "chat");
  if (!display) return html;
  return `<span class="math-block"><span class="chat-formula">${html}</span></span>`;
}

export const chatMath: TokenizerAndRendererExtension[] = [
  {
    name: "chatDisplay", level: "block",
    start: src => src.match(/^ {0,3}(?:\$\$|\\\[|\\begin\{)/m)?.index,
    tokenizer(src) {
      const indent = src.match(/^ {1,3}/)?.[0] ?? "";
      const body = src.slice(indent.length);
      const m = expression(body);
      if (m?.display) return { type: "chatDisplay", ...m, raw: indent + m.raw };
      // Keep a partial final display out of Markdown's list/table parsing.
      // A stopped answer still exposes the literal, escaped source.
      if (!m && (body.startsWith("$$") || body.startsWith("\\[") || environment.test(body)) && !/\n[ \t]*\n/.test(body)) {
        return { type: "chatDisplay", raw: src, unfinished: true };
      }
    },
    renderer(token) {
      if (!token.unfinished) return formula(token.text, true);
      const literal = this.parser.renderer.code({ type: "code", text: token.raw, raw: token.raw });
      return `<div class="chat-unfinished">${literal}</div>`;
    },
  },
  {
    name: "chatInline", level: "inline",
    start: src => src.match(/\$|\\(?:[([]|begin\{)/)?.index,
    tokenizer(src) {
      const m = expression(src);
      if (m) return { type: "chatInline", ...m };
    },
    renderer: token => formula(token.text, token.display),
  },
];

// GFM splits cells before inline tokenization. Escape only the bars *inside*
// math, including the column specifier in an augmented matrix, before that split.
function tableBars(row: string) {
  return row.replace(/`+[^`\n]*`+|\$(?:\\.|[^$`\\\n])+\$|\\\((?:\\(?!\)).|[^\\\n])+\\\)/g, part =>
    part.startsWith("`") ? part : part.replace(/\\\||\|/g, bar => bar === "|" ? "\\|" : "\\Vert "));
}

export const chatDialect: MarkedExtension = {
  tokenizer: {
    table(src) {
      const table = this.rules.block.table.exec(src)?.[0];
      if (!table || !table.includes("|")) return false;
      const escaped = tableBars(table);
      if (escaped === table) return false;
      const token = Tokenizer.prototype.table.call(this, escaped);
      if (!token) return false;
      token.raw = table.slice(0, token.raw.length - (escaped.length - table.length));
      return token;
    },
  },
  renderer: {
    table(token) {
      return `<div class="chat-table">${Renderer.prototype.table.call(this, token)}</div>`;
    },
    code({ lang, text }) {
      if (!/^(?:math|latex|tex)$/i.test(lang?.trim() ?? "")) return false;
      const src = text.trim();
      const wrapped = expression(src);
      return formula(wrapped?.raw === src ? wrapped.text : src, true);
    },
  },
};
