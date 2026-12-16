import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ProfileInput {
  /** Absolute paths readable by the tree: fs.read workspaces, the common gitdir, toolchain directories. */
  read: string[];
  /** Absolute paths writable (and readable) by the tree: worktree, staging, per-task HOME and tmp. */
  write: string[];
  /** Loopback ports the tree may connect to: declared ports plus, for an agent-sdk session, the proxy port. */
  loopbackPorts: number[];
  /** Per-attempt name from newMarker(); every process of the tree inherits it and none can drop it. */
  marker: string;
}

// System paths a shell, git or node needs. /System is not allowed as a whole: /System/Volumes/Data
// is a second name for the user's data volume.
const RUNTIME_READ = [
  "/bin", "/sbin", "/usr/bin", "/usr/sbin", "/usr/lib", "/usr/libexec", "/usr/share",
  "/System/Library", "/System/Cryptexes", "/System/Volumes/Preboot/Cryptexes", "/Library/Apple",
  "/private/var/db/dyld", "/private/var/db/timezone", "/private/var/select",
  "/private/etc/ssl", "/private/etc/localtime", "/private/etc/passwd", "/private/etc/shells",
  "/private/etc/zshenv", "/private/etc/zprofile", "/private/etc/zshrc", "/private/etc/profile", "/private/etc/bashrc",
  "/dev/random", "/dev/urandom", "/dev/fd", "/dev/autofs_nowait",
];

/** Directories of the operator that stay unreadable even under a wider allowed path. */
export const PROTECTED_HOME = [".ssh", ".aws", ".config", "Library/Keychains"];

function q(p: string): string {
  if (!path.isAbsolute(p) || /[^\x20-\x7e]|["\\]/.test(p)) throw new Error(`unsupported path in a permission profile: ${JSON.stringify(p)}`);
  return `"${p}"`;
}

// Seatbelt matches the resolved path, so an allowed path is resolved before it is written into the rules.
const real = (p: string) => fs.realpathSync(p);

export function generateProfile(input: ProfileInput): string {
  if (!/^[A-Za-z0-9._-]+$/.test(input.marker)) throw new Error("bad marker");
  for (const port of input.loopbackPorts) if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`bad port ${port}`);
  const read = input.read.map(real);
  const write = input.write.map(real);
  for (const p of [...read, ...write]) if (p === "/") throw new Error("the root directory cannot be allowed");
  const home = real(os.homedir());
  const ancestors = [...read, ...write, ...RUNTIME_READ].map((p) => `(path-ancestors ${q(p)})`);
  return [
    "(version 1)",
    "(deny default)",
    "(allow process-fork process-exec*)",
    "(allow signal (target same-sandbox))",
    // Needed although everything is denied by default: version 1 leaves process-info open, and together with sysctl it
    // returns the arguments and environment of any process of the same user.
    "(deny process-info*)",
    "(allow process-info* (target same-sandbox))",
    "(allow sysctl-read)",
    '(deny sysctl-read (sysctl-name-prefix "kern.procargs"))',
    `(allow mach-lookup (global-name "${input.marker}"))`,
    `(allow file-read-metadata (literal "/etc") (literal "/tmp") (literal "/var") ${ancestors.join(" ")})`,
    '(allow file-read* (literal "/"))',
    `(allow file-read* file-map-executable ${[...RUNTIME_READ, ...read, ...write].map((p) => `(subpath ${q(p)})`).join(" ")})`,
    '(allow file-read* file-write-data file-ioctl (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper"))',
    ...(write.length ? [`(allow file-write* ${write.map((p) => `(subpath ${q(p)})`).join(" ")})`] : []),
    ...input.loopbackPorts.map((port) => `(allow network-outbound (remote tcp4 "localhost:${port}"))`),
    // Last match wins, so these hold whatever was allowed above.
    `(deny file* ${PROTECTED_HOME.map((p) => `(subpath ${q(path.join(home, p))})`).join(" ")} (regex #"^${home.replace(/[.]/g, "\\.")}/\\.claude"))`,
    "",
  ].join("\n");
}

/** Decision 2: set by the engine alone, for every part, to the attempt's private temp folder. */
export const ENGINE_TMP_NAMES = ["TMPDIR", "CLAUDE_CODE_TMPDIR"];
const within = (p: string, dir: string) => p === dir || p.startsWith(dir + path.sep);

// A resolved path to a real directory of this user, mode 0700, neither inside nor around the worktree or its gitdir.
function checkPrivateTmp(tmp: string, apart: string[]): void {
  const st = fs.lstatSync(tmp);
  if (real(tmp) !== tmp || !st.isDirectory() || st.uid !== process.getuid!() || (st.mode & 0o777) !== 0o700) throw new Error(`not a private temp folder: ${tmp}`);
  for (const a of apart.map(real)) if (within(tmp, a) || within(a, tmp)) throw new Error(`the temp folder ${tmp} overlaps ${a}`);
}

/** The tree's environment: `env` with both temp names set to `tmp`, whatever `env` carried, once `tmp` passes the checks. */
export function privateTmpEnv(env: Record<string, string>, tmp: string, apart: string[]): Record<string, string> {
  checkPrivateTmp(tmp, apart);
  return { ...env, TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp };
}

/** Removes the folder after every launch of the attempt is confirmed gone (cleanupTree results), with the same checks. */
export function removePrivateTmp(tmp: string, apart: string[], gone: { complete: boolean }[]): void {
  if (!gone.length || !gone.every((g) => g.complete)) throw new Error("the attempt's processes are not confirmed gone");
  checkPrivateTmp(tmp, apart);
  fs.rmSync(tmp, { recursive: true });
}
