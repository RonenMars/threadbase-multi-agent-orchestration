"""Process facts and ownership-checked signals for macOS. One JSON request on stdin, one JSON reply on stdout.

A process belongs to an attempt when the kernel says its sandbox allows the attempt's marker name and denies
the marker's control name. Only a profile generated for that attempt gives this pair: an unconfined process is
allowed both, any other deny-by-default sandbox neither.
"""
import ctypes, errno, json, os, signal, struct, sys, time

L = ctypes.CDLL("/usr/lib/libSystem.dylib", use_errno=True)
L.sandbox_check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
GLOBAL_NAME = 2 | ctypes.c_int.in_dll(L, "SANDBOX_CHECK_NO_REPORT").value


def info(pid):
    """Facts about a live process, None when it is gone or a zombie, False when it exists but cannot be read."""
    buf = ctypes.create_string_buffer(136)
    ctypes.set_errno(0)
    if L.proc_pidinfo(pid, 3, ctypes.c_uint64(0), buf, 136) != 136:
        return None if ctypes.get_errno() == errno.ESRCH else False
    h = struct.unpack_from("12I", buf.raw, 0)
    pgid = struct.unpack_from("I", buf.raw, 100)[0]
    sec, usec = struct.unpack_from("2Q", buf.raw, 120)
    comm = buf.raw[48:64].split(b"\0")[0].decode("utf8", "replace")
    return {"pid": h[3], "ppid": h[4], "uid": h[5], "pgid": pgid, "startUs": sec * 1000000 + usec, "comm": comm}


def allowed(pid, name):
    return L.sandbox_check(pid, b"mach-lookup", GLOBAL_NAME, ctypes.c_char_p(name.encode()))


def member(pid, marker):
    """True, False, or None when the kernel gave no usable answer."""
    pair = (allowed(pid, marker), allowed(pid, marker + ".control"))
    return True if pair == (0, 1) else False if pair in ((0, 0), (1, 1)) else None


def look(marker):
    """(members, doubtful): members have both a readable identity and a positive sandbox answer."""
    n = L.proc_listallpids(None, 0)
    arr = (ctypes.c_int * (n + 256))()
    n = L.proc_listallpids(arr, ctypes.sizeof(arr))
    if n <= 0:
        raise OSError("cannot list processes")
    members, doubtful = [], []
    for pid in arr[:n]:
        if pid <= 1 or pid == os.getpid():
            continue
        m = member(pid, marker)
        if m is False:
            continue
        i = info(pid)
        if m and i:
            members.append(i)
        elif i is not None:
            doubtful.append({"pid": pid, "reason": "identity cannot be read" if m else "sandbox membership cannot be read"})
    return members, doubtful


def presence(marker):
    """Members and doubtful processes of the first of three listings that shows any, so a fork in between is not missed."""
    for _ in range(3):
        members, doubtful = look(marker)
        if members or doubtful:
            break
    return {"members": members, "doubtful": doubtful}


def send(target, marker, sig):
    """Signals only a process that is a member now and is still the one that was listed. Pid and start time never suffice."""
    pid = target["pid"]
    i = info(pid)
    if not i or i["startUs"] != target["startUs"] or member(pid, marker) is not True:
        return False
    try:
        os.kill(pid, sig)  # macOS has no pidfd: between the check above and this call the pid could in theory be reused
    except ProcessLookupError:
        return False
    return True


def leader_doubt(lead, marker):
    """Why the recorded leader is a leftover, or None when it is gone or a proven member."""
    if not lead:
        return None
    i = info(lead["pid"])
    if i is None:
        return None
    if i is False:
        return "identity of the recorded leader cannot be read"
    m = member(lead["pid"], marker)
    if m is None:
        return "sandbox membership of the recorded leader cannot be read"
    if i["startUs"] != lead["startUs"]:
        return None if m else "recorded leader's pid belongs to a process with another start time that is not a member of the attempt"
    return None if m else "recorded leader is not a member of the attempt"


def cleanup(marker, lead, grace_ms, kill_ms):
    done = []

    def sweep(sig):
        members, doubtful = look(marker)
        for t in members:
            if send(t, marker, sig):
                done.append({"pid": t["pid"], "startUs": t["startUs"], "signal": signal.Signals(sig).name})
        return len(members) + len(doubtful)

    sweep(signal.SIGTERM)
    end = time.time() + grace_ms / 1000.0
    while time.time() < end and look(marker)[0]:
        time.sleep(0.05)
    # A process can fork between the listing and the kill, so sweep until three listings in a row are empty.
    end, quiet = time.time() + kill_ms / 1000.0, 0
    while quiet < 3 and time.time() < end:
        quiet = quiet + 1 if sweep(signal.SIGKILL) == 0 else 0
        time.sleep(0.02)
    members, leftovers = look(marker)
    leftovers += [{"pid": m["pid"], "reason": "still alive after SIGKILL"} for m in members]
    why = leader_doubt(lead, marker)
    if why and not any(x["pid"] == lead["pid"] for x in leftovers):
        leftovers.append({"pid": lead["pid"], "reason": why})
    return {"signalled": done, "leftovers": leftovers, "complete": quiet >= 3 and not leftovers}


def wait_member(pid, start_us, marker, ms):
    end = time.time() + ms / 1000.0
    while True:
        i = info(pid)
        if i is None or (i and i["startUs"] != start_us):
            return "gone"
        if i and member(pid, marker) is True:
            return "member"
        if time.time() > end:
            return "not a member"
        time.sleep(0.005)


def procargs(pid):
    """Arguments and initial environment. The caller keeps the values in memory and reports names only."""
    mib = (ctypes.c_int * 3)(1, 49, pid)
    size = ctypes.c_size_t(1 << 20)
    buf = ctypes.create_string_buffer(size.value)
    if L.sysctl(mib, 3, buf, ctypes.byref(size), None, ctypes.c_size_t(0)) != 0:
        return {"errno": ctypes.get_errno()}
    raw = buf.raw[: size.value]
    argc = struct.unpack_from("i", raw)[0]
    rest = raw[4:].split(b"\0", 1)[1].lstrip(b"\0").split(b"\0")
    env = []
    for e in rest[argc:]:
        if not e:
            break
        env.append(e.decode("utf8", "replace"))
    return {"args": [a.decode("utf8", "replace") for a in rest[:argc]], "env": env}


req = json.load(sys.stdin)
cmd = req["cmd"]
res = {
    "info": lambda: info(req["pid"]) or None,
    "scan": lambda: look(req["marker"])[0],
    "presence": lambda: presence(req["marker"]),
    "cleanup": lambda: cleanup(req["marker"], req.get("leader"), req["graceMs"], req["killMs"]),
    "waitMember": lambda: wait_member(req["pid"], req["startUs"], req["marker"], req["ms"]),
    "procargs": lambda: procargs(req["pid"]),
}[cmd]()
json.dump(res, sys.stdout)
