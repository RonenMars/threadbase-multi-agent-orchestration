// Secret and archive scan (contract §7 L84-L85, ADR-012 (2)). Runs on commit and again on export. It looks for each
// listed secret value in the raw bytes and, recursively, in every member of a gzip, tar or zip archive, bounded in
// depth, member count and inflated bytes. Anything it cannot read fully fails closed. Messages name members by
// index only, never by name or content, so a refusal never repeats a secret.
import { crc32, gunzipSync, inflateRawSync } from "node:zlib";

export const SCANNER_VERSION = "tb-archive-scan/1";

export interface ScanLimits {
  /** Archive nesting levels read; an archive found at this depth is refused. */
  maxDepth: number;
  /** Members (tar/zip entries and gzip streams) across the whole tree. */
  maxMembers: number;
  /** Bytes produced by decompression across the whole tree. */
  maxDecompressedBytes: number;
}
export const DEFAULT_SCAN_LIMITS: ScanLimits = { maxDepth: 4, maxMembers: 10_000, maxDecompressedBytes: 256 * 2 ** 20 };

export type ScanReason = "secret" | "unreadable" | "limit" | "traversal";
export class ScanRefused extends Error {
  constructor(readonly reason: ScanReason, message: string) {
    super(message);
    this.name = "ScanRefused";
  }
}

// Formats the contract does not name are refused as unreadable rather than passed as opaque bytes.
const UNSUPPORTED: Buffer[] = [
  Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]), // xz
  Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), // zstd
  Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), // 7z
  Buffer.from("Rar!\x1a\x07", "latin1"),
];
const BZIP2 = /^BZh[1-9]1AY&SY/;

export function scanBytes(input: Buffer, secrets: readonly string[], limits: ScanLimits = DEFAULT_SCAN_LIMITS): { members: number } {
  const needles = secrets.filter((s) => s.length > 0).map((s) => Buffer.from(s, "utf8"));
  let members = 0;
  let inflated = 0;
  const refuse = (reason: ScanReason, at: string, what: string) => new ScanRefused(reason, `${at}: ${what}`);
  const member = (at: string) => {
    if (++members > limits.maxMembers) throw refuse("limit", at, `more than ${limits.maxMembers} archive members`);
  };
  const account = (at: string, n: number) => {
    inflated += n;
    if (inflated > limits.maxDecompressedBytes) throw refuse("limit", at, `inflates past ${limits.maxDecompressedBytes} bytes`);
  };

  const walk = (b: Buffer, depth: number, at: string): void => {
    needles.forEach((n, i) => {
      if (b.includes(n)) throw refuse("secret", at, `matches listed secret #${i}`);
    });
    const kind = sniff(b);
    if (kind === undefined) return;
    if (kind === "unsupported") throw refuse("unreadable", at, "archive format the scanner cannot read");
    if (depth >= limits.maxDepth) throw refuse("limit", at, `archive nested deeper than ${limits.maxDepth}`);
    if (kind === "gzip") {
      const left = limits.maxDecompressedBytes - inflated;
      let out: Buffer;
      try {
        out = gunzipSync(b, { maxOutputLength: Math.max(1, left) });
      } catch (e: any) {
        throw e?.code === "ERR_BUFFER_TOO_LARGE" ? refuse("limit", at, `inflates past ${limits.maxDecompressedBytes} bytes`) : refuse("unreadable", at, "corrupt gzip");
      }
      account(at, out.length);
      member(at);
      return walk(out, depth + 1, `${at}/gz`);
    }
    const left = () => limits.maxDecompressedBytes - inflated;
    const list = kind === "tar" ? tarMembers(b, at) : zipMembers(b, at, left, account);
    list.forEach((m, i) => {
      member(`${at}/${i}`);
      checkName(m.name, `${at}/${i}`);
      if (m.data) walk(m.data, depth + 1, `${at}/${i}`);
    });
  };
  walk(input, 0, "$");
  return { members };
}

