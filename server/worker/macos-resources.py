"""Read Mach CPU counters or prove the identity of idle runner services."""

import ctypes as c
import json
import os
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


def claude_code(runner):
    return runner.parts[-3:-1] == ("claude", "versions")


def runner_service(pid, runner):
    # Never trust a process name alone. Check only the runtime's childless direct
    # children, and keep command lines (including the private code-mode socket) local.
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
    # Claude Code keeps the Mac awake during a turn. With a command to run, or
    # without this limit, the same program can stand for real work.
    if binary == Path("/usr/bin/caffeinate") and claude_code(runner):
        return arguments(pid) == ["caffeinate", "-i", "-t", "300"]
    return False


# Claude Code 2.1.339 and later keep this watcher of the checkout for the whole
# session. `tool-dependents-check.js claude-git-watch` reports a changed script.
GIT_WATCH = 'exec 3<&0; "$@" & watcher=$!; (read -r _ <&3; kill 0) & stopper=$!; wait $watcher; kill $stopper'


def arguments(pid):
    # KERN_PROCARGS2 keeps the argument boundaries that ps joins with spaces.
    size = c.c_size_t(1 << 20)
    buf = c.create_string_buffer(size.value)
    if lib.sysctl((c.c_int * 3)(1, 49, pid), 3, buf, c.byref(size), None, 0):
        raise RuntimeError("process arguments unavailable")
    count = int.from_bytes(buf.raw[:4], sys.byteorder)
    _, _, rest = buf.raw[4:size.value].partition(b"\0")
    return [os.fsdecode(arg) for arg in rest.lstrip(b"\0").split(b"\0")[:count]]


def git_watch(shell, members, runner):
    """The watcher shell, its git and its stopper, with nothing else among them."""
    if not claude_code(runner) or len(members) != 2:
        return False
    args = arguments(shell)
    if args[:4] != ["/bin/sh", "-c", GIT_WATCH, "sh"] or args[-2:] != ["fsmonitor--daemon", "run"]:
        return False
    options = iter(args[5:-2])
    for option in options:
        if option != "--literal-pathspecs" and (option != "-c" or next(options, None) is None):
            return False
    stoppers = [pid for pid in members if arguments(pid) == args]
    if len(stoppers) != 1:
        return False
    # macOS runs /bin/sh as the shell selected here.
    shells = {Path("/bin/sh"), Path("/private/var/select/sh").resolve()}
    if not {executable(shell), executable(stoppers[0])} <= shells:
        return False
    watcher = next(pid for pid in members if pid not in stoppers)
    git = executable(watcher)
    # /usr/bin/git hands over to the git of the selected Apple developer tools.
    apple = (args[4] == "/usr/bin/git" and git.parts[-3:] == ("usr", "bin", "git")
             and (git.is_relative_to("/Library/Developer/CommandLineTools")
                  or git.parts[1] == "Applications" and git.parts[3:5] == ("Contents", "Developer")))
    return arguments(watcher)[1:] == args[5:] and (apple or git == Path(args[4]).resolve())


def services(pid, start, *descendants):
    parent = identity(pid)
    if not parent or parent[1] != start:
        return []
    runner = executable(pid)
    rows = {child: identity(child) for child in descendants}
    children = {}
    for child, row in rows.items():
        if row:
            children.setdefault(row[0], []).append(child)
    found = []
    for child in children.get(pid, []):
        members = children.get(child, [])
        if any(member in children for member in members):
            continue
        accepted = git_watch(child, members, runner) if members else runner_service(child, runner)
        group = [child, *members]
        if accepted and all(identity(member) == rows[member] for member in group):
            found += [[member, rows[member][1]] for member in group]
    return found if identity(pid) == parent else []


if sys.argv[1:2] == ["--identity"]:
    pid = int(sys.argv[2])
    row = identity(pid)
    print(json.dumps([pid, row[1]] if row else None))
    sys.exit(0)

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
