import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONTRACT_DIR, validateArtifactRef, validateRunManifest } from "../contract/validate";
import { scanBytes, SCANNER_VERSION, type ScanLimits } from "./scan";
import { ArtifactError, ArtifactStore, writeRunManifest, type CommitMeta } from "./store";

// ---- archive builders (test only; written here so the scanner is checked against bytes we control) ----
type TarEntry = { name: string; data?: Buffer | string; type?: string; linkname?: string; prefix?: string };
function tarHeader(name: string, size: number, type: string, linkname = "", prefix = ""): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(size.toString(8).padStart(11, "0") + "\0", 124);
  h.write("00000000000\0", 136);
  h.write("        ", 148);
  h.write(type, 156);
  h.write(linkname, 157, 100, "utf8");
  h.write("ustar\0", 257);
  h.write("00", 263);
  h.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return h;
}
function tar(entries: TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? "");
    parts.push(tarHeader(e.name, data.length, e.type ?? "0", e.linkname, e.prefix), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}
const pax = (records: Record<string, string>): string =>
  Object.entries(records).map(([k, v]) => {
    const body = ` ${k}=${v}\n`;
    let n = body.length + 1;
    while (String(n).length + body.length !== n) n++;
    return `${n}${body}`;
  }).join("");

type ZipEntry = {
  name: string; data: Buffer | string; method?: number; declaredSize?: number; flags?: number;
  localName?: string; descriptor?: boolean; unixMode?: number;
};
function zip(entries: ZipEntry[], gap = 0, lead = 0): Buffer {
  const locals: Buffer[] = [Buffer.alloc(lead)];
  const central: Buffer[] = [];
  let offset = lead;
  for (const e of entries) {
    const raw = Buffer.from(e.data);
    const method = e.method ?? 8;
    const body = method === 8 ? deflateRawSync(raw) : raw;
    const name = Buffer.from(e.name);
    const lname = Buffer.from(e.localName ?? e.name);
    const flags = (e.flags ?? 0) | (e.descriptor ? 8 : 0);
    const desc = Buffer.alloc(e.descriptor ? 16 : 0);
    if (e.descriptor) { desc.writeUInt32LE(0x08074b50, 0); desc.writeUInt32LE(crc32(raw), 4); desc.writeUInt32LE(body.length, 8); desc.writeUInt32LE(raw.length, 12); }
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6);
    lh.writeUInt16LE(method, 8); lh.writeUInt32LE(crc32(raw), 14); lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(e.declaredSize ?? raw.length, 22); lh.writeUInt16LE(lname.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(e.unixMode ? 0x0314 : 20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flags, 8);
    ch.writeUInt32LE(((e.unixMode ?? 0) << 16) >>> 0, 38);
    ch.writeUInt16LE(method, 10); ch.writeUInt32LE(crc32(raw), 16); ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(e.declaredSize ?? raw.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, lname, body, desc, Buffer.alloc(gap));
    central.push(ch, name);
    offset += 30 + lname.length + body.length + desc.length + gap;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const SECRET = "sk-test-0123456789abcdefSECRET";
const LIMITS: ScanLimits = { maxDepth: 4, maxMembers: 100, maxDecompressedBytes: 1 << 20 };
const reason = (f: () => unknown): string => {
  try { f(); } catch (e: any) { return e.reason ?? `no reason: ${e.message}`; }
  return "accepted";
};

// ---- the scanner (export scan, also run on commit) ----
describe("archive scan", () => {
  const scan = (b: Buffer, limits = LIMITS) => reason(() => scanBytes(b, [SECRET], limits));

  it("accepts a clean nested archive and counts every member", () => {
    const inner = gzipSync(tar([{ name: "a.txt", data: "hello" }, { name: "dir/", type: "5" }]));
    const outer = zip([{ name: "site.tar.gz", data: inner }, { name: "b.txt", data: "world", method: 0 }]);
    expect(scanBytes(outer, [SECRET], LIMITS)).toEqual({ members: 5 });
  });
  it("finds a secret in a plain file", () => expect(scan(Buffer.from(`x=${SECRET}`))).toBe("secret"));
  it("finds a secret inside a tar.gz nested in a tar", () => {
    const inner = gzipSync(tar([{ name: "deep/.env", data: `KEY=${SECRET}` }]));
    expect(scan(tar([{ name: "ok.txt", data: "ok" }, { name: "inner.tgz", data: inner }]))).toBe("secret");
  });
  it("finds a secret inside a deflated zip member", () => {
    expect(scan(zip([{ name: "a.txt", data: "a" }, { name: "b.txt", data: `pre ${SECRET} post` }]))).toBe("secret");
  });
  it("finds a secret inside a zip inside a gzip", () => {
    expect(scan(gzipSync(zip([{ name: "c.txt", data: SECRET }])))).toBe("secret");
  });
  it("ignores an empty secret value", () => expect(reason(() => scanBytes(Buffer.from("abc"), [""], LIMITS))).toBe("accepted"));
  it("refuses a gzip bomb", () => expect(scan(gzipSync(Buffer.alloc(8 << 20)))).toBe("limit"));
  it("refuses a zip member that inflates past its declared size", () => {
    expect(scan(zip([{ name: "z", data: Buffer.alloc(200_000), declaredSize: 10 }]))).toBe("unreadable");
  });
  it("refuses a zip member declared larger than the budget", () => {
    expect(scan(zip([{ name: "z", data: Buffer.alloc(4 << 20) }]))).toBe("limit");
  });
  it("refuses an unsupported format as unreadable even where the depth bound is reached", () => {
    expect(scan(Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 1]), { ...LIMITS, maxDepth: 0 })).toBe("unreadable");
  });
  it("uses a pax path in place of the ustar name", () => {
    expect(scan(tar([{ name: "p", type: "x", data: pax({ path: "long/name" }) }, { name: "", data: "x" }]))).toBe("accepted");
  });
  it("refuses a gzip that inflates once the budget is spent", () => {
    const t = tar([{ name: "a.gz", data: gzipSync(Buffer.alloc(10)) }, { name: "b.gz", data: gzipSync(Buffer.alloc(1)) }]);
    expect(scan(t, { ...LIMITS, maxDecompressedBytes: 10 })).toBe("limit");
    expect(scan(t, { ...LIMITS, maxDecompressedBytes: 11 })).toBe("accepted");
  });
  it("reads archives nested up to the depth bound and refuses one level more", () => {
    const nest = (n: number) => { let b: Buffer = Buffer.from("x"); for (let i = 0; i < n; i++) b = gzipSync(b); return b; };
    expect(scan(nest(4))).toBe("accepted");
    expect(scan(nest(5))).toBe("limit");
  });
  it("accepts members up to the bound and refuses one more", () => {
    const many = (n: number) => tar(Array.from({ length: n }, (_, i) => ({ name: `f${i}`, data: "x" })));
    expect(scan(many(100))).toBe("accepted");
    expect(scan(many(101))).toBe("limit");
  });
  it("counts inflated bytes across members against one budget", () => {
    const part = gzipSync(Buffer.alloc(700_000));
    expect(scan(tar([{ name: "a.gz", data: part }]))).toBe("accepted");
    expect(scan(tar([{ name: "a.gz", data: part }, { name: "b.gz", data: part }]))).toBe("limit");
    const zpart = { data: Buffer.alloc(700_000) };
    expect(scan(zip([{ name: "a", ...zpart }, { name: "b", ...zpart }]))).toBe("limit");
  });
  it("refuses a zip member whose declared size alone is over the budget", () => {
    expect(scan(zip([{ name: "z", data: "x", declaredSize: 2 ** 31 }]))).toBe("limit");
  });
  it("accepts a zip member followed by a data descriptor", () => {
    expect(scan(zip([{ name: "a", data: "hello", descriptor: true }, { name: "b", data: "x" }]))).toBe("accepted");
  });
  it.each([
    ["tar ..", () => tar([{ name: "../evil", data: "x" }])],
    ["tar absolute", () => tar([{ name: "/etc/evil", data: "x" }])],
    ["tar inner ..", () => tar([{ name: "a/../../evil", data: "x" }])],
    ["tar backslash", () => tar([{ name: "..\\evil", data: "x" }])],
    ["pax path override", () => tar([{ name: "PaxHeader", type: "x", data: pax({ path: "../evil" }) }, { name: "ok", data: "x" }])],
    ["gnu long name", () => tar([{ name: "././@LongLink", type: "L", data: "../evil\0" }, { name: "ok", data: "x" }])],
    ["zip ..", () => zip([{ name: "../evil", data: "x" }])],
    ["zip absolute", () => zip([{ name: "/evil", data: "x" }])],
    ["zip drive letter", () => zip([{ name: "C:evil", data: "x" }])],
    ["zip NUL in name", () => zip([{ name: "ok\0evil", data: "x" }])],
    ["ustar prefix", () => tar([{ name: "evil", prefix: "..", data: "x" }])],
    ["global pax path", () => tar([{ name: "g", type: "g", data: pax({ path: "../evil" }) }, { name: "ok", data: "x" }])],
    ["pax path applies to one member only", () =>
      tar([{ name: "p", type: "x", data: pax({ path: "fine" }) }, { name: "ok", data: "x" }, { name: "../evil", data: "x" }])],
  ])("refuses a traversal name: %s", (_n, build) => expect(scan(build())).toBe("traversal"));
  it.each([
    ["symlink", "2"], ["hard link", "1"], ["char device", "3"], ["fifo", "6"],
  ])("refuses a tar %s member", (_n, type) => {
    expect(scan(tar([{ name: "l", type, linkname: "/etc/passwd" }]))).toBe("unreadable");
  });
  it.each([
    ["corrupt gzip", () => Buffer.concat([gzipSync(Buffer.from("hello")).subarray(0, 12), Buffer.alloc(8)])],
    ["tar with a bad checksum", () => { const t = tar([{ name: "a", data: "x" }]); t[0] ^= 1; return t; }],
    ["truncated tar", () => tar([{ name: "a", data: "x".repeat(2000) }]).subarray(0, 1024)],
    ["data after the tar end", () => Buffer.concat([tar([{ name: "a", data: "x" }]), gzipSync(Buffer.from("hidden"))])],
    ["encrypted zip", () => zip([{ name: "a", data: "x", flags: 1 }])],
    ["zip with bytes hidden between members", () => zip([{ name: "a", data: "x" }, { name: "b", data: "y" }], 7)],
    ["zip member with a bad crc", () => { const z = zip([{ name: "a", data: "hello", method: 0 }]); z[31] ^= 1; return z; }],
    ["zip with bytes hidden after its only member", () => zip([{ name: "a", data: "x" }], 7)],
    ["zip local and central names differ", () => zip([{ name: "a", localName: "b", data: "x" }])],
    ["zip stored member whose sizes differ", () => zip([{ name: "a", data: "hello", method: 0, declaredSize: 9 }])],
    ["zip with an unknown method", () => zip([{ name: "a", data: "x", method: 12 }])],
    ["zip with bytes after its end record", () => Buffer.concat([zip([{ name: "a", data: "x" }]), Buffer.from("tail")])],
    ["zip whose end record lies about the directory size", () => { const z = zip([{ name: "a", data: "x" }]); z.writeUInt32LE(z.readUInt32LE(z.length - 10) + 1, z.length - 10); return z; }],
    ["multi-disk zip", () => { const z = zip([{ name: "a", data: "x" }]); z.writeUInt16LE(1, z.length - 18); return z; }],
    ["zip symlink member", () => zip([{ name: "l", data: "/etc/passwd", method: 0, unixMode: 0o120777 }])],
    ["pax size override", () => tar([{ name: "p", type: "x", data: pax({ size: "1" }) }, { name: "ok", data: "x" }])],
    ["tar member without a name", () => tar([{ name: "", data: "x" }])],
    ["pax record without =", () => tar([{ name: "p", type: "x", data: "4 x\n" }, { name: "ok", data: "x" }])],
    ["pax record longer than its header", () => tar([{ name: "p", type: "x", data: "99 path=a\n" }, { name: "ok", data: "x" }])],
    ["zip without an end record", () => zip([{ name: "a", data: "hello" }]).subarray(0, 40)],
    ["zip member that inflates short of its declared size", () => zip([{ name: "a", data: "hello", declaredSize: 99 }])],
    ["pax record without its newline", () => tar([{ name: "p", type: "x", data: "9 path=ab" }, { name: "ok", data: "x" }])],
    ["zip signature alone", () => Buffer.from("PK\x03\x04")],
    ["zip with bytes before its first member", () => zip([{ name: "a", data: "x" }], 0, 7)],
    ["zip with a bad central directory signature", () => { const z = zip([{ name: "a", data: "x" }]); z[z.readUInt32LE(z.length - 6)] ^= 1; return z; }],
    ["zip with bytes hidden in its central directory", () => {
      const z = zip([{ name: "a", data: "x" }]);
      const end = Buffer.from(z.subarray(z.length - 22));
      end.writeUInt32LE(end.readUInt32LE(12) + 4, 12);
      return Buffer.concat([z.subarray(0, z.length - 22), Buffer.from("junk"), end]);
    }],
    ["xz stream", () => Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 1, 2, 3])],
    ["bzip2 stream", () => Buffer.from("BZh91AY&SY-rest")],
  ])("refuses an unreadable archive: %s", (_n, build) => expect(scan(build())).toBe("unreadable"));
  it("never puts the secret in its message", () => {
    const tgz = gzipSync(tar([{ name: SECRET, data: SECRET }]));
    try { scanBytes(tgz, [SECRET], LIMITS); } catch (e: any) { expect(e.reason).toBe("secret"); expect(e.message).not.toContain(SECRET); return; }
    throw new Error("accepted");
  });
});

