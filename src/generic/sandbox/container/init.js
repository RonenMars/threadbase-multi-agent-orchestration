// Plain JavaScript: the image's node runs it as the container's PID 1, without a loader.
// argv[2]: config file {argv, env, cwd, credential: {salt, hash, length}, scanMs, forward?: {port}, channel: CHANNEL, out: {stdout, stderr}}.
// argv[3]: the task's `uid:gid`, never 0 (container.ts refuses it).
// argv[4]: the /proc root; "/proc" unless a test gives a fixture tree.
// stdin's first line is the channel key, read before the task exists; then stdin and stdout carry the channel: sealed frames,
// the host's in, init's out. Init serves 127.0.0.1:port to the task and tunnels each connection over the channel; it scans
// every process's environment before the task, while it runs and after it, then exits with the task's code. Its reports
// (one per scan, one for the exit) carry names and hit names only, never a value.
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { credentialHits } = require("../../permissions/probe-child.js");

// A frame is `<hmac> <json>`: HMAC-SHA256 over the direction ("h" host to init, "i" init to host), the frame's number in
// that direction and the JSON. Without the key nothing is forged; a dropped, replayed or reordered frame fails to open.
const mac = (key, dir, seq, json) => crypto.createHmac("sha256", key).update(`${dir}${seq} ${json}`).digest();
const seal = (key, dir, seq, o) => { const json = JSON.stringify(o); return `${mac(key, dir, seq, json).toString("hex")} ${json}\n`; };
function unseal(key, dir, seq, line) {
  const got = Buffer.from(line.slice(0, 64), "hex"), json = line.slice(65);
  return line[64] === " " && got.length === 32 && crypto.timingSafeEqual(got, mac(key, dir, seq, json)) ? JSON.parse(json) : null;
}

/**
 * One end of the channel: reads `theirs` frames from r, writes `mine` frames to w, and carries the connections in conns.
 * on.open makes the socket for a peer's open frame (none: refused), up to maxConns at once; on.frame takes every other
 * frame; on.bad hears of each line that does not open as the next frame (skipped) and of a line over maxLine, which ends
 * the reading. Data for a connection whose peer stops reading past maxBuffered closes it.
 */
function channel(key, mine, theirs, r, w, limits, on) {
  let sent = 0, next = 0, paused = false, rest = "", dead = false;
  const conns = new Map();
  // ponytail: one pause for every connection while the channel's writer is full (head-of-line), per connection if it matters.
  const send = (f, done) => {
    if (w.write(seal(key, mine, sent++, f), done) || paused) return;
    paused = true;
    for (const s of conns.values()) s.pause();
    w.once("drain", () => { paused = false; for (const s of conns.values()) s.resume(); });
  };
  const add = (c, s) => {
    conns.set(c, s);
    s.on("data", (d) => { for (let i = 0; i < d.length; i += limits.chunk) send({ t: "d", c, d: d.subarray(i, i + limits.chunk).toString("base64") }); })
      .on("error", () => {}) // the close that follows sends the close frame
      .on("close", () => { if (conns.delete(c)) send({ t: "c", c }); });
  };
  const frame = (f) => {
    const s = conns.get(f.c);
    if (f.t === "c") { if (conns.delete(f.c)) s.end(); }
    else if (f.t === "d") { if (s) { s.write(Buffer.from(f.d, "base64")); if (s.writableLength > limits.maxBuffered) s.destroy(); } }
    else if (f.t === "o") { const o = conns.size < limits.maxConns && on.open?.(); if (o) add(f.c, o); else send({ t: "c", c: f.c }); }
    else on.frame(f);
  };
  r.setEncoding("utf8");
  r.on("data", (d) => {
    if (dead) return;
    const lines = (rest + d).split("\n");
    rest = lines.pop();
    if ([rest, ...lines].some((l) => l.length > limits.maxLine)) { dead = true; return on.bad(); }
    for (const l of lines) { const f = unseal(key, theirs, next, l); if (f) { next++; frame(f); } else on.bad(); }
  });
  return { send, add, conns, close: () => { for (const s of conns.values()) s.destroy(); conns.clear(); } };
}

/** The key line, read a byte at a time so nothing after it is consumed here. */
function readKey() {
  const b = Buffer.alloc(1);
  let hex = "";
  while (hex.length <= 64 && fs.readSync(0, b) === 1 && b[0] !== 10) hex += String.fromCharCode(b[0]);
  if (!/^[0-9a-f]{64}$/.test(hex)) throw Object.assign(new Error("no channel key"), { code: "ENOKEY" });
  return Buffer.from(hex, "hex");
}

