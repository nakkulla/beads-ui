"""Read Mach CPU counters or prove the identity of idle runner services."""

import ctypes as c
import json
from pathlib import Path
import subprocess
import sys


class BsdInfo(c.Structure):
    # proc_bsdinfo in sys/proc_info.h
    _fields_ = [
        ("flags_status", c.c_uint32 * 3),
        ("pid", c.c_uint32),
        ("ppid", c.c_uint32),
        ("credentials", c.c_uint32 * 7),
        ("names", c.c_char * 48),
        ("nfiles", c.c_uint32),
        ("pgid", c.c_uint32),
        ("job_control", c.c_uint32 * 4),
        ("seconds", c.c_uint64),
        ("microseconds", c.c_uint64),
    ]


class Usage(c.Structure):
    # rusage_info_v1 in sys/resource.h
    _fields_ = [
        ("uuid", c.c_uint8 * 16),
        ("user", c.c_uint64),
        ("system", c.c_uint64),
        ("wakeups_and_memory", c.c_uint64 * 6),
        ("start", c.c_uint64),
        ("exit", c.c_uint64),
        ("child_user", c.c_uint64),
        ("child_system", c.c_uint64),
        ("child_other", c.c_uint64 * 4),
    ]


lib = c.CDLL(None)


def identity(pid):
    info = BsdInfo()
    size = c.sizeof(info)
    if lib.proc_pidinfo(pid, 3, 0, c.byref(info), size) != size or info.pid != pid:
        return None
    return info.ppid, info.seconds * 1_000_000 + info.microseconds


def executable(pid):
    buf = c.create_string_buffer(4096)
    if lib.proc_pidpath(pid, buf, len(buf)) <= 0:
        raise RuntimeError("process path unavailable")
    return Path(buf.value.decode())


def runner_service(pid, runner):
    # Never trust a process name alone. Check only the runtime's direct children,
    # and keep command lines (including the private code-mode socket) local.
    binary = executable(pid)
    if binary.name == "codex-code-mode-host" and binary.parent == runner.parent and runner.name == "codex":
        return True
    if binary.parts[-6:] == ("ChatGPT.app", "Contents", "Resources", "cua_node", "bin", "node_repl"):
        return True
    if binary.parts[-4:] == ("1Password.app", "Contents", "MacOS", "1password-mcp"):
        return True
    if binary.name.lower().startswith("python"):
        args = subprocess.check_output(["/bin/ps", "-ww", "-p", str(pid), "-o", "command="],
                                       text=True, timeout=1).strip()
        return args == f"{binary} -B -u {Path.home() / '.codex/scripts/statusline.py'}"
    return False


def services(pid, start, *children):
    parent = identity(pid)
    if not parent or parent[1] != start:
        return []
    runner = executable(pid)
    found = []
    for child in children:
        before = identity(child)
        if (before and before[0] == pid and runner_service(child, runner)
                and identity(child) == before):
            found.append([child, before[1]])
    return found if identity(pid) == parent else []


if sys.argv[1:2] == ["--worker-services"]:
    print(json.dumps(services(*map(int, sys.argv[2:]))))
    sys.exit(0)

timebase = (c.c_uint32 * 2)()
if lib.mach_timebase_info(timebase) != 0:
    raise RuntimeError("Mach timebase unavailable")
seconds = timebase[0] / timebase[1] / 1e9
result = {}
for pid in map(int, sys.argv[1:]):
    usage = Usage()
    info = BsdInfo()
    if lib.proc_pid_rusage(pid, 1, c.byref(usage)) or not usage.start:
        continue
    size = c.sizeof(info)
    if lib.proc_pidinfo(pid, 3, 0, c.byref(info), size) != size or info.pid != pid:
        continue
    result[pid] = dict(
        ppid=info.ppid,
        pgid=info.pgid,
        started_at=info.seconds * 1000,
        start=usage.start,
        cpu=(usage.user + usage.system) * seconds,
        children=(usage.child_user + usage.child_system) * seconds,
    )
print(json.dumps(result))