// ---- the store ----
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : [join(dir, n)]));

describe("artifact store", () => {
  let dir: string, ws: string, store: ArtifactStore;
  const producedBy = { runId: "run-1", taskInstanceId: "compose", reworkRound: 0, attempt: 1 };
  const meta = (o: Partial<CommitMeta> = {}): CommitMeta => ({
    idempotencyKey: "run-1/compose/0/1", outputName: "site", type: "site", mediaType: "application/x-tar",
    producedBy, maxBytes: 1 << 20, secrets: [SECRET], scanLimits: LIMITS, ...o,
  });
  const fail = (f: () => unknown): string => {
    try { f(); } catch (e) { if (e instanceof ArtifactError) return e.failureClass; throw e; }
    return "accepted";
  };
  const put = (name: string, data: Buffer | string) => { const p = join(ws, name); writeFileSync(p, data); return p; };
  const storeHas = (needle: string) => files(store.root).some((f) => readFileSync(f).includes(needle));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "e4-"));
    ws = join(dir, "ws");
    mkdirSync(ws);
    store = new ArtifactStore(join(dir, "store"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("commits a regular file content-addressed with a schema-valid ref", () => {
    const body = tar([{ name: "index.html", data: "<h1>hi</h1>" }]);
    const e = store.commitFile(put("site.tar", body), ws, meta());
    const hex = createHash("sha256").update(body).digest("hex");
    expect(e.ref).toEqual({
      artifactId: `sha256:${hex}`, type: "site", mediaType: "application/x-tar", bytes: body.length,
      visibility: "internal", redaction: "none", producedBy,
    });
    expect(validateArtifactRef(e.ref)).toEqual([]);
    expect(store.read(e.ref).equals(body)).toBe(true);
    expect(e.committedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(readdirSync(join(store.root, "tmp"))).toEqual([]);
  });
  it("re-commit with the same key returns the existing entry, not the new bytes", () => {
    const p = put("o.json", "{}");
    const first = store.commitFile(p, ws, meta({ mediaType: "application/json" }));
    writeFileSync(p, '{"changed":true}');
    const again = store.commitFile(p, ws, meta({ mediaType: "application/json" }));
    expect(again).toEqual(first);
    expect(store.list()).toEqual([first]);
  });
  it("a retried commit returns the existing entry even when the file is gone", () => {
    const p = put("o.txt", "x");
    const first = store.commitFile(p, ws, meta());
    rmSync(p);
    expect(store.commitFile(p, ws, meta())).toEqual(first);
  });
  it("a retried commitBytes returns the existing entry, not the new bytes", () => {
    const first = store.commitBytes(Buffer.from("one"), meta());
    expect(store.commitBytes(Buffer.from("two"), meta())).toEqual(first);
    expect(readdirSync(join(store.root, "blobs"))).toHaveLength(1);
  });
  it("two keys with the same bytes share one blob and list them by key", () => {
    const p = put("o.txt", "same");
    for (const k of ["k3", "k1", "k2"]) store.commitFile(p, ws, meta({ idempotencyKey: k }));
    expect(readdirSync(join(store.root, "blobs"))).toHaveLength(1);
    expect(store.list().map((e) => e.idempotencyKey)).toEqual(["k1", "k2", "k3"]);
  });
  it("a commit that loses the race to another writer returns the winner's entry", () => {
    const first = store.commitBytes(Buffer.from("one"), meta());
    const s = store as any;
    const lookup = s.lookup.bind(store);
    let calls = 0;
    s.lookup = (m: unknown) => (calls++ === 0 ? undefined : lookup(m));
    expect(store.commitBytes(Buffer.from("two"), meta())).toEqual(first);
    expect(readdirSync(join(store.root, "tmp"))).toEqual([]);
  });
  it("refuses to build a ref that fails the schema", () => {
    expect(fail(() => store.commitBytes(Buffer.from("x"), meta({ producedBy: { ...producedBy, runId: "bad run id" } })))).toBe("internal");
  });
  it("read refuses an id that is not sha256 hex", () => {
    const e = store.commitBytes(Buffer.from("x"), meta());
    expect(() => store.read({ ...e.ref, artifactId: "sha256:../index" })).toThrow(/sha256:<hex>/);
  });
  it("read refuses a blob whose bytes no longer match its id", () => {
    const e = store.commitFile(put("o.txt", "abc"), ws, meta());
    writeFileSync(join(store.root, "blobs", e.ref.artifactId.slice(7)), "abd");
    expect(() => store.read(e.ref)).toThrow(/sha256/);
  });

  it("refuses a directory", () => { mkdirSync(join(ws, "d")); expect(fail(() => store.commitFile(join(ws, "d"), ws, meta()))).toBe("output_invalid"); });
  it("refuses a symlink, even to a file inside the workspace", () => {
    put("real.txt", "x");
    symlinkSync(join(ws, "real.txt"), join(ws, "link.txt"));
    expect(fail(() => store.commitFile(join(ws, "link.txt"), ws, meta()))).toBe("output_invalid");
  });
  it("refuses a hard link", () => {
    linkSync(put("a.txt", "x"), join(ws, "b.txt"));
    expect(fail(() => store.commitFile(join(ws, "b.txt"), ws, meta()))).toBe("output_invalid");
  });
  it("refuses a fifo without blocking", () => {
    execFileSync("/usr/bin/mkfifo", [join(ws, "p")]);
    expect(fail(() => store.commitFile(join(ws, "p"), ws, meta()))).toBe("output_invalid");
  });
  it("refuses a device", () => expect(fail(() => store.commitFile("/dev/null", "/dev", meta()))).toBe("output_invalid"));
  it("refuses a path whose parent resolves outside the workspace", () => {
    const out = join(dir, "outside");
    mkdirSync(out);
    writeFileSync(join(out, "f.txt"), "x");
    symlinkSync(out, join(ws, "sub"));
    expect(fail(() => store.commitFile(join(ws, "sub", "f.txt"), ws, meta()))).toBe("output_invalid");
  });
  it("refuses a file over the size cap with limit_exceeded, and accepts one at the cap", () => {
    const p = put("big", Buffer.alloc(101, 0x61));
    expect(fail(() => store.commitFile(p, ws, meta({ maxBytes: 100 })))).toBe("limit_exceeded");
    expect(fail(() => store.commitFile(p, ws, meta({ maxBytes: 101 })))).toBe("accepted");
  });
  it("refuses bytes over the size cap on commitBytes", () => {
    expect(fail(() => store.commitBytes(Buffer.alloc(11), meta({ maxBytes: 10 })))).toBe("limit_exceeded");
  });

  it("refuses a secret value and stores nothing that holds it (§7 L84)", () => {
    let msg = "";
    try { store.commitFile(put("o.txt", `token=${SECRET}`), ws, meta()); } catch (e: any) { msg = e.message; expect(e.failureClass).toBe("output_invalid"); }
    expect(msg).not.toBe("");
    expect(msg).not.toContain(SECRET);
    expect(storeHas(SECRET)).toBe(false);
    expect(store.list()).toEqual([]);
  });
  it("refuses a secret hidden in a tar.gz nested in a tar", () => {
    const tgz = gzipSync(tar([{ name: "x/.env", data: `A=${SECRET}` }]));
    expect(fail(() => store.commitFile(put("site.tar", tar([{ name: "in.tgz", data: tgz }])), ws, meta()))).toBe("output_invalid");
    expect(store.list()).toEqual([]);
  });
  it("refuses a secret hidden in a zip", () => {
    expect(fail(() => store.commitFile(put("o.zip", zip([{ name: "k", data: SECRET }])), ws, meta()))).toBe("output_invalid");
  });
  it("refuses a bomb and a traversal name on commit", () => {
    expect(fail(() => store.commitFile(put("b.gz", gzipSync(Buffer.alloc(8 << 20))), ws, meta()))).toBe("output_invalid");
    expect(fail(() => store.commitFile(put("t.tar", tar([{ name: "../x", data: "x" }])), ws, meta()))).toBe("output_invalid");
  });

  it("validates JSON against the declared type schema", () => {
    const schema = { type: "object", required: ["lang"], properties: { lang: { type: "string" } } };
    const m = meta({ type: "locale", mediaType: "application/json", schema });
    expect(fail(() => store.commitFile(put("a.json", '{"lang":"en"}'), ws, m))).toBe("accepted");
    expect(fail(() => store.commitFile(put("b.json", '{"lang":1}'), ws, { ...m, outputName: "b" }))).toBe("output_invalid");
    expect(fail(() => store.commitFile(put("c.json", "{nope"), ws, { ...m, outputName: "c" }))).toBe("output_invalid");
  });
  it("validates built-in types with the contract validators", () => {
    const m = meta({ type: "tb.verdict/v1", mediaType: "application/json" });
    expect(fail(() => store.commitBytes(Buffer.from('{"overall":"pass"}'), m))).toBe("output_invalid");
  });

  // ---- export ----
  it("export refuses a ref the store did not commit as publishable", () => {
    const e = store.commitFile(put("o.txt", "x"), ws, meta());
    const forged = { ...e.ref, visibility: "publishable" as const };
    expect(fail(() => store.exportArtifact(forged, join(dir, "out"), [SECRET], LIMITS))).toBe("output_invalid");
    expect(existsSync(join(dir, "out"))).toBe(false);
  });
  it("export refuses an internal artifact", () => {
    const e = store.commitFile(put("o.txt", "x"), ws, meta());
    expect(fail(() => store.exportArtifact(e.ref, join(dir, "out"), [SECRET], LIMITS))).toBe("output_invalid");
    expect(existsSync(join(dir, "out"))).toBe(false);
  });
  it("export rescans with the export-time secrets and records the scanner version", () => {
    const later = "later-secret-value-42";
    const body = tar([{ name: "inner.tgz", data: gzipSync(tar([{ name: "a", data: later }])) }]);
    const e = store.commitFile(put("site.tar", body), ws, meta({ visibility: "publishable" }));
    expect(fail(() => store.exportArtifact(e.ref, join(dir, "out1"), [later], LIMITS))).toBe("output_invalid");
    expect(existsSync(join(dir, "out1"))).toBe(false);
    expect(store.exportArtifact(e.ref, join(dir, "out2"), [SECRET], LIMITS)).toEqual({ scannerVersion: SCANNER_VERSION });
    expect(readFileSync(join(dir, "out2")).equals(body)).toBe(true);
  });

  // ---- run manifest ----
  const manifestFor = (refs: { ref: unknown; committedAt: string }[], orphans: typeof refs = []) => {
    const m = JSON.parse(readFileSync(join(CONTRACT_DIR, "examples", "run-manifest.valid.json"), "utf8"));
    return { ...m, artifacts: refs, orphans };
  };
  it("writes a schema-valid manifest that lists every committed artifact", () => {
    const a = store.commitFile(put("a.txt", "a"), ws, meta({ outputName: "a" }));
    const b = store.commitFile(put("b.txt", "b"), ws, meta({ outputName: "b", producedBy: { ...producedBy, attempt: 2 } }));
    const file = join(dir, "manifest.json");
    const m = manifestFor([{ ref: b.ref, committedAt: b.committedAt }], [{ ref: a.ref, committedAt: a.committedAt }]);
    writeRunManifest(store, file, m);
    const back = JSON.parse(readFileSync(file, "utf8"));
    expect(back).toEqual(m);
    expect(validateRunManifest(back)).toEqual([]);
    expect(readdirSync(dir).filter((n) => n.startsWith("manifest.json."))).toEqual([]);
  });
  it("refuses a manifest that leaves out a committed artifact", () => {
    store.commitFile(put("a.txt", "a"), ws, meta({ outputName: "a" }));
    const file = join(dir, "manifest.json");
    expect(() => writeRunManifest(store, file, manifestFor([]))).toThrow(/not listed/);
    expect(existsSync(file)).toBe(false);
  });
  it("refuses a manifest that fails the schema", () => {
    const file = join(dir, "manifest.json");
    expect(() => writeRunManifest(store, file, { ...manifestFor([]), cleanup: "incomplete" })).toThrow(/run-manifest/);
    expect(existsSync(file)).toBe(false);
  });
});
