import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { pipeline } from "node:stream";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const ROUTES = /^\/v1\/messages(\/count_tokens)?(\?|$)/;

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
    const refuse = (code: number) => { req.resume(); res.writeHead(code, { "content-type": "application/json", connection: "close" }).end('{"type":"error","error":{"type":"proxy_refused","message":"refused by the credential proxy"}}'); };
    const m = /^\/t\/([A-Za-z0-9_-]{43})(\/.*)$/.exec(req.url ?? "");
    const token = m && live.get(sha(m[1]));
    if (!m || !token) return refuse(403);
    if (req.method !== "POST" || !ROUTES.test(m[2])) return refuse(404);
    if (token.open.size >= lim.maxConcurrent || token.used >= lim.maxRequests) return refuse(429);
    if (Number(req.headers["content-length"]) > lim.maxBodyBytes) return refuse(413);
    token.used++;
    token.open.add(res);
    const headers: http.OutgoingHttpHeaders = { ...req.headers, host: target.host, "x-api-key": credential };
    for (const h of ["authorization", "proxy-authorization", "cookie", "connection"]) delete headers[h];
    const up = (target.protocol === "https:" ? https : http).request(
      { protocol: target.protocol, hostname: target.hostname, port: target.port, method: req.method, path: m[2], headers, timeout: lim.idleMs },
      (r) => { res.writeHead(r.statusCode ?? 502, r.headers); pipeline(r, res, (e) => { if (e) fail(502); }); },
    );
    const fail = (code: number) => {
      up.destroy();
      if (res.headersSent) res.destroy(); else refuse(code);
    };
    const timer = setTimeout(() => fail(504), lim.totalMs);
    up.on("error", () => fail(502)).on("timeout", () => fail(504));
    // A pipelined request waits for a socket that its response may never get, so its end is also the connection's end.
    const sock = req.socket, done = () => { clearTimeout(timer); token.open.delete(res); up.destroy(); sock.off("close", done); };
    res.on("close", done);
    sock.once("close", done);
    let bytes = 0;
    req.on("data", (d: Buffer) => { if ((bytes += d.length) > lim.maxBodyBytes) fail(413); });
    req.pipe(up);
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
