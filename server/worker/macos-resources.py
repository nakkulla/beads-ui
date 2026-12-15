"""Read Mach CPU counters for one ps snapshot, without command lines."""

import ctypes as c
import json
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
