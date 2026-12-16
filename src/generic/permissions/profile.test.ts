import { afterAll, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import dgram from "node:dgram";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateProfile, privateTmpEnv, removePrivateTmp } from "./profile";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-generic-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const mk = (n: string, mode = 0o700) => { const d = path.join(root, n); fs.mkdirSync(d, { recursive: true }); fs.chmodSync(d, mode); return d; };
const worktree = mk("worktree"), gitdir = mk("repo/.git"), apart = [worktree, gitdir];

// Decision 2: the engine alone sets both names, to a checked private folder outside git.
it("sets TMPDIR and CLAUDE_CODE_TMPDIR to the private folder over what the task supplied", () => {
  const tmp = mk("tmp-ok");
  expect(privateTmpEnv({ PATH: "/usr/bin", TMPDIR: "/tmp", CLAUDE_CODE_TMPDIR: "/tmp/x" }, tmp, apart)).toEqual({ PATH: "/usr/bin", TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp });
});

it.each<[string, () => string]>([
  ["a symlink", () => { const l = path.join(root, "link"); fs.symlinkSync(mk("target"), l); return l; }],
  ["under a symlinked parent", () => { mk("real/tmp"); const l = path.join(root, "parent-link"); fs.symlinkSync(path.join(root, "real"), l); return path.join(l, "tmp"); }],
  ["a file", () => { const f = path.join(root, "file"); fs.writeFileSync(f, ""); fs.chmodSync(f, 0o700); return f; }],
  ["open to the group or others", () => mk("open", 0o750)],
  ["owned by another user", () => "/private/var/audit"],
  ["missing", () => path.join(root, "missing")],
  ["inside the worktree", () => mk("worktree/tmp")],
  ["inside the gitdir", () => mk("repo/.git/tmp")],
  ["around the worktree", () => root],
  ["the worktree itself", () => worktree],
])("refuses a temp folder that is %s", (_, make) => {
  expect(() => privateTmpEnv({}, make(), apart)).toThrow();
});

it("removes the folder only once every launch of the attempt is confirmed gone", () => {
  const tmp = mk("tmp-rm");
  fs.writeFileSync(path.join(tmp, "f"), "x");
  expect(() => removePrivateTmp(tmp, apart, [])).toThrow(/gone/);
  expect(() => removePrivateTmp(tmp, apart, [{ complete: true }, { complete: false }])).toThrow(/gone/);
  expect(fs.existsSync(path.join(tmp, "f"))).toBe(true);
  removePrivateTmp(tmp, apart, [{ complete: true }, { complete: true }]);
  expect(fs.existsSync(tmp)).toBe(false);
});

it("refuses to remove a folder that was swapped for a symlink", () => {
  const tmp = mk("tmp-swap"), victim = mk("victim");
  fs.writeFileSync(path.join(victim, "keep"), "x");
  fs.rmSync(tmp, { recursive: true });
  fs.symlinkSync(victim, tmp);
  expect(() => removePrivateTmp(tmp, apart, [{ complete: true }])).toThrow();
  expect(fs.existsSync(path.join(victim, "keep"))).toBe(true);
});

// Decision 4: the one loopback port is reachable over TCP on IPv4 only; no UDP and no IPv6 on it.
it("opens the loopback port to IPv4 TCP alone", async () => {
  expect(generateProfile({ read: [], write: [], loopbackPorts: [5000], marker: "m" })).toContain('(allow network-outbound (remote tcp4 "localhost:5000"))');
  expect(generateProfile({ read: [], write: [], loopbackPorts: [5000], marker: "m" })).not.toContain("remote ip");
  const tcp = net.createServer((c) => c.end());
  await new Promise<void>((r) => tcp.listen(0, "127.0.0.1", r));
  const port = (tcp.address() as net.AddressInfo).port, udp = dgram.createSocket("udp4");
  let datagrams = 0;
  udp.on("message", () => datagrams++);
  await new Promise<void>((r) => udp.bind(port, "127.0.0.1", r));
  const sb = path.join(root, "net.sb"), work = mk("net-work");
  fs.writeFileSync(sb, generateProfile({ read: [], write: [work], loopbackPorts: [port], marker: "m" }));
  // perl's send binds implicitly, as a raw sendto does; node's dgram binds explicitly first, which the profile already denies.
  const pl = `use Socket; my $a = pack_sockaddr_in(${port}, inet_aton("127.0.0.1"));
socket(my $t, PF_INET, SOCK_STREAM, 0) or die; print connect($t, $a) ? "tcp ok\n" : "tcp $!\n";
socket(my $u, PF_INET, SOCK_DGRAM, 0) or die; print defined(send($u, "x", 0, $a)) ? "udp ok\n" : "udp $!\n";`;
  try {
    const got = execFileSync("/usr/bin/sandbox-exec", ["-f", sb, "/usr/bin/perl", "-e", pl], { cwd: work, env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 20000 });
    await new Promise((r) => setTimeout(r, 200));
    expect({ got, datagrams }).toEqual({ got: "tcp ok\nudp Operation not permitted\n", datagrams: 0 });
  } finally { tcp.close(); udp.close(); }
});
