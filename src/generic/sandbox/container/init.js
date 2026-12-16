// Plain JavaScript: the image's node runs it as the container's PID 1, without a loader.
// argv[2]: config file {argv, env, cwd, credential: {salt, hash, length}, scanMs, forward?: {port, socket}, out: {stdout, stderr}}.
// argv[3]: the /proc root; "/proc" unless a test gives a fixture tree.
// Starts the forwarder, scans every process's environment before the task, while it runs and after it, then exits with
// the task's code. Prints one JSON line per scan and one for the exit: names and hit names only, never a value.
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { credentialHits } = require("../../permissions/probe-child.js");

const say = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

/** Every process under procRoot with its env names and credential hits, or unreadable. Ended processes and zombies are skipped. */
function scanProc(procRoot, credential) {
  const members = [];
  for (const d of fs.readdirSync(procRoot)) {
    if (!/^\d+$/.test(d)) continue;
    const pid = Number(d), read = (f) => fs.readFileSync(path.join(procRoot, d, f), "utf8");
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
  const c = JSON.parse(fs.readFileSync(process.argv[2], "utf8")), procRoot = process.argv[3] || "/proc";
  const scan = (phase, root) => say({ scan: phase, self: process.pid, root, members: scanProc(procRoot, c.credential) });
  let server;
  if (c.forward) {
    // With --network none, the proxy is reached through its unix socket, mounted in; the task sees 127.0.0.1:port.
    server = net.createServer((s) => {
      const u = net.connect(c.forward.socket), end = () => { s.destroy(); u.destroy(); };
      s.pipe(u).pipe(s);
      for (const x of [s, u]) x.on("error", end).on("close", end);
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(c.forward.port, "127.0.0.1", resolve));
  }
  scan("before", null);
  const fds = [c.out.stdout, c.out.stderr].map((f) => fs.openSync(f, "a", 0o600));
  // Exactly the task's env: nothing of the image's, docker's or this process's own.
  const child = spawn(c.argv[0], c.argv.slice(1), { cwd: c.cwd, env: c.env, stdio: ["ignore", ...fds] });
  for (const fd of fds) fs.closeSync(fd);
  const timer = setInterval(() => scan("during", child.pid), c.scanMs);
  const exit = await new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })).once("error", () => resolve({ code: 127, signal: null })));
  clearInterval(timer);
  scan("after", child.pid ?? null);
  server?.close();
  say({ exit });
  process.exit(exit.code ?? 128);
}

module.exports = { scanProc };
// The code only: a message could quote the config, which holds the task's env.
if (require.main === module) main().catch((e) => { say({ error: e.code || "failed" }); process.exit(125); });
