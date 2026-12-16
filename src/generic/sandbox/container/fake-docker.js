// A stand-in for the docker CLI in the container tests; never docker itself. Records each argv as a JSON line in
// $FAKE_DIR/calls.log and answers `run`, `rm -f` and `ps` like docker, keeping its "containers" in $FAKE_DIR/state.json.
// `run` runs the entrypoint on this host (the mounts are at the same paths), as a process group of its own, with a fixture
// /proc tree that holds the init process itself. $FAKE_DIR/mode.json: {run: "fail", noise: true | "long", inject: true (a line on init's stdin after the key), ps: "fail" | "stuck" (one container left once rm ran), plant: secret}.
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const dir = process.env.FAKE_DIR, args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, "calls.log"), `${JSON.stringify(args)}\n`);
// What the CLI was given, less the name macOS's own node adds to itself at startup.
fs.writeFileSync(path.join(dir, `env-${args[0]}.log`), `${Object.keys(process.env).filter((k) => k !== "__CF_USER_TEXT_ENCODING").sort().join()}\n`);
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); } catch { return d; } };
const mode = read("mode.json", {}), state = read("state.json", {});
const save = () => fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
const opt = (k) => args.flatMap((a, i) => (a === k ? [args[i + 1]] : []));

if (args[0] === "run") {
  if (mode.run === "fail") { process.stderr.write("docker: Error response from daemon: fake failure.\n"); process.exit(125); }
  if (mode.noise) process.stdout.write(mode.noise === "long" ? `${"x".repeat((1 << 20) + 1)}\n` : "Unable to find image locally\n");
  const name = opt("--name")[0], proc = path.join(dir, `proc-${name}`);
  fs.mkdirSync(proc, { recursive: true });
  if (mode.plant) {
    fs.mkdirSync(path.join(proc, "4242"));
    fs.writeFileSync(path.join(proc, "4242", "stat"), "4242 (sh) S 1");
    fs.writeFileSync(path.join(proc, "4242", "environ"), `PATH=/usr/bin\0LEAK=x${mode.plant}y\0`);
    fs.writeFileSync(path.join(proc, "4242", "cmdline"), "sh\0");
  }
  // $$ is the pid the entrypoint keeps after exec.
  const sh = 'P=$1; shift; mkdir "$P/$$"; printf "%s (node) S 1" $$ > "$P/$$/stat"; printf "PATH=/usr/bin\\000" > "$P/$$/environ"; printf "node\\000" > "$P/$$/cmdline"; exec "$@" "$P"';
  const c = spawn("/bin/sh", ["-c", sh, "sh", proc, opt("--entrypoint")[0], ...args.slice(-3)], { detached: true, stdio: [mode.inject ? "pipe" : "inherit", "inherit", "inherit"] });
  let first = true;
  if (mode.inject) process.stdin.on("data", (d) => { c.stdin.write(first ? `${d}junk\n` : d); first = false; });
  state[name] = { pid: c.pid, labels: opt("--label") };
  save();
  fs.appendFileSync(path.join(dir, "pids.log"), `${c.pid}\n`);
  c.on("exit", (code) => { const s = read("state.json", {}); delete s[name]; fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(s)); process.exit(code ?? 137); });
} else if (args[0] === "rm" && args[1] === "-f") {
  const c = state[args[2]];
  fs.writeFileSync(path.join(dir, "rm.seen"), "");
  if (!c) { process.stderr.write(`Error response from daemon: No such container: ${args[2]}\n`); process.exit(1); }
  try { process.kill(-c.pid, "SIGKILL"); } catch {}
  delete state[args[2]];
  save();
  process.stdout.write(`${args[2]}\n`);
} else if (args[0] === "ps") {
  if (mode.ps === "fail") { process.stderr.write("Cannot connect to the Docker daemon\n"); process.exit(1); }
  const label = opt("--filter")[0].replace(/^label=/, "");
  const ids = Object.entries(state).filter(([, c]) => c.labels.includes(label)).map(([n]) => n);
  process.stdout.write([...ids, ...(mode.ps === "stuck" && fs.existsSync(path.join(dir, "rm.seen")) ? ["deadbeef"] : [])].map((s) => `${s}\n`).join(""));
} else process.exit(2);