/**
 * Every process under procRoot with its env names and credential hits, or unreadable. Ended processes and zombies are skipped.
 * own(read) reads this process's own entry: init's /proc files are root's, as it is not dumpable.
 */
function scanProc(procRoot, credential, own = (r) => r()) {
  const members = [];
  for (const d of fs.readdirSync(procRoot)) {
    if (!/^\d+$/.test(d)) continue;
    const pid = Number(d), read = (f) => (pid === process.pid ? own : (r) => r())(() => fs.readFileSync(path.join(procRoot, d, f), "utf8"));
    try {
      // The state follows the last ")": the command name may hold spaces and parentheses.
      const stat = read("stat");
      if (stat[stat.lastIndexOf(")") + 2] === "Z") continue;
      const env = read("environ").split("\0").filter(Boolean), args = read("cmdline").split("\0").filter(Boolean);
      // An empty environment is unreadable, not clean (fail closed).
      if (!env.length) { members.push({ pid, unreadable: true }); continue; }
      const entries = env.map((e) => [e.slice(0, Math.max(e.indexOf("="), 0)), e.slice(e.indexOf("=") + 1)]);
      members.push({ pid, names: entries.map(([n]) => n), credentialIn: credentialHits([...entries, ...args.map((a, i) => [`argv[${i}]`, a])], credential) });
    } catch (e) {
      if (e.code !== "ENOENT" && e.code !== "ESRCH") members.push({ pid, unreadable: true });
    }
  }
  return members;
}

async function main() {
  // The container starts init as root with SETUID and SETGID only. Init keeps root as its real and saved uid (a task with its
  // real uid could signal it, and SIGUSR1 opens node's inspector) and works as the task's uid and gid: no effective capability,
  // the host's 0600 config and the task's /proc files readable, and not dumpable, so the task cannot open init's /proc files.
  // It is root again only to spawn the task (setting all of the task's ids needs the capabilities) and to read its own entry.
  // ponytail: node has no capset, so SETUID and SETGID stay in init's permitted set; a native helper could drop them.
  const [uid, gid] = process.argv[3].split(":").map(Number), root = process.getuid() === 0;
  const asRoot = (f) => { if (root) process.seteuid(0); try { return f(); } finally { process.seteuid(uid); } };
  if (root) { process.setgroups([]); process.setegid(gid); }
  process.seteuid(uid);
  const c = JSON.parse(fs.readFileSync(process.argv[2], "utf8")), procRoot = process.argv[4] || "/proc";
  let bad = false, n = 0;
  const ch = channel(readKey(), "i", "h", process.stdin, process.stdout, c.channel, { frame: () => {}, bad: () => {
    if (!bad) { bad = true; ch.send({ problem: "init: input that is not the host's" }); }
  } });
  const scan = (phase, root) => ch.send({ scan: phase, self: process.pid, root, members: scanProc(procRoot, c.credential, asRoot) });
  let server;
  if (c.forward) {
    // With --network none, the task's 127.0.0.1:port is tunnelled to the host, which connects each connection on to the proxy.
    // The host bounds the connections: past maxConns it answers the open frame with a close.
    server = net.createServer((s) => {
      ch.send({ t: "o", c: n });
      ch.add(n++, s);
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(c.forward.port, "127.0.0.1", resolve));
  }
  scan("before", null);
  const fds = [c.out.stdout, c.out.stderr].map((f) => fs.openSync(f, "a", 0o600));
  // Exactly the task's env: nothing of the image's, docker's or this process's own. The cwd is entered here, as the task's uid:
  // the child changes to a cwd option while still root, without the capability to read a 0700 dir.
  process.chdir(c.cwd);
  const child = asRoot(() => spawn(c.argv[0], c.argv.slice(1), { env: c.env, uid, gid, stdio: ["ignore", ...fds] }));
  for (const fd of fds) fs.closeSync(fd);
  const timer = setInterval(() => scan("during", child.pid), c.scanMs);
  const exit = await new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })).once("error", () => resolve({ code: 127, signal: null })));
  clearInterval(timer);
  scan("after", child.pid ?? null);
  server?.close();
  ch.send({ exit }, () => process.exit(exit.code ?? 128));
}

module.exports = { scanProc, seal, unseal, channel };
// The code only, on stderr (the docker CLI's, kept in the record): a message could quote the config, which holds the task's env.
if (require.main === module) main().catch((e) => { process.stderr.write(`${JSON.stringify({ error: e.code || "failed" })}\n`); process.exit(125); });
