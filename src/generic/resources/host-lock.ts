import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { assertNoProcess, attemptMarker, type AttemptIds } from "./process-tree";

// open(2) flags Node does not name. O_EXLOCK takes an flock at open; the kernel drops it when the last copy of the
// descriptor closes. Node opens files close-on-exec, so a child never keeps the lock alive.
const O_EXLOCK = 0x20;
const O_NONBLOCK = 0x4;
const UF_IMMUTABLE = 2;
// One write of fixed length over the old record, never a truncate first: a death in between leaves one or the other.
const RECORD_BYTES = 512;
/** The holder, and the host's claim folder in which a launch of the holder's attempt marks itself (see launchConfined). */
interface LockRecord { claims: string; holder: AttemptIds | null }
const write = (fd: number, record: LockRecord) => { fs.writeSync(fd, JSON.stringify(record).padEnd(RECORD_BYTES), 0); fs.fsyncSync(fd); };
const fileIn = (dir: string) => path.join(dir, "lock");

export interface HostLock {
  /** The attempt a dead holder left: clean it up before claim(). Null only after an explicit clean release. */
  previous: AttemptIds | null;
  /** Names this holder's attempt. Until then a death here leaves `previous` for the next holder. */
  claim(ids: AttemptIds): Promise<void>;
  /** Both refuse, changing nothing, while the attempt on record has a process that is or may be alive, or a claim (launchConfined). */
  release(): Promise<void>;
}

/**
 * Sets a lock up, once per host resource. It is never created on demand: a lock that has gone missing must stop its
 * users, not give them a second lock. The immutable flag on the directory keeps the file in it from being deleted,
 * renamed or replaced, while it can still be written. `chflags nouchg <dir>` undoes it.
 * claimDir is the claim folder the host's launches are given; without it, a `claims` folder inside the lock.
 */
export function createHostLock(dir: string, claimDir?: string): void {
  fs.mkdirSync(dir, { mode: 0o700 });
  if (!claimDir) fs.mkdirSync((claimDir = path.join(dir, "claims")), { mode: 0o700 });
  const fd = fs.openSync(fileIn(dir), "wx", 0o600);
  write(fd, { claims: path.resolve(claimDir), holder: null });
  fs.closeSync(fd);
  execFileSync("/usr/bin/chflags", ["uchg", dir]);
}

/** Returns null while another process holds the lock. Throws when the lock or its record cannot be trusted. */
export function tryHostLock(dir: string): HostLock | null {
  let fd: number;
  try {
    fd = fs.openSync(fileIn(dir), fs.constants.O_RDWR | O_EXLOCK | O_NONBLOCK);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EAGAIN") return null;
    throw e;
  }
  let previous: AttemptIds | null, claims: string;
  try {
    const flags = Number(execFileSync("/usr/bin/stat", ["-f", "%f", dir], { encoding: "utf8" }));
    if (!(flags & UF_IMMUTABLE)) throw new Error(`the lock directory ${dir} has lost its protection`);
    const held = fs.fstatSync(fd, { bigint: true }), named = fs.statSync(fileIn(dir), { bigint: true });
    if (held.ino !== named.ino || held.dev !== named.dev) throw new Error(`the lock file in ${dir} was replaced`);
    try {
      ({ claims, holder: previous } = JSON.parse(fs.readFileSync(fd, "utf8")) as LockRecord);
      if (!path.isAbsolute(claims)) throw new Error("no claim folder");
      if (previous) attemptMarker(previous);
      else if (previous !== null) throw new Error("not a record");
    } catch {
      throw new Error(`the holder record in ${dir} is lost or damaged; whether its task is gone is unknown`);
    }
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
  let onRecord = previous, state: "held" | "busy" | "released" = "held";
  const whenGone = async (then: () => void) => {
    if (state !== "held") throw new Error(`the lock is ${state}`);
    state = "busy";
    try {
      if (onRecord) await assertNoProcess(onRecord, claims);
      then();
    } finally {
      if (state === "busy") state = "held";
    }
  };
  return {
    previous,
    claim: ({ runId, attemptId }) => whenGone(() => { attemptMarker({ runId, attemptId }); onRecord = { runId, attemptId }; write(fd, { claims, holder: onRecord }); }),
    release: () => whenGone(() => { write(fd, { claims, holder: null }); state = "released"; fs.closeSync(fd); }),
  };
}
