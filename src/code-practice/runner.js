// This file runs only in a disposable Web Worker. It cannot reach the reader's
// document, credentials or persistence channel. A fresh Python scope per test.
const rover = `
_position = [0,0]
_path = [[0,0]]
def _move(dx,dy,n):
    if type(n) is not int or n<1 or n>6: raise ValueError('Choose a whole distance from 1 to 6.')
    for _ in range(n):
        _position[0] += dx
        _position[1] += dy
        if not (0 <= _position[0] < 7 and 0 <= _position[1] < 5): raise ValueError('The rover left the board.')
        if len(_path)>100: raise ValueError('Try a shorter route.')
        _path.append(list(_position))
def right(n): _move(1,0,n)
def left(n): _move(-1,0,n)
def up(n): _move(0,-1,n)
def down(n): _move(0,1,n)
`;
const same = (a, b) =>
  typeof a === "number" && typeof b === "number"
    ? Math.abs(a - b) <= 1e-7 * Math.max(1, Math.abs(b))
    : Array.isArray(a) && Array.isArray(b)
      ? a.length === b.length && a.every((v, i) => same(v, b[i]))
      : a === b;
self.onmessage = async ({ data }) => {
  try {
    let output = "";
    self.mpModule = data.mod && (await WebAssembly.compile(data.mod));
    const mp =
      data.language === "python"
        ? await loadMicroPython({
            heapsize: 1024 * 1024,
            stdout: (line) => {
              if (output.length < 5000) output += String(line).slice(0, 5000) + "\n";
            },
          })
        : null;
    const results = [];
    for (const input of data.inputs) {
      output = "";
      if (!mp) {
        const value = data.language === "matlab" ? vector(input, data.code) : terminal(input, data.code);
        results.push({ value });
        continue;
      }
      // Pass Python source and JSON as strings, never interpolate inputs as Python expressions.
      mp.globals.set("_input", JSON.stringify(input));
      mp.globals.set("_code", (data.output === "rover" ? rover : "") + data.code);
      mp.runPython("import json\n_scope={'x':json.loads(_input)}\nexec(_code,_scope)");
      if (data.output === "print") {
        results.push({ value: output.replace(/\n$/, "") });
      } else {
        mp.runPython(
          data.output === "rover"
            ? "_encoded=json.dumps({'value':_scope['_position'],'path':_scope['_path']})"
            : "if 'y' not in _scope: raise ValueError('Assign the result to y.')\n_encoded=json.dumps({'value':_scope['y']})",
        );
        const encoded = mp.globals.get("_encoded");
        if (typeof encoded !== "string" || encoded.length > 10000) throw Error("Output too large for this exercise.");
        results.push({ ...JSON.parse(encoded), log: output });
      }
    }
    const matches = data.expected?.map((value, i) => same(results[i].value, value));
    self.postMessage(matches ? { results, matches } : { results });
  } catch (e) {
    self.postMessage({ error: String(e.message || e).slice(-900) });
  }
};

// Deliberately small offline interpreters. No OS processes, files or shell expansion.
const uniq = (a) => [...new Set(a)];
const sum = (a) => a.reduce((x, y) => x + y, 0);
const indices = (a, test) => a.flatMap((v, i) => (test(v, i) ? [i] : []));

