import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { pipeline } from "node:stream";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const ROUTES = /^\/v1\/messages(\/count_tokens)?(\?|$)/;

// What a request may ask of the provider: nothing that makes the provider reach out on the task's behalf
// (server tools, MCP servers, containers, files or URLs) and nothing that is not known. Unknown means refused.
/** Request headers forwarded as sent; the proxy sets the credential, host, content type and length itself. */
const FORWARD = ["accept", "anthropic-version", "anthropic-beta"];
/** anthropic-beta values allowed: only those the E0 recording of 2026-12-16 (stages/S04/e0/rec) shows the SDK needs, since betas switch on vendor-side features. */
const BETAS = new Set(["claude-code-20250219", "context-management-2025-06-27", "effort-2025-11-24", "interleaved-thinking-2025-05-14", "mid-conversation-tool-changes-2026-07-01", "per-turn-control-2026-07-01", "thinking-display-updates-2026-08-18", "thinking-token-count-2026-05-13"]);
/** `context_management` comes from the E0 recording of 2026-12-16 (stages/S04/e0/rec). */
const TOP = new Set(["model", "messages", "max_tokens", "system", "metadata", "stop_sequences", "stream", "thinking", "tools", "tool_choice", "cache_control", "output_config", "context_management"]);
/** A client tool: run by the caller, never by the provider. No `allowed_callers` (code execution); `defer_loading` comes from the E0 recording of 2026-12-16 (stages/S04/e0/rec). */
const TOOL = new Set(["type", "name", "description", "input_schema", "cache_control", "strict", "eager_input_streaming", "input_examples", "defer_loading"]);
const BLOCKS = new Set(["text", "image", "document", "thinking", "redacted_thinking", "tool_use", "tool_result"]);
/** Inline sources only: no `url` and no `file` (file_id). */
const SOURCES = new Set(["base64", "text", "content"]);
const SOURCE_KEYS = new Set(["type", "media_type", "data", "content"]);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** What each rule allows. A `shape` entry names a structure problem and is never allowed. */
const ALLOWED: Record<string, Set<string>> = { "anthropic-beta": BETAS, top: TOP, tool: TOOL, "tool.type": new Set(["custom"]), "block.type": BLOCKS, "source.type": SOURCES, source: SOURCE_KEYS, shape: new Set() };
/** A type value as the rules compare it; a value that is not a string is named by its JSON type only, so none of it is recorded. */
const typeName = (v: unknown) => (typeof v === "string" ? v : `<${v === null ? "null" : Array.isArray(v) ? "array" : typeof v}>`);
/** Every key and type value the rules look at, by rule. Names and types only: never a value that carries content. */
function shapeOf(b: unknown): Record<string, Set<string>> {
  const s = Object.fromEntries(Object.keys(ALLOWED).map((k) => [k, new Set<string>()]));
  const blocks = (c: unknown) => {
    if (typeof c === "string") return;
    if (!Array.isArray(c)) return void s.shape.add("content that is not a string or a list");
    for (const x of c) {
      if (!isObj(x)) { s.shape.add("a block that is not an object"); continue; }
      s["block.type"].add(typeName(x.type));
      if (x.type === "image" || x.type === "document") {
        if (!isObj(x.source)) { s.shape.add("a source that is not an object"); continue; }
        s["source.type"].add(typeName(x.source.type));
        for (const k of Object.keys(x.source)) s.source.add(k);
        blocks(x.source.content ?? "");
      }
      if (x.type === "tool_result") blocks(x.content ?? "");
    }
  };
  if (!isObj(b)) return s.shape.add("a body that is not a JSON object"), s;
  for (const k of Object.keys(b)) s.top.add(k);
  if (b.tools !== undefined) {
    if (!Array.isArray(b.tools)) s.shape.add("tools that are not a list");
    else for (const t of b.tools) if (!isObj(t)) s.shape.add("a tool that is not an object"); else { if (t.type != null) s["tool.type"].add(typeName(t.type)); for (const k of Object.keys(t)) s.tool.add(k); }
  }
  if (b.system !== undefined) blocks(b.system);
  if (b.messages !== undefined) {
    if (!Array.isArray(b.messages)) s.shape.add("messages that are not a list");
    else for (const m of b.messages) if (isObj(m)) blocks(m.content); else s.shape.add("a message that is not an object");
  }
  return s;
}
/** Each [rule, value] the rules refuse; a request may go only when there is none. */
const breaches = (seen: Record<string, Set<string>>) => Object.entries(seen).flatMap(([rule, vals]) => [...vals].sort().filter((v) => !ALLOWED[rule].has(v)).map((v) => [rule, v]));
/** Names what was refused, so a gap is obvious: rule and name or type only (as breaches gives them), at most 10, each cut to 64 chars. */
const named = (refused: string[][]) => refused.slice(0, 10).map(([rule, v]) => `refused ${rule} ${JSON.stringify(v.slice(0, 64))}${v.length > 64 ? "..." : ""}`).join(", ") + (refused.length > 10 ? ` and ${refused.length - 10} more` : "");

