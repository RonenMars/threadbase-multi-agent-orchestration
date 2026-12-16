// Content-addressed artifact store and run manifest (contract §7, §4 L54, §13 L135).
// Layout under `root`: blobs/<sha256 hex>, index/<sha256(idempotencyKey \0 outputName)>.json, tmp/.
// A commit reads one regular file, validates it, scans it for secrets (archives included, scan.ts), then writes the
// blob by temp file plus rename and the index entry by temp file plus exclusive link, so a retry returns the first entry.
import Ajv2020 from "ajv/dist/2020";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import {
  type ContractError, validateArtifactRef, validateRunConfig, validateRunManifest, validateVerdict, validateWorkflowDefinition,
} from "../contract/validate";
import { DEFAULT_SCAN_LIMITS, SCANNER_VERSION, ScanRefused, scanBytes, type ScanLimits } from "./scan";

export type ArtifactFailureClass = "output_invalid" | "limit_exceeded" | "internal";
export class ArtifactError extends Error {
  constructor(readonly failureClass: ArtifactFailureClass, message: string) {
    super(message);
    this.name = "ArtifactError";
  }
}

export interface Producer { runId: string; taskInstanceId: string; reworkRound: number; attempt: number }
export interface ArtifactRef {
  artifactId: string;
  type: string;
  mediaType: string;
  bytes: number;
  visibility: "internal" | "publishable";
  redaction: "none" | "applied";
  producedBy?: Producer;
}
export interface CommitMeta {
  idempotencyKey: string;
  outputName: string;
  type: string;
  mediaType: string;
  /** From the definition's artifact type; defaults to `internal` (§7 L85). */
  visibility?: "internal" | "publishable";
  /** The definition's JSON Schema for `type`; checked when the media type is JSON. Built-in types use the contract validators. */
  schema?: unknown;
  /** Absent only on the artifacts `project-run start` commits (§7 L80). */
  producedBy?: Producer;
  /** The task's `maxOutputBytes` (§13); over it fails `limit_exceeded`. */
  maxBytes: number;
  /** Engine credential values and the profile's secret values; none of them may land in the store. */
  secrets: readonly string[];
  scanLimits?: ScanLimits;
}
export interface StoreEntry { idempotencyKey: string; outputName: string; ref: ArtifactRef; committedAt: string }

const BUILT_IN: Record<string, (doc: unknown) => ContractError[]> = {
  "tb.verdict/v1": validateVerdict,
  "tb.definition/v1": validateWorkflowDefinition,
  "tb.run-config/v1": validateRunConfig,
};
const isJson = (mediaType: string) => mediaType === "application/json" || mediaType.endsWith("+json");
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const invalid = (m: string) => new ArtifactError("output_invalid", m);
const refKey = (r: ArtifactRef) =>
  JSON.stringify([r.artifactId, r.type, r.mediaType, r.bytes, r.visibility, r.redaction, r.producedBy?.runId,
    r.producedBy?.taskInstanceId, r.producedBy?.reworkRound, r.producedBy?.attempt]);

