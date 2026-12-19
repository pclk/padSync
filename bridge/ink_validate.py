"""Bounded, local calculus checks. Never evaluate model or PDF text as code."""
import re
import signal
import sympy as s

x, y, t = s.symbols("x y t", real=True)
symbols = {"x": x, "y": y, "t": t}
functions = {"sin":s.sin, "cos":s.cos, "tan":s.tan, "sec":s.sec, "ln":s.log,
             "exp":s.exp, "sqrt":s.sqrt, "cot":s.cot, "csc":s.csc}


def clean(value):
    if len(value) > 1200:
        raise ValueError()
    value = re.sub(r"\\(?:left|right|displaystyle|quad)\b|\\[,;! ]|\\[()[\]]|\$", "", value)
    value = re.sub(r"\\[dt]frac", r"\\frac", value)
    return re.sub(r"\s+", "", value).replace("−","-").replace("\\cdot","*").replace("\\times","*")


def parse(value):
    # Only named mathematical primitives, bounded integer powers and single-letter
    # variables. No Python, general expression parsers, arbitrary names or attributes.
    tokens = re.findall(r"\\?(?:frac|sin|cos|tan|sec|cot|csc|ln|exp|sqrt)|\d+|.", value)
    if not 0 < len(tokens) <= 100 or "".join(tokens) != value:
        raise ValueError()
    tokens.reverse()

    def take():
        return tokens.pop()

    def peek():
        return tokens[-1] if tokens else ""

    def power(base, exponent):
        if exponent not in (x,y,t) and not (exponent.is_Integer and abs(exponent) <= 12):
            raise ValueError()
        if base.is_number and (s.count_ops(base)>3 or len(str(base)) > 10):
            raise ValueError()
        return base**exponent

    def atom():
        op = take().lstrip("\\")
        if op in symbols:
            return symbols[op]
        if re.fullmatch(r"\d{1,5}",op):
            return s.Integer(op)
        if op in ("(", "{"):
            result = expr()
            if take() != (")" if op=="(" else "}"):
                raise ValueError()
            return result
        if op == "frac":
            return atom()/atom()
        if op in functions:
            exponent = None
            if peek()=="^":
                take()
                exponent = atom()
            arg = factor()
            f = functions[op](arg)
            return f if exponent is None else power(f,exponent)
        raise ValueError()

    def factor():
        base = atom()
        if peek()=="^":
            take()
            return power(base,atom())
        return base

    def term():
        sign = take() if peek() in ("+", "-") else "+"
        result = factor()
        while peek() not in ("",")","}","+","-"):
            op = take() if peek() in ("*","/") else "*"
            right = factor()
            result = result*right if op=="*" else result/right
        return -result if sign=="-" else result

    def expr():
        result = term()
        while peek() in ("+", "-"):
            plus = take()=="+"
            arg = term()
            result = result+arg if plus else result-arg
        return result

    result = expr()
    if tokens or result.has(s.nan,s.zoo,s.oo,-s.oo) or s.count_ops(result)>65:
        raise ValueError()
    return result


def expected(question):
    parts = [clean(v) for pair in re.findall(r"\\\((.*?)\\\)|\$([^$]+)\$",question) for v in pair if v]
    if not parts:
        raise ValueError()
    first = parts[0]
    limit = re.fullmatch(r"\\lim_\{x\\to\\infty\}(.+)",first)
    if limit:
        f = parse(limit[1])
        if not f.is_rational_function(x):
            raise ValueError()
        return s.limit(f,x,s.oo)
    d = re.fullmatch(r"\\frac\{d\}\{d([xt])\}(.+)",first)
    if d:
        return s.diff(parse(d[2]),symbols[d[1]])
    if first.count("=")!=1:
        raise ValueError()
    derivative = parts[-1].replace("{","").replace("}","")
    order = re.fullmatch(r"\\fracd(\^2)?yd([xt])(\^2)?",derivative)
    if not order or order[1]!=order[3]:
        raise ValueError()
    var = symbols[order[2]]
    lhs,rhs = first.split("=")
    f = parse(lhs)-parse(rhs)
    if not f.has(y,var) or not f.has(var) or not s.diff(f,y):
        raise ValueError()
    dy = -s.diff(f,var)/s.diff(f,y)
    return s.diff(dy,var)+s.diff(dy,y)*dy if order[1] else dy