/** The last two are per token, the others per request. */
export interface ProxyLimits { maxBodyBytes: number; /** One request from start to end. */ totalMs: number; /** No byte to or from the upstream. */ idleMs: number; maxConcurrent: number; maxRequests: number }
const DEFAULTS: ProxyLimits = { maxBodyBytes: 32 * 1024 * 1024, totalMs: 600_000, idleMs: 300_000, maxConcurrent: 8, maxRequests: 1000 };

/**
 * `record`: a file to append one JSON line per request a live token sends, with what the rules looked at and why they
 * would refuse it. In record mode a request the body or anthropic-beta rules refuse is forwarded anyway, so one real
 * run shows what the runtime needs; token, route, method and limit rules still hold. Only an explicit option turns it on.
 */
export interface ProxyOptions { record?: string }
export interface CredentialProxy { port: number; issue(): string; /** Also ends what the token has open. */ revoke(token: string): void; close(): void }

/**
 * Holds the provider credential outside the task's tree. A caller presents a per-attempt token as the first part of
 * the path (`http://127.0.0.1:<port>/t/<token>`); the proxy swaps it for the credential and forwards to one upstream,
 * and only requests that end with the attempt: creating a message and counting its tokens.
 */
export async function startCredentialProxy(upstream: string, credential: string, limits: Partial<ProxyLimits> = {}, options: ProxyOptions = {}): Promise<CredentialProxy> {
  const lim = { ...DEFAULTS, ...limits };
  const target = new URL(upstream);
  if (target.protocol !== "https:" && !(target.protocol === "http:" && target.hostname === "127.0.0.1")) throw new Error("the upstream must be https, or http on 127.0.0.1");
  if (options.record !== undefined && target.origin !== "https://api.anthropic.com" && target.hostname !== "127.0.0.1") throw new Error("record mode needs the upstream https://api.anthropic.com (or 127.0.0.1 in tests)");
  const record = options.record, note = (e: object) => { if (record !== undefined) fs.appendFileSync(record, JSON.stringify(e) + "\n", { mode: 0o600 }); };
  http.validateHeaderValue("x-api-key", credential); // its error names the header, not the value
  const live = new Map<string, { used: number; open: Set<http.ServerResponse> }>(); // by token hash: a lookup by hash does not leak how much of a token matched
  const server = http.createServer((req, res) => {
    const refuse = (code: number, why = "refused by the credential proxy") => { req.resume(); res.writeHead(code, { "content-type": "application/json", connection: "close" }).end(JSON.stringify({ type: "error", error: { type: "proxy_refused", message: why } })); };
    const m = /^\/t\/([A-Za-z0-9_-]{43})(\/.*)$/.exec(req.url ?? "");
    const token = m && live.get(sha(m[1]));
    if (!m || !token) return refuse(403);
    const asked = { method: req.method, path: m[2], headers: Object.keys(req.headers).sort() };
    const stop = (code: number) => { note({ ...asked, proxy: code }); refuse(code); };
    if (req.method !== "POST" || !ROUTES.test(m[2])) return stop(404);
    if (token.open.size >= lim.maxConcurrent || token.used >= lim.maxRequests) return stop(429);
    if (Number(req.headers["content-length"]) > lim.maxBodyBytes) return stop(413);
    const beta = req.headers["anthropic-beta"], betas = new Set(beta === undefined ? [] : String(beta).split(",").map((v) => v.trim()));
    const badBetas = breaches({ "anthropic-beta": betas });
    if (record === undefined && badBetas.length) return refuse(400, `anthropic-beta is not allowed by the credential proxy: ${named(badBetas)}`);
    token.used++;
    token.open.add(res);
    let up: http.ClientRequest | undefined;
    const fail = (code: number, why?: string) => {
      up?.destroy();
      if (res.headersSent) res.destroy(); else refuse(code, why);
    };
    const timer = setTimeout(() => fail(504), lim.totalMs);
    // A pipelined request waits for a socket that its response may never get, so its end is also the connection's end.
    const sock = req.socket, done = () => { clearTimeout(timer); token.open.delete(res); up?.destroy(); sock.off("close", done); };
    res.on("close", done);
    sock.once("close", done);
    // The whole body is read and checked before anything goes upstream.
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", (d: Buffer) => { if ((bytes += d.length) > lim.maxBodyBytes) fail(413); else chunks.push(d); });
    req.on("end", () => {
      if (res.headersSent || res.destroyed) return;
      // The body sent upstream is the proxy's own serialization of what it checked, so a parser difference (duplicate
      // keys, say) cannot show the provider something else; a compact JSON body comes out byte for byte.
      const raw = Buffer.concat(chunks);
      let parsed: unknown, body: string | Buffer;
      try { parsed = JSON.parse(raw.toString("utf8")); body = JSON.stringify(parsed); } catch { body = raw; }
      const seen = { ...(body === raw ? { shape: new Set(["a body that is not JSON"]) } : shapeOf(parsed)), "anthropic-beta": betas };
      const refused = breaches(seen);
      if (record !== undefined) note({ ...asked, seen: Object.fromEntries(Object.entries(seen).filter(([, v]) => v.size).map(([k, v]) => [k, [...v].sort()])), refused, proxy: "forwarded" });
      else if (refused.length) return fail(400, `the request asks for something the credential proxy does not allow (only known Messages API fields, client tools and inline content): ${named(refused)}`);
      const headers: http.OutgoingHttpHeaders = { host: target.host, "x-api-key": credential, "content-type": "application/json" }; // end(body) sets content-length
      for (const h of FORWARD) if (req.headers[h] !== undefined) headers[h] = req.headers[h];
      up = (target.protocol === "https:" ? https : http).request(
        { protocol: target.protocol, hostname: target.hostname, port: target.port, method: req.method, path: m[2], headers, timeout: lim.idleMs },
        (r) => { res.writeHead(r.statusCode ?? 502, r.headers); pipeline(r, res, (e) => { if (e) fail(502); }); },
      );
      up.on("error", () => fail(502)).on("timeout", () => fail(504));
      up.end(body);
    });
  });
  server.on("connect", (_req, socket) => socket.destroy());
  server.on("upgrade", (_req, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    issue: () => { const t = randomBytes(32).toString("base64url"); live.set(sha(t), { used: 0, open: new Set() }); return t; },
    revoke: (t) => { const k = sha(t), open = live.get(k)?.open; live.delete(k); for (const res of open ?? []) { res.req.socket.destroy(); res.destroy(); } },
    close: () => { server.close(); server.closeAllConnections(); },
  };
}