/** Writes `data` to a new private file in `dir`, fsynced; the caller renames or links it into place. */
function writeTemp(dir: string, data: Buffer | string, stem = "t"): string {
  const tmp = join(dir, `${stem}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return tmp;
}

function replaceAtomic(file: string, data: Buffer | string): void {
  const tmp = writeTemp(dirname(file), data, basename(file));
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** One output, read under §4 L54: exactly one regular file with a single link, inside its workspace, at most `max` bytes. */
function readOutput(path: string, workspaceRoot: string, max: number): Buffer {
  let fd: number;
  try {
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e: any) {
    throw invalid(e?.code === "ELOOP" ? "output is a symlink" : `output cannot be opened (${e?.code ?? "error"})`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw invalid("output is not a regular file");
    if (st.nlink !== 1) throw invalid("output has more than one hard link");
    const real = fs.realpathSync(path);
    if (!real.startsWith(fs.realpathSync(workspaceRoot) + sep)) throw invalid("output resolves outside its workspace");
    const again = fs.statSync(real);
    if (again.ino !== st.ino || again.dev !== st.dev) throw invalid("output changed while it was read");
    if (st.size > max) throw new ArtifactError("limit_exceeded", `output is ${st.size} bytes, over maxOutputBytes ${max}`);
    // What is read is what gets scanned, hashed and stored, so a file that changes size meanwhile is still bounded by max.
    const buf = Buffer.alloc(st.size);
    let n = 0;
    for (let k; n < buf.length && (k = fs.readSync(fd, buf, n, buf.length - n, n)) > 0; ) n += k;
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

export class ArtifactStore {
  constructor(readonly root: string) {
    for (const d of ["blobs", "index", "tmp"]) fs.mkdirSync(join(root, d), { recursive: true, mode: 0o700 });
  }

  /** Commits the output file at `path` (inside `workspaceRoot`). A retried commit with the same key returns the first entry. */
  commitFile(path: string, workspaceRoot: string, meta: CommitMeta): StoreEntry {
    return this.lookup(meta) ?? this.put(readOutput(path, workspaceRoot, meta.maxBytes), meta);
  }

  /** Commits engine-made bytes (a `tb.payload/v1`, a log); same checks as a file. */
  commitBytes(bytes: Buffer, meta: CommitMeta): StoreEntry {
    const hit = this.lookup(meta);
    if (hit) return hit;
    if (bytes.length > meta.maxBytes) throw new ArtifactError("limit_exceeded", `output is ${bytes.length} bytes, over maxOutputBytes ${meta.maxBytes}`);
    return this.put(bytes, meta);
  }

  private put(bytes: Buffer, meta: CommitMeta): StoreEntry {
    // §7 L84: an artifact that matches a secret is rejected and not stored; the message never carries the value.
    try {
      scanBytes(bytes, meta.secrets, meta.scanLimits ?? DEFAULT_SCAN_LIMITS);
    } catch (e) {
      if (e instanceof ScanRefused) throw invalid(`output refused by the secret and archive scan (${e.reason}): ${e.message}`);
      throw e;
    }
    this.validate(bytes, meta);
    const hex = sha256(bytes);
    const ref: ArtifactRef = {
      artifactId: `sha256:${hex}`, type: meta.type, mediaType: meta.mediaType, bytes: bytes.length,
      visibility: meta.visibility ?? "internal", redaction: "none",
      ...(meta.producedBy ? { producedBy: meta.producedBy } : {}),
    };
    const refErrors = validateArtifactRef(ref);
    if (refErrors.length) throw new ArtifactError("internal", `artifact ref invalid: ${refErrors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
    const blob = join(this.root, "blobs", hex);
    fs.renameSync(writeTemp(join(this.root, "tmp"), bytes), blob); // same name, same bytes: replacing is harmless
    const entry: StoreEntry = { idempotencyKey: meta.idempotencyKey, outputName: meta.outputName, ref, committedAt: new Date().toISOString() };
    const tmp = writeTemp(join(this.root, "tmp"), JSON.stringify(entry));
    try {
      fs.linkSync(tmp, this.indexPath(meta));
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      return this.lookup(meta)!;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    return entry;
  }

  /** The bytes of a committed artifact, checked against its id. */
  read(ref: ArtifactRef): Buffer {
    const m = /^sha256:([0-9a-f]{64})$/.exec(ref.artifactId);
    if (!m) throw new Error("artifactId is not sha256:<hex>");
    const bytes = fs.readFileSync(join(this.root, "blobs", m[1]));
    if (sha256(bytes) !== m[1]) throw new Error(`blob ${m[1]} does not match its sha256`);
    return bytes;
  }

  /** Every committed entry, in a stable order: by idempotency key, then output name. */
  list(): StoreEntry[] {
    return fs.readdirSync(join(this.root, "index"))
      .map((n) => JSON.parse(fs.readFileSync(join(this.root, "index", n), "utf8")) as StoreEntry)
      .sort((a, b) => a.idempotencyKey.localeCompare(b.idempotencyKey) || a.outputName.localeCompare(b.outputName));
  }

  /**
   * Copies a `publishable` artifact to `dest` after a second scan with the export-time secrets (§7 L85).
   * `internal` artifacts never leave the store.
   */
  exportArtifact(ref: ArtifactRef, dest: string, secrets: readonly string[], limits: ScanLimits = DEFAULT_SCAN_LIMITS): { scannerVersion: string } {
    const entry = this.list().find((e) => refKey(e.ref) === refKey(ref));
    if (!entry) throw invalid("export: no such committed artifact");
    if (entry.ref.visibility !== "publishable") throw invalid("export: internal artifacts never leave the store");
    const bytes = this.read(entry.ref);
    try {
      scanBytes(bytes, secrets, limits);
    } catch (e) {
      if (e instanceof ScanRefused) throw invalid(`export refused by the secret and archive scan (${e.reason}): ${e.message}`);
      throw e;
    }
    replaceAtomic(dest, bytes);
    return { scannerVersion: SCANNER_VERSION };
  }

  private indexPath(meta: CommitMeta): string {
    return join(this.root, "index", `${sha256(`${meta.idempotencyKey}\0${meta.outputName}`)}.json`);
  }

  private lookup(meta: CommitMeta): StoreEntry | undefined {
    try {
      return JSON.parse(fs.readFileSync(this.indexPath(meta), "utf8")) as StoreEntry;
    } catch (e: any) {
      if (e?.code === "ENOENT") return undefined;
      throw e;
    }
  }

  private validate(bytes: Buffer, meta: CommitMeta): void {
    const builtIn = BUILT_IN[meta.type];
    if (!builtIn && !(isJson(meta.mediaType) && meta.schema !== undefined)) return;
    let doc: unknown;
    try {
      doc = JSON.parse(bytes.toString("utf8"));
    } catch {
      throw invalid(`output of type ${meta.type} is not valid JSON`);
    }
    let errors: string[];
    if (builtIn) errors = builtIn(doc).map((e) => `${e.path} ${e.message}`);
    else {
      const v = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, strictTypes: false }).compile(meta.schema as object);
      errors = v(doc) ? [] : (v.errors ?? []).map((e) => `$${e.instancePath} ${e.message}`);
    }
    if (errors.length) throw invalid(`output does not match type ${meta.type}: ${errors.slice(0, 5).join("; ")}`);
  }
}

/**
 * Writes the run manifest atomically after checking it against the run-manifest schema and that every committed
 * artifact appears in `artifacts` (bound) or `orphans` (§7 L83, §5).
 */
export function writeRunManifest(store: ArtifactStore, file: string, manifest: unknown): void {
  const errors = validateRunManifest(manifest);
  if (errors.length) throw new Error(`run-manifest invalid: ${errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
  const m = manifest as { artifacts: { ref: ArtifactRef }[]; orphans: { ref: ArtifactRef }[] };
  const listed = new Set([...m.artifacts, ...m.orphans].map((a) => refKey(a.ref)));
  const missing = store.list().filter((e) => !listed.has(refKey(e.ref)));
  if (missing.length) throw new Error(`run manifest: committed artifacts not listed: ${missing.map((e) => `${e.idempotencyKey}#${e.outputName}`).join(", ")}`);
  replaceAtomic(file, `${JSON.stringify(manifest, null, 2)}\n`);
}