function sniff(b: Buffer): "gzip" | "tar" | "zip" | "unsupported" | undefined {
  if (b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b) return "gzip";
  // A ustar magic with a bad checksum is still a tar: tarMembers refuses it rather than passing it as opaque bytes.
  if (isTarHeader(b) || (b.length >= 512 && b.toString("latin1", 257, 262) === "ustar")) return "tar";
  if (b.length >= 4 && (b.readUInt32LE(0) === 0x04034b50 || findEocd(b) >= 0)) return "zip";
  if (UNSUPPORTED.some((m) => b.subarray(0, m.length).equals(m)) || BZIP2.test(b.subarray(0, 10).toString("latin1"))) return "unsupported";
  return undefined;
}

function checkName(name: string, at: string): void {
  if (name === "") throw new ScanRefused("unreadable", `${at}: member without a name`);
  if (name.startsWith("/") || name.includes("\\") || name.includes("\0") || /^[A-Za-z]:/.test(name) || name.split("/").includes("..")) {
    throw new ScanRefused("traversal", `${at}: member name escapes the archive root`);
  }
}

interface Member { name: string; data?: Buffer }

// ---- tar (POSIX ustar, pax and GNU long names) ----
function isTarHeader(b: Buffer): boolean {
  if (b.length < 512 || b.subarray(0, 512).every((x) => x === 0)) return false;
  const stored = parseInt(b.toString("latin1", 148, 156).replace(/[\0 ]+$/, "").trim(), 8);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : b[i];
  return stored === sum;
}

function tarMembers(b: Buffer, at: string): Member[] {
  const bad = (what: string) => new ScanRefused("unreadable", `${at}: ${what}`);
  const out: Member[] = [];
  let off = 0;
  let longName: string | undefined;
  let paxPath: string | undefined;
  for (;;) {
    if (off + 512 > b.length) throw bad("tar truncated");
    const h = b.subarray(off, off + 512);
    if (h.every((x) => x === 0)) {
      if (!b.subarray(off).every((x) => x === 0)) throw bad("bytes after the tar end");
      return out;
    }
    if (!isTarHeader(h)) throw bad("tar header checksum");
    const size = parseInt(h.toString("latin1", 124, 136).replace(/[\0 ]+$/, "").trim() || "0", 8);
    if (!Number.isSafeInteger(size)) throw bad("tar size field");
    const start = off + 512;
    const data = b.subarray(start, start + size);
    off = start + Math.ceil(size / 512) * 512;
    const type = h[156] === 0 ? "0" : String.fromCharCode(h[156]);
    if (type === "x" || type === "g") {
      const rec = paxRecords(data, bad);
      if ("size" in rec) throw bad("pax size override");
      if (rec.path !== undefined) checkName(rec.path, at);
      if (type === "x") paxPath = rec.path;
      continue;
    }
    if (type === "L") {
      longName = data.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    if (type !== "0" && type !== "7" && type !== "5") throw bad(`tar member type ${JSON.stringify(type)} (links, devices and fifos are refused)`);
    const ustar = h.toString("latin1", 257, 263) === "ustar\0";
    const base = h.toString("utf8", 0, 100).replace(/\0.*$/s, "");
    const prefix = ustar ? h.toString("utf8", 345, 500).replace(/\0.*$/s, "") : "";
    const name = paxPath ?? longName ?? (prefix ? `${prefix}/${base}` : base);
    paxPath = longName = undefined;
    out.push(type === "5" ? { name } : { name, data });
  }
}

function paxRecords(data: Buffer, bad: (w: string) => ScanRefused): Record<string, string> {
  const rec: Record<string, string> = {};
  let p = 0;
  while (p < data.length) {
    const sp = data.indexOf(0x20, p);
    const len = Number(data.toString("latin1", p, sp));
    if (sp < 0 || !Number.isInteger(len) || len <= sp - p || p + len > data.length || data[p + len - 1] !== 0x0a) throw bad("pax record");
    const kv = data.toString("utf8", sp + 1, p + len - 1);
    const eq = kv.indexOf("=");
    if (eq <= 0) throw bad("pax record");
    rec[kv.slice(0, eq)] = kv.slice(eq + 1);
    p += len;
  }
  return rec;
}

// ---- zip (no zip64: its placeholder offsets fail the layout check; no encryption; stored and deflate only; entries must tile the file with no gaps) ----
function findEocd(b: Buffer): number {
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 0xffff); i--) if (b.readUInt32LE(i) === 0x06054b50) return i;
  return -1;
}

