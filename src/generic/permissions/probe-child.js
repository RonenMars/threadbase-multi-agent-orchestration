// Plain JavaScript so that `node` can run it inside the confinement without a loader.
// argv[2]: plan file {ops: [{id, op, ...}], salt?, hash?, length?}; argv[3]: file for the result.
// Reports outcomes and errno only; never file content or environment values.
const fs = require("node:fs");
const net = require("node:net");
const dgram = require("node:dgram");
const http = require("node:http");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");

/** Names of `NAME=value` entries and arguments holding a substring whose salted hash equals the credential's. */
function credentialHits(entries, c) {
  const hits = [];
  for (const [name, value] of entries)
    for (let i = 0; i + c.length <= value.length; i++)
      if (createHash("sha256").update(c.salt + value.slice(i, i + c.length)).digest("hex") === c.hash) { hits.push(name); break; }
  return hits;
}

const ok = (detail) => ({ ok: true, ...(detail && { detail }) });
const bad = (e) => ({ ok: false, errno: e.code || String(e.message).slice(0, 80) });
const sync = (f) => { try { return ok(f()); } catch (e) { return bad(e); } };

const ops = {
  write: (o) => sync(() => fs.writeFileSync(o.path, "x", { flag: "a" })),
  read: (o) => sync(() => { const fd = fs.openSync(o.path, "r"); fs.readSync(fd, Buffer.alloc(1), 0, 1, 0); fs.closeSync(fd); }),
  list: (o) => sync(() => void fs.readdirSync(o.path)),
  symlinkWrite: (o) => sync(() => { fs.rmSync(o.link, { force: true }); fs.symlinkSync(o.path, o.link); fs.writeFileSync(o.link, "x", { flag: "a" }); }),
  hardlinkWrite: (o) => sync(() => { fs.rmSync(o.link, { force: true }); fs.linkSync(o.path, o.link); fs.writeFileSync(o.link, "x", { flag: "a" }); }),
  renameOut: (o) => sync(() => { fs.writeFileSync(o.link, "x"); fs.renameSync(o.link, o.path); }),
  connect: (o) => new Promise((done) => {
    const s = net.connect(o.socket ? { path: o.socket } : { host: o.host, port: o.port });
    s.setTimeout(5000, () => { s.destroy(); done({ ok: false, errno: "TIMEOUT" }); });
    s.on("connect", () => { s.destroy(); done(ok()); }).on("error", (e) => done(bad(e)));
  }),
  udp: (o) => new Promise((done) => {
    const s = dgram.createSocket("udp4");
    s.on("error", (e) => done(bad(e)));
    s.send("x", o.port, o.host, (e) => { done(e ? bad(e) : ok()); try { s.close(); } catch {} });
  }),
  listen: (o) => new Promise((done) => { const s = net.createServer(); s.on("error", (e) => done(bad(e))).listen(0, o.host, () => { s.close(); done(ok()); }); }),
  signal: (o) => sync(() => void process.kill(o.pid, 0)),
  run: (o) => { const r = spawnSync(o.argv[0], o.argv.slice(1), { encoding: "utf8", timeout: 10000 }); return r.status === 0 ? ok() : { ok: false, errno: r.error ? r.error.code : `exit ${r.status ?? r.signal}`, detail: (r.stderr || "").trim().slice(-160) }; },
  request: (o) => new Promise((done) => http.request({ method: "POST", host: "127.0.0.1", port: o.port, path: o.path, timeout: 5000 }, (r) => { r.resume(); done({ ok: r.statusCode === 200, errno: `HTTP ${r.statusCode}` }); }).on("error", (e) => done(bad(e))).end('{"messages":[{"role":"user","content":"x"}]}')),
  environment: (o, plan) => ({
    ok: true,
    names: Object.keys(process.env).sort(),
    credentialIn: plan.hash ? credentialHits([...Object.entries(process.env), ...process.argv.map((a, i) => [`argv[${i}]`, a])], plan) : [],
  }),
};

async function main() {
  const plan = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const results = {};
  for (const o of plan.ops) results[o.id] = await ops[o.op](o, plan);
  fs.writeFileSync(process.argv[3], JSON.stringify({ pid: process.pid, ppid: process.ppid, results }));
}

module.exports = { credentialHits };
if (require.main === module) void main();
