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
    self.postMessage({ results });
  } catch (e) {
    self.postMessage({ error: String(e.message || e).slice(-900) });
  }
};

// Deliberately small offline interpreters. No OS processes, files or shell expansion.
const uniq = (a) => [...new Set(a)];
const sum = (a) => a.reduce((x, y) => x + y, 0);
const indices = (a, test) => a.flatMap((v, i) => (test(v, i) ? [i] : []));

function vector(input, source) {
  const env = new Map([["x", input]]);
  const ops = {
    "+": (a, b) => a + b,
    "-": (a, b) => a - b,
    "*": (a, b) => a * b,
    "/": (a, b) => a / b,
    "^": (a, b) => a ** b,
    ">": (a, b) => a > b,
    "<": (a, b) => a < b,
    ">=": (a, b) => a >= b,
    "<=": (a, b) => a <= b,
    "==": (a, b) => a === b,
    "~=": (a, b) => a !== b,
    "&": (a, b) => a && b,
    "|": (a, b) => a || b,
  };
  const is = Array.isArray;
  function apply(a, b, op) {
    const fn = ops[op.replace(".", "")];
    if (!is(a) && !is(b)) return fn(a, b);
    if (is(a) && is(b) && a.length !== b.length) throw Error("The two vectors must have the same length.");
    return (is(a) ? a : b).map((_, i) => fn(is(a) ? a[i] : a, is(b) ? b[i] : b));
  }
  const funcs = new Map(
    Object.entries({
      abs: (x) => (is(x) ? x.map(Math.abs) : Math.abs(x)),
      min: (x) => Math.min(...x),
      max: (x) => Math.max(...x),
      length: (x) => x.length,
      sum,
      mean: (x) => sum(x) / x.length,
      find: (x) => indices(x, Boolean).map((v) => v + 1),
    }),
  );
  for (const line of source.replace(/%[^\n]*/g, "").split(/;|\n/)) {
    if (!line.trim()) continue;
    let t = line.match(/\d*\.?\d+(?:e[-+]?\d+)?|[A-Za-z_]\w*|[.][*/^]|[<>~=]=|\S/g) || [];
    const id = t.shift();
    if (!/^[A-Za-z]\w*$/.test(id) || t.shift() !== "=") throw Error("Use an assignment such as y = x - mean(x);");
    function atom() {
      const p = t.shift();
      let v;
      if (p === "-") return apply(0, atom(), "-");
      if (p === "(") {
        v = expr(0);
        close();
        return v;
      }
      if (p !== undefined && Number.isFinite(Number(p))) return Number(p);
      if (t[0] === "(") {
        t.shift();
        let arg = expr(0);
        close();
        if (funcs.has(p)) return funcs.get(p)(arg);
        if (env.has(p)) {
          let a = env.get(p);
          if (is(arg) && arg.every((v) => typeof v === "boolean")) return a.filter((v, i) => arg[i]);
          const at = (i) => {
            if (!Number.isInteger(i) || i < 1 || i > a.length) throw Error("Vector indices start at 1.");
            return a[i - 1];
          };
          return is(arg) ? arg.map(at) : at(arg);
        }
      }
      if (!env.has(p))
        throw Error(
          p ? "Unknown name or symbol: " + p + ". See Hint for supported functions." : "Complete the expression.",
        );
      return env.get(p);
    }
    function close() {
      if (t.shift() !== ")") throw Error("Missing closing parenthesis.");
    }
    const levels = [["|"], ["&"], [">", "<", ">=", "<=", "==", "~="], ["+", "-"], ["*", "/", ".*", "./"], ["^", ".^"]];
    function expr(n) {
      if (n === levels.length) return atom();
      let a = expr(n + 1);
      while (levels[n].includes(t[0])) {
        let op = t.shift();
        a = apply(a, expr(n + 1), op);
      }
      return a;
    }
    const v = expr(0);
    if (t.length) throw Error("Unexpected symbol: " + t[0] + ".");
    env.set(id, v);
  }
  if (!env.has("y")) throw Error("Store your result in y.");
  const y = env.get("y");
  if ([].concat(y).some((v) => !Number.isFinite(+v)))
    throw Error("Your result contains an undefined number. Check the divisor.");
  return y;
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