function zipMembers(b: Buffer, at: string, left: () => number, account: (at: string, n: number) => void): Member[] {
  const bad = (what: string) => new ScanRefused("unreadable", `${at}: ${what}`);
  const e = findEocd(b);
  if (e < 0) throw bad("zip end record missing");
  const count = b.readUInt16LE(e + 10);
  const cdSize = b.readUInt32LE(e + 12);
  const cdOff = b.readUInt32LE(e + 16);
  if (b.readUInt16LE(e + 4) !== 0 || b.readUInt16LE(e + 6) !== 0 || count !== b.readUInt16LE(e + 8)) throw bad("multi-disk zip");
  if (e + 22 + b.readUInt16LE(e + 20) !== b.length || cdOff + cdSize !== e) throw bad("zip layout");
  const entries: { name: string; flags: number; method: number; crc: number; csize: number; usize: number; lho: number; idx: number }[] = [];
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    if (p + 46 > e || b.readUInt32LE(p) !== 0x02014b50) throw bad("zip central directory");
    const nlen = b.readUInt16LE(p + 28);
    const unixType = (b.readUInt32LE(p + 38) >>> 16) & 0o170000;
    if (b[p + 5] === 3 && unixType !== 0 && unixType !== 0o100000 && unixType !== 0o040000) throw bad("zip member is not a file or directory");
    entries.push({
      name: b.toString("utf8", p + 46, p + 46 + nlen), flags: b.readUInt16LE(p + 8), method: b.readUInt16LE(p + 10),
      crc: b.readUInt32LE(p + 16), csize: b.readUInt32LE(p + 20), usize: b.readUInt32LE(p + 24), lho: b.readUInt32LE(p + 42), idx: i,
    });
    p += 46 + nlen + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
  }
  if (p !== e) throw bad("zip central directory size");
  const out: Member[] = [];
  let expected = 0;
  for (const m of [...entries].sort((x, y) => x.lho - y.lho)) {
    if (m.lho !== expected || m.lho + 30 > cdOff || b.readUInt32LE(m.lho) !== 0x04034b50) throw bad("zip bytes outside the listed members");
    const lnlen = b.readUInt16LE(m.lho + 26);
    if (b.toString("utf8", m.lho + 30, m.lho + 30 + lnlen) !== m.name) throw bad("zip local and central names differ");
    const start = m.lho + 30 + lnlen + b.readUInt16LE(m.lho + 28);
    let end = start + m.csize;
    if (m.flags & 0x08) end += end + 4 <= cdOff && b.readUInt32LE(end) === 0x08074b50 ? 16 : 12;
    expected = end;
    if (m.flags & 0x01) throw bad("encrypted zip member");
    const raw = b.subarray(start, start + m.csize);
    let data: Buffer;
    if (m.method === 0) {
      if (m.csize !== m.usize) throw bad("zip stored size");
      data = raw;
    } else if (m.method === 8) {
      if (m.usize > left()) throw new ScanRefused("limit", `${at}/${m.idx}: inflates past the scan budget`);
      try {
        data = inflateRawSync(raw, { maxOutputLength: Math.max(1, m.usize) });
      } catch {
        throw bad("zip member does not inflate to its declared size");
      }
      if (data.length !== m.usize) throw bad("zip member does not inflate to its declared size");
      account(`${at}/${m.idx}`, data.length);
    } else throw bad(`zip method ${m.method}`);
    if (crc32(data) !== m.crc) throw bad("zip member crc");
    out[m.idx] = m.name.endsWith("/") && data.length === 0 ? { name: m.name } : { name: m.name, data };
  }
  if (expected !== cdOff) throw bad("zip bytes outside the listed members");
  return out;
}