// Scalars, flat row vectors and arrays of rows (including n-by-1 columns).
// Do not turn matrix operators into dotted ones. Unsupported shapes fail closed.
function vector(input, source) {
  const env = new Map([["x", input]]);
  const is = Array.isArray;
  const rows = (v) => is(v) ? (is(v[0]) ? v : [v]) : [[v]];
  const pack = (a) => a.length === 1 ? a[0] : a;
  const scalar = (a) => a.length === 1 && a[0].length === 1;
  const range = (n) => {
    if (!Number.isInteger(n) || n < 0 || n > 100) throw Error("Use dimensions up to 100.");
    return Array.from({ length: n }, (_, i) => i);
  };
  const transpose = (a) => range(a[0].length).map((i) => a.map((r) => r[i]));
  const unit = (n) => range(n).map((i) => range(n).map((j) => Number(i === j)));
  const square = (a) => {
    if (a.length !== a[0].length) throw Error("A square matrix is required.");
  };
  function multiply(a, b) {
    if (a[0].length !== b.length) throw Error("Inner dimensions must match for *. For corresponding entries use .*");
    const cols = transpose(b);
    return a.map((r) => cols.map((col) => sum(r.map((x, k) => x * col[k]))));
  }
  // Gauss-Jordan elimination with partial pivoting. For a solve, pivot only
  // in the coefficient block and never read a solution from a singular system.
  function reduce(a, b) {
    if (b) {
      square(a);
      if (b.length !== a.length) throw Error("The right-hand side needs one row per equation.");
    }
    const m = a.map((row, i) => row.concat(b ? b[i] : []));
    const tol = Number.EPSILON * Math.max(a.length, a[0].length) * Math.max(...a.map(r => sum(r.map(Math.abs))));
    let pivot = 0;
    for (let j = 0; j < a[0].length && pivot < m.length; j++) {
      let best = pivot;
      for (let i = pivot + 1; i < m.length; i++)
        if (Math.abs(m[i][j]) > Math.abs(m[best][j])) best = i;
      if (Math.abs(m[best][j]) <= tol) {
        if (b) throw Error("Singular matrix. Inspect rref([A b]) to classify the solutions.");
        for (let i = pivot; i < m.length; i++) m[i][j] = 0;
        continue;
      }
      [m[pivot], m[best]] = [m[best], m[pivot]];
      const d = m[pivot][j];
      const row = m[pivot] = m[pivot].map(v => v / d);
      for (let i = 0; i < m.length; i++) if (i !== pivot) {
        const factor = m[i][j];
        m[i] = m[i].map((v, k) => v - factor * row[k]);
      }
      pivot++;
    }
    return b ? m.map(r => r.slice(a.length)) : m;
  }
  const ops = {
    "+": (a, b) => a + b, "-": (a, b) => a - b,
    "*": (a, b) => a * b, "/": (a, b) => a / b, "^": (a, b) => a ** b,
    ">": (a, b) => a > b, "<": (a, b) => a < b,
    ">=": (a, b) => a >= b, "<=": (a, b) => a <= b,
    "==": (a, b) => a === b, "~=": (a, b) => a !== b,
    "&": (a, b) => Boolean(a && b), "|": (a, b) => Boolean(a || b),
  };
  function apply(left, right, op) {
    const a = rows(left), b = rows(right);
    if (op === "\\") return pack(reduce(a, b));
    if (op === "/" && !scalar(b)) throw Error("For entrywise division use ./");
    if (op === "*" && !scalar(a) && !scalar(b)) {
      const product = multiply(a, b);
      return scalar(product) ? product[0][0] : pack(product);
    }
    if (op === "^" && (!scalar(a) || !scalar(b))) {
      const power = b[0][0];
      if (a.length !== a[0].length || !scalar(b) || !Number.isInteger(power) || Math.abs(power) > 16)
        throw Error("Use ^ for a square matrix and a small integer power. For each entry use .^");
      const base = power < 0 ? reduce(a, unit(a.length)) : a;
      let y = unit(a.length);
      for (let i = 0; i < Math.abs(power); i++) y = multiply(y, base);
      return pack(y);
    }
    const fn = ops[op.replace(".", "")];
    if (!is(left) && !is(right)) return fn(left, right);
    if (!scalar(a) && !scalar(b) && (a.length !== b.length || a[0].length !== b[0].length))
      throw Error("Use equal dimensions or a scalar.");
    return pack((scalar(a) ? b : a).map((r, i) => r.map((_, j) =>
      fn(scalar(a) ? a[0][0] : a[i][j], scalar(b) ? b[0][0] : b[i][j]))));
  }
  function call(name, args) {
    const a = rows(args[0]), flat = a.flat();
    if (name === "plus" && args.length === 2) return apply(args[0], args[1], "+");
    if (name === "isequal" && args.length === 2) {
      const b = rows(args[1]);
      return a.length === b.length && a[0].length === b[0].length &&
        a.every((row, i) => row.every((x, j) => +x === +b[i][j]));
    }
    if (name === "reshape" && args.length === 3) {
      const m = args[1], n = args[2], entries = transpose(a).flat();
      if (m < 1 || n < 1 || m * n !== entries.length) throw Error("Check the reshape dimensions.");
      return pack(range(m).map(i => range(n).map(j => entries[j * m + i])));
    }
    if (name === "dot" || name === "cross") {
      const b = rows(args[1]), v = b.flat();
      if (args.length !== 2 || v.length !== flat.length || [a,b].some(x => x.length > 1 && x[0].length > 1))
        throw Error("Use two vectors of equal length.");
      if (name === "dot") return sum(flat.map((x,i) => x * v[i]));
      if (v.length !== 3) throw Error("Use two three-component vectors.");
      const c = [0,1,2].map(i => flat[(i+1)%3] * v[(i+2)%3] - flat[(i+2)%3] * v[(i+1)%3]);
      return a.length === 1 ? c : c.map(x => [x]);
    }
    if (args.length !== 1) throw Error("Expected one argument.");
    if (name === "size") return [a.length, a[0].length];
    if (name === "eye" && a.length === 1 && flat.length <= 2 && flat.every(x => x > 0))
      return pack(range(flat[0]).map(i => range(flat[1] ?? flat[0]).map(j => Number(i === j))));
    if (name === "diff" && (a.length === 1 || a[0].length === 1)) {
      const v = flat.slice(1).map((x, i) => x - flat[i]);
      return a.length === 1 ? v : v.map(x => [x]);
    }
    if (name === "inv") return pack(reduce(a, unit(a.length)));
    if (name === "rref") return pack(reduce(a));
    if (name === "length") return flat.length ? Math.max(a.length, a[0].length) : 0;
    if (name === "abs") return is(args[0]) ? pack(a.map(r => r.map(Math.abs))) : Math.abs(args[0]);
    if (name === "find") {
      const found = indices(transpose(a).flat(), Boolean).map(i => i + 1);
      return a.length === 1 ? found : found.map(x => [x]);
    }
    if (name === "diag" || name === "trace") {
      if (name === "trace") square(a);
      else if (a.length === 1 || a[0].length === 1)
        return pack(unit(flat.length).map((r,i) => r.map(x => x * flat[i])));
      const d = range(Math.min(a.length, a[0].length)).map(i => a[i][i]);
      return name === "trace" ? sum(d) : d.map(x => [x]);
    }
    const aggregate = { sum, mean: v => sum(v) / v.length, min: v => Math.min(...v), max: v => Math.max(...v),
      all: v => v.every(Boolean), any: v => v.some(Boolean) };
    if (Object.hasOwn(aggregate, name)) {
      const f = aggregate[name];
      return a.length === 1 || a[0].length === 1 ? f(flat) : transpose(a).map(f);
    }
    throw Error("Unknown function: " + name);
  }
  function select(arg, n) {
    if (arg === ":") return range(n);
    const values = rows(arg).flat();
    if (values.every(v => typeof v === "boolean")) {
      if (values.slice(n).some(Boolean)) throw Error("Logical index exceeds the array.");
      return indices(values, Boolean);
    }
    return values.map(i => {
      if (!Number.isInteger(i) || i < 1 || i > n) throw Error("Indices start at 1 and must be within the array.");
      return i - 1;
    });
  }
  function index(value, args) {
    const a = rows(value);
    if (args.length === 2) {
      const cols = select(args[1], a[0].length);
      const result = select(args[0], a.length).map(i => cols.map(j => a[i][j]));
      return scalar(result) ? result[0][0] : pack(result);
    }
    if (args.length !== 1) throw Error("Use one or two indices.");
    const flat = transpose(a).flat(), arg = args[0];
    const result = select(arg, flat.length).map(i => flat[i]);
    if (arg === ":" || (a.length > 1 && (a[0].length === 1 || typeof arg?.[0] === "boolean") && is(arg)))
      return result.map(x => [x]);
    return is(arg) ? result : result[0];
  }

  // Keep whitespace at literal boundaries to distinguish [1 -2] from [1-2].
  const tokens = [...source.replace(/%[^\n]*/g, "").matchAll(/\n|\d*\.?\d+(?:[eE][-+]?\d+)?|[A-Za-z_]\w*|[.][*/^']|[<>~=]=|\S/g)];
  let pos = 0, lastIndex;
  const peek = () => tokens[pos]?.[0];
  const take = () => tokens[pos++]?.[0];
  const gap = (i) => tokens[i] && tokens[i - 1] && tokens[i].index > tokens[i - 1].index + tokens[i - 1][0].length;
  function close(token) {
    if (take() !== token) throw Error("Expected " + token);
  }
  // In A(end) MATLAB counts every entry, while A(end,:) counts rows.
  // Ignore commas inside nested calls and literal arrays.
  function twoIndices() {
    let depth = 0;
    for (let i = pos; i < tokens.length; i++) {
      const t = tokens[i][0];
      if (!depth && (t === "," || t === ")")) return t === ",";
      if (t === "(" || t === "[") depth++;
      if (t === ")" || t === "]") depth--;
    }
    return false;
  }
  function literal() {
    const result = [];
    let part = [];
    while (true) {
      const block = rows(expr(0, true));
      if (!part.length) part = block.map(r => r.slice());
      else {
        if (block.length !== part.length) throw Error("Blocks need the same number of rows.");
        block.forEach((r, i) => part[i].push(...r));
      }
      if (part[0].length > 100 || result.length + part.length > 100) throw Error("Array too large.");
      if ([";", "\n", "]"].includes(peek())) {
        if (result.length && part[0].length !== result[0].length) throw Error("Rows must have equal lengths.");
        result.push(...part);
        part = [];
        if (take() === "]") return pack(result);
      } else if (peek() === ",") take();
      else if (!gap(pos)) throw Error("Separate entries with spaces or commas.");
    }
  }
  function atom() {
    const p = take();
    if (p === "end" && lastIndex !== undefined) return lastIndex;
    if (p === "[") return literal();
    if (p === "(") {
      const v = expr(0);
      close(")");
      return v;
    }
    if (p !== undefined && p.trim() && Number.isFinite(Number(p))) return Number(p);
    if (peek() === "(") {
      take();
      const args = [];
      const a = env.has(p) ? rows(env.get(p)) : undefined;
      const previous = lastIndex;
      const two = a && twoIndices();
      do {
        if (args.length) take();
        if (a) lastIndex = two ? (args.length ? a[0].length : a.length) : a.length * a[0].length;
        args.push(a && peek() === ":" ? take() : expr(0));
      } while (peek() === ",");
      lastIndex = previous;
      close(")");
      return env.has(p) ? index(env.get(p), args) : call(p, args);
    }
    if (!env.has(p)) throw Error(p ? "Unknown name or symbol: " + p : "Complete the expression.");
    return env.get(p);
  }
  const levels = [["|"], ["&"], [">", "<", ">=", "<=", "==", "~="], [":"], ["+", "-"], ["*", "/", "\\", ".*", "./"], ["^", ".^", "'", ".'"]];
  function expr(n, inArray = false) {
    if (n === levels.length) return atom();
    const unary = n === levels.length - 1 && ["-", "+"].includes(peek()) ? take() : "";
    let a = expr(n + 1, inArray);
    while (levels[n].includes(peek())) {
      if (inArray && n === 4 && gap(pos) && !gap(pos+1)) break;
      const op = take();
      if (op.endsWith("'")) a = pack(transpose(rows(a)));
      else if (op === ":") {
        const next = expr(n + 1, inArray);
        const stepped = peek() === ":";
        if (stepped) take();
        const step = stepped ? next : 1;
        const stop = stepped ? expr(n + 1, inArray) : next;
        if (![a, step, stop].every(Number.isSafeInteger) || !step) throw Error("Use integer limits and a nonzero integer step.");
        const start = a;
        a = range(Math.max(0, Math.floor((stop - start) / step) + 1)).map(i => start + i * step);
      }
      else {
        const sign = n === levels.length - 1 && ["-", "+"].includes(peek()) ? take() : "";
        const rhs = expr(n + 1, inArray);
        a = apply(a, sign === "-" ? apply(0, rhs, "-") : rhs, op);
      }
    }
    return unary === "-" ? apply(0, a, "-") : a;
  }
  while (pos < tokens.length) {
    const id = take();
    if (id === ";" || id === "\n") continue;
    if (!/^[A-Za-z]\w*$/.test(id) || take() !== "=") throw Error("Use an assignment such as y = x - mean(x);");
    const v = expr(0);
    if (peek() && peek() !== ";" && peek() !== "\n") throw Error("Unexpected symbol: " + peek() + ".");
    if (rows(v).flat().some(x => !Number.isFinite(+x))) throw Error("Undefined result. Check the divisor.");
    env.set(id, v);
  }
  if (!env.has("y")) throw Error("Store your result in y.");
  return env.get("y");
}
function terminal(input, source) {
  let lines = [],
    parts = [[]];
  for (const m of source.trim().matchAll(/"[^"]*"|'[^']*'|[|]|[^\s|"' ]+|['"]/g)) {
    const w = m[0];
    if (w === "|") parts.push([]);
    else if (w === "'" || w === '"') throw Error("Close the quotation mark.");
    else parts.at(-1).push(/^["']/.test(w) ? w.slice(1, -1) : w);
  }
  for (let i = 0; i < parts.length; i++) {
    let [cmd, ...args] = parts[i];
    if (!cmd) throw Error("Enter a command.");
    if (args.at(-1) === "app.log") {
      args.pop();
      lines = input ? input.replace(/\n$/, "").split("\n") : [];
    } else if (i === 0) throw Error("Use app.log as the input file.");
    const opt = args[0] || "";
    if (cmd === "cat" && !args.length) continue;
    if (cmd === "grep") {
      let flags = "";
      if (/^-[icvEF]+$/.test(opt)) flags = args.shift();
      if (args.length !== 1) throw Error('Try grep "text" app.log');
      let q = args[0],
        begin = q[0] === "^" && !flags.includes("F"),
        end = q.endsWith("$") && !flags.includes("F");
      if (begin) q = q.slice(1);
      if (end) q = q.slice(0, -1);
      if (flags.includes("i")) q = q.toLowerCase();
      lines = lines.filter((l) => {
        if (flags.includes("i")) l = l.toLowerCase();
        const yes = begin && end ? l === q : begin ? l.startsWith(q) : end ? l.endsWith(q) : l.includes(q);
        return flags.includes("v") ? !yes : yes;
      });
      if (flags.includes("c")) lines = [String(lines.length)];
    } else if (cmd === "cut") {
      let sep = "\t",
        j = 0;
      for (let k = 0; k < args.length; k++) {
        let a = args[k],
          arg = a.slice(2) || args[++k];
        if (a.startsWith("-d")) sep = arg;
        else if (a.startsWith("-f")) j = Number(arg);
        else throw Error('Use cut -d " " -f2');
      }
      if (!Number.isInteger(j) || j < 1 || sep?.length !== 1) throw Error('Use cut -d " " -f2');
      lines = lines.map((l) => (l.includes(sep) ? l.split(sep)[j - 1] || "" : l));
    } else if (cmd === "sort" && (!opt || /^-[ur]+$/.test(opt))) {
      lines.sort();
      if (opt.includes("u")) lines = uniq(lines);
      if (opt.includes("r")) lines.reverse();
    } else if (cmd === "uniq" && !opt) lines = lines.filter((l, j) => !j || lines[j - 1] !== l);
    else if (cmd === "wc" && opt === "-l") lines = [String(lines.length)];
    else if (cmd === "head" || cmd === "tail") {
      const n = opt ? Number(opt === "-n" ? args[1] : opt.replace(/^-/, "")) : 10;
      if (!Number.isInteger(n) || n < 0) throw Error("Expected a count.");
      lines = cmd === "head" ? lines.slice(0, n) : n ? lines.slice(-n) : [];
    } else throw Error("Unsupported command or option: " + cmd + ".");
  }
  return lines.join("\n");
}
