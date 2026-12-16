import { createHash, randomBytes } from "node:crypto";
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
/** anthropic-beta values allowed. Empty: no value is shown to be needed, and betas switch on vendor-side features. */
const BETAS = new Set<string>();
const TOP = new Set(["model", "messages", "max_tokens", "system", "metadata", "stop_sequences", "stream", "thinking", "tools", "tool_choice", "cache_control", "output_config"]);
/** A client tool: run by the caller, never by the provider. No `allowed_callers` (code execution) or `defer_loading` (tool search). */
const TOOL = new Set(["type", "name", "description", "input_schema", "cache_control", "strict", "eager_input_streaming", "input_examples"]);
const BLOCKS = new Set(["text", "image", "document", "thinking", "redacted_thinking", "tool_use", "tool_result"]);
/** Inline sources only: no `url` and no `file` (file_id). */
const SOURCES = new Set(["base64", "text", "content"]);
const SOURCE_KEYS = new Set(["type", "media_type", "data", "content"]);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const only = (o: Record<string, unknown>, keys: Set<string>) => Object.keys(o).every((k) => keys.has(k));
function blocksOk(c: unknown): boolean {
  if (typeof c === "string") return true;
  return Array.isArray(c) && c.every((b) => isObj(b) && BLOCKS.has(b.type as string)
    && (b.type !== "image" && b.type !== "document" || isObj(b.source) && SOURCES.has(b.source.type as string) && only(b.source, SOURCE_KEYS) && blocksOk(b.source.content ?? ""))
    && (b.type !== "tool_result" || blocksOk(b.content ?? "")));
}
/**
 * The body to send upstream, or null when it may not go. It is the proxy's own serialization of what it checked, so a
 * parser difference (duplicate keys, say) cannot show the provider something else; a compact JSON body comes out byte for byte.
 */
function vetBody(raw: Buffer): string | null {
  let b: unknown;
  try { b = JSON.parse(raw.toString("utf8")); } catch { return null; }
  if (!isObj(b) || !only(b, TOP)) return null;
  if (b.tools !== undefined && !(Array.isArray(b.tools) && b.tools.every((t) => isObj(t) && (t.type == null || t.type === "custom") && only(t, TOOL)))) return null;
  if (b.system !== undefined && !blocksOk(b.system)) return null;
  if (b.messages !== undefined && !(Array.isArray(b.messages) && b.messages.every((m) => isObj(m) && blocksOk(m.content)))) return null;
  return JSON.stringify(b);
}

/** The last two are per token, the others per request. */
export interface ProxyLimits { maxBodyBytes: number; /** One request from start to end. */ totalMs: number; /** No byte to or from the upstream. */ idleMs: number; maxConcurrent: number; maxRequests: number }
const DEFAULTS: ProxyLimits = { maxBodyBytes: 32 * 1024 * 1024, totalMs: 600_000, idleMs: 300_000, maxConcurrent: 8, maxRequests: 1000 };

export interface CredentialProxy { port: number; issue(): string; /** Also ends what the token has open. */ revoke(token: string): void; close(): void }

/**
 * Holds the provider credential outside the task's tree. A caller presents a per-attempt token as the first part of
 * the path (`http://127.0.0.1:<port>/t/<token>`); the proxy swaps it for the credential and forwards to one upstream,
 * and only requests that end with the attempt: creating a message and counting its tokens.
 */
export async function startCredentialProxy(upstream: string, credential: string, limits: Partial<ProxyLimits> = {}): Promise<CredentialProxy> {
  const lim = { ...DEFAULTS, ...limits };
  const target = new URL(upstream);
  if (target.protocol !== "https:" && !(target.protocol === "http:" && target.hostname === "127.0.0.1")) throw new Error("the upstream must be https, or http on 127.0.0.1");
  http.validateHeaderValue("x-api-key", credential); // its error names the header, not the value
  const live = new Map<string, { used: number; open: Set<http.ServerResponse> }>(); // by token hash: a lookup by hash does not leak how much of a token matched
  const server = http.createServer((req, res) => {
    const refuse = (code: number, why = "refused by the credential proxy") => { req.resume(); res.writeHead(code, { "content-type": "application/json", connection: "close" }).end(JSON.stringify({ type: "error", error: { type: "proxy_refused", message: why } })); };
    const m = /^\/t\/([A-Za-z0-9_-]{43})(\/.*)$/.exec(req.url ?? "");
    const token = m && live.get(sha(m[1]));
    if (!m || !token) return refuse(403);
    if (req.method !== "POST" || !ROUTES.test(m[2])) return refuse(404);
    if (token.open.size >= lim.maxConcurrent || token.used >= lim.maxRequests) return refuse(429);
    if (Number(req.headers["content-length"]) > lim.maxBodyBytes) return refuse(413);
    const beta = req.headers["anthropic-beta"];
    if (beta !== undefined && !String(beta).split(",").every((v) => BETAS.has(v.trim()))) return refuse(400, "anthropic-beta is not allowed by the credential proxy");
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
      const body = vetBody(Buffer.concat(chunks));
      if (body === null) return fail(400, "the request asks for something the credential proxy does not allow (only known Messages API fields, client tools and inline content)");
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