def timeout(*_):
    raise TimeoutError()


def validate(item):
    signal.signal(signal.SIGALRM,timeout)
    signal.setitimer(signal.ITIMER_REAL, .85)
    try:
        target = expected(item["question"])
        answer = parse(clean(item["answer"]))
        if not target.is_finite and not target.free_symbols:
            return "unknown"
        difference = s.trigsimp(s.cancel(target-answer))
        if difference == 0:
            return "verified"
        if difference.is_zero is False or difference.is_rational_function(x,y,t):
            return "mismatch"
    except Exception:
        pass
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
    return "unknown"


def _derivatives(question):
    parts = re.findall(r"\\\((.*?)\\\)|\$([^$]+)\$",question)
    first = clean(next(v for pair in parts for v in pair if v))
    lhs,rhs = first.split("=")
    f = parse(lhs)-parse(rhs)
    if not f.has(x) or not s.diff(f,y):
        raise ValueError()
    dy = -s.diff(f,x)/s.diff(f,y)
    return dy, s.diff(dy,x)+s.diff(dy,y)*dy


def _line(value):
    value = clean(value).lstrip("=")
    # Treat dy/dx as a formal variable only in expressions that don't use t.
    if "t" not in re.sub(r"\\[a-z]+","",value):
        value = value.replace(r"\frac{dy}{dx}","t").replace("y'","t")
    return value


def _same(a,b):
    return s.trigsimp(s.cancel(a-b)) == 0


def _compare(line):
    parts = _line(line).split("=")
    if len(parts)==1:
        return ("expression",parse(parts[0]))
    lhs,rhs = parts
    return ("equation",parse(lhs)-parse(rhs))


def _check(question, line):
    value = _line(line)
    if "=" in value:
        lhs,rhs = value.split("=")
        if "t" in value and (r"\frac{dy}{dx}" in clean(line) or "y'" in clean(line)):
            dy,_ = _derivatives(question)
            # Explicit derivatives, product/chain-rule notes, and rearranged
            # implicit equations. Unsupported notation remains unknown.
            if lhs.startswith(r"\frac{d}{dx}"):
                f = parse(lhs[len(r"\frac{d}{dx}"):])
                left = s.diff(f,x)+s.diff(f,y)*dy
            else:
                left = parse(lhs).subs(t,dy)
            right = parse(rhs).subs(t,dy)
        elif lhs.replace("{","").replace("}","") == r"\fracd^2ydx^2":
            _,left = _derivatives(question)
            right = parse(rhs)
        else:
            return "unknown"
    elif clean(line).startswith("="):
        # Only compare a continued RHS to the requested derivative when the
        # question fixes that order. A setup/substitution may be unrelated.
        left = expected(question)
        right = parse(value)
        if right.has(t) and r"\frac{dy}{dx}" in clean(line):
            right = right.subs(t,_derivatives(question)[0])
        return "verified" if _same(left,right) else "unknown"
    else:
        return "unknown"
    if _same(left,right):
        return "verified"
    if (left-right).is_rational_function(x,y,t):
        return "mismatch"
    return "unknown"


def validate_step(item):
    signal.signal(signal.SIGALRM,timeout)
    signal.setitimer(signal.ITIMER_REAL, .55)
    result = dict(check="unknown",equivalent=False)
    try:
        choices = item.get("compare",[])
        if 2 <= len(choices) <= 4:
            kind,first = _compare(choices[0])
            result["equivalent"] = all(k==kind and (_same(first,v) or
                (kind=="equation" and _same(first,-v))) for k,v in map(_compare,choices[1:]))
        result["check"] = _check(item["question"],item["line"])
        # An explicit correction can suggest a sign toggle. It is never a
        # transcription vote, and requires both a symbolic check and a person.
        if item.get("correction") and result["check"] == "mismatch":
            lhs,rhs = item["line"].split("=")
            rhs = rhs.strip()
            if re.match(r"^[+\-−]?\d",rhs):
                alternate = lhs + "=" + (rhs[1:] if rhs[0] in "-−" else "-"+rhs.lstrip("+"))
                if _check(item["question"],alternate) == "verified":
                    result["sign"] = alternate
    except Exception:
        pass
    finally:
        signal.setitimer(signal.ITIMER_REAL,0)
    return result
