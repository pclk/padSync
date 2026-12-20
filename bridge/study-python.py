"""Read model input only after macOS has applied the sandbox to this process."""
import ctypes
import json
import os
import resource
import sys

cwd = os.getcwd()
os.environ.clear()
os.environ.update(HOME=cwd, TMPDIR=cwd, MPLCONFIGDIR=cwd, MPLBACKEND="Agg",
                  OPENBLAS_NUM_THREADS="1", OMP_NUM_THREADS="1", PATH="/usr/bin:/bin")
for key, limit in [(resource.RLIMIT_CPU, 12), (resource.RLIMIT_FSIZE, 2000000),
                   (resource.RLIMIT_NOFILE, 64), (resource.RLIMIT_CORE, 0)]:
    resource.setrlimit(key, (limit, limit))

# Load native libraries before denying process launches and service lookups.
import matplotlib.pyplot
import sympy

roots = {*(os.path.realpath(p) for p in sys.path if p.endswith("site-packages")), os.path.realpath(sys.prefix), os.path.realpath(sys.base_prefix),
         "/System", "/usr/lib", "/usr/share", "/Library/Fonts"}
reads = " ".join(f"(subpath {json.dumps(p)})" for p in roots)
profile = f"""(version 1)
(deny default)
(allow sysctl-read)
(allow file-read* file-map-executable {reads} (literal "/dev/null") (literal "/dev/urandom"))
(allow file-read* file-write* (subpath {json.dumps(cwd)}))
"""
lib = ctypes.CDLL("/usr/lib/libsandbox.dylib")
if lib.sandbox_init(profile.encode(), 0, None):
    raise SystemExit("Cannot apply study sandbox")
exec(compile(sys.stdin.read(), "<study>", "exec"), {"__name__": "__main__"})
