import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startCredentialProxy, type ProxyLimits } from "./credential-proxy";

const CREDENTIAL = "synthetic-credential-for-tests-only";
const closers: (() => void)[] = [];
afterEach(() => { for (const c of closers.splice(0)) c(); });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Seen { method?: string; url?: string; key?: unknown; headers: http.IncomingHttpHeaders; body: string; bytes: number; closed: boolean }
async function setUp(handler: http.RequestListener, limits?: Partial<ProxyLimits>) {
  const seen: Seen[] = [];
  const stub = http.createServer((req, res) => {
    const s: Seen = { method: req.method, url: req.url, key: req.headers["x-api-key"], headers: req.headers, body: "", bytes: 0, closed: false };
    seen.push(s);
    req.on("data", (d: Buffer) => { s.bytes += d.length; s.body += d.toString("utf8"); });
    res.on("close", () => (s.closed = true));
    handler(req, res);
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  closers.push(() => { stub.close(); stub.closeAllConnections(); });
  const proxy = await startCredentialProxy(`http://127.0.0.1:${(stub.address() as AddressInfo).port}`, CREDENTIAL, limits);
  closers.push(() => proxy.close());
  return { proxy, seen };
}

interface Got { status?: number; body: string; ended: "complete" | "cut" | "open" }
/** Sends a request and reports how it ended; "open" when it had not ended after waitMs. */
function call(port: number, token: string, o: { route?: string; method?: string; headers?: http.OutgoingHttpHeaders; body?: string | ((req: http.ClientRequest) => void); waitMs?: number } = {}) {
  const got: Got = { body: "", ended: "open" };
  const req = http.request({ host: "127.0.0.1", port, agent: false, method: o.method ?? "POST", path: `/t/${token}${o.route ?? "/v1/messages"}`, headers: o.headers });
  const done = new Promise<Got>((resolve) => {
    const end = (how: Got["ended"]) => { clearTimeout(timer); if (got.ended === "open") got.ended = how; resolve(got); };
    const timer = setTimeout(() => { resolve({ ...got }); req.destroy(); }, o.waitMs ?? 2500);
    req.on("error", () => end("cut"));
    req.on("response", (res) => {
      got.status = res.statusCode;
      res.setEncoding("utf8").on("data", (d) => (got.body += d)).on("error", () => end("cut")).on("close", () => end(res.complete ? "complete" : "cut"));
    });
  });
  if (typeof o.body === "function") o.body(req); else req.end(o.body ?? "{}");
  return { got, done };
}
/** Writes a chunk every 50 ms, `chunks` times, then ends. */
const trickle = (chunks: number): http.RequestListener => (_req, res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  let i = 0;
  const t = setInterval(() => { res.write(`c${i}\n`); if (++i === chunks) { clearInterval(t); res.end(); } }, 50);
  res.on("close", () => clearInterval(t));
};
const ok: http.RequestListener = (req, res) => { req.resume(); req.on("end", () => res.end("fine")); };

describe("revocation", () => {
  it("ends the token's open streams at once and leaves other tokens alone", async () => {
    const { proxy, seen } = await setUp(trickle(20));
    const a = proxy.issue(), b = proxy.issue(), ca = call(proxy.port, a), cb = call(proxy.port, b);
    while (!ca.got.body || !cb.got.body) await sleep(10);
    const t0 = Date.now();
    proxy.revoke(a);
    expect((await ca.done).ended).toBe("cut");
    expect(Date.now() - t0).toBeLessThan(400);
    expect(await cb.done).toMatchObject({ status: 200, ended: "complete", body: Array.from({ length: 20 }, (_, i) => `c${i}\n`).join("") });
    expect(seen).toHaveLength(2);
    expect((await call(proxy.port, a).done).status).toBe(403);
  });
  it("ends a request that is still being sent, which never reached the upstream", async () => {
    const { proxy, seen } = await setUp(() => {});
    const t = proxy.issue(), c = call(proxy.port, t, { body: (r) => void r.write("{") });
    await sleep(200);
    proxy.revoke(t);
    expect((await c.done).ended).toBe("cut");
    await sleep(100);
    expect(seen).toHaveLength(0);
  });
});

describe("upstream failure", () => {
  it("ends the client connection when the upstream cuts a response", async () => {
    const { proxy } = await setUp((_req, res) => { res.writeHead(200, { "content-length": "100" }); res.write("part"); setTimeout(() => res.destroy(), 100); });
    expect(await call(proxy.port, proxy.issue()).done).toMatchObject({ status: 200, body: "part", ended: "cut" });
  });
  it("ends a response that stalls", async () => {
    const { proxy, seen } = await setUp((_req, res) => { res.writeHead(200); res.write("part"); }, { idleMs: 300 });
    expect(await call(proxy.port, proxy.issue()).done).toMatchObject({ status: 200, body: "part", ended: "cut" });
    await sleep(100);
    expect(seen[0].closed).toBe(true);
  });
  it("answers 504 when the upstream never answers", async () => {
    const { proxy } = await setUp(() => {}, { idleMs: 300 });
    expect(await call(proxy.port, proxy.issue()).done).toMatchObject({ status: 504, ended: "complete" });
  });
});

describe("limits per token", () => {
  it("total time, also while data still flows", async () => {
    const { proxy } = await setUp(trickle(40), { totalMs: 400 });
    const r = await call(proxy.port, proxy.issue()).done;
    expect(r.ended).toBe("cut");
    expect(r.body.split("\n").length).toBeLessThan(15);
  });
  it("body size, announced or not", async () => {
    const { proxy, seen } = await setUp(ok, { maxBodyBytes: 1000 });
    const t = proxy.issue(), big = `{"model":"${"x".repeat(989)}"}`; // 1001 bytes of JSON
    expect((await call(proxy.port, t, { body: (r) => { r.setHeader("content-length", big.length); r.write("x"); } }).done).status).toBe(413);
    expect(seen).toHaveLength(0);
    expect((await call(proxy.port, t, { body: (r) => { r.write(big.slice(0, 500)); setTimeout(() => r.end(big.slice(500)), 50); } }).done).status).toBe(413);
    expect(await call(proxy.port, t, { body: big.replace("x", "") }).done).toMatchObject({ status: 200, body: "fine" });
    expect(seen.at(-1)!.bytes).toBe(1000);
  });
  it("concurrent requests", async () => {
    const { proxy } = await setUp(trickle(10), { maxConcurrent: 2 });
    const t = proxy.issue(), two = [call(proxy.port, t), call(proxy.port, t)];
    while (two.some((c) => !c.got.body)) await sleep(10);
    expect((await call(proxy.port, t).done).status).toBe(429);
    const other = call(proxy.port, proxy.issue());
    for (const c of [...two, other]) expect((await c.done).ended).toBe("complete");
    expect((await call(proxy.port, t).done).status).toBe(200);
  });
  it("number of requests", async () => {
    const { proxy, seen } = await setUp(ok, { maxRequests: 2 });
    const t = proxy.issue(), status = [];
    for (let i = 0; i < 3; i++) status.push((await call(proxy.port, t).done).status);
    expect(status).toEqual([200, 200, 429]);
    expect(seen).toHaveLength(2);
    expect((await call(proxy.port, proxy.issue()).done).status).toBe(200);
  });
});

describe("what is forwarded", () => {
  it.each(["/v1/messages", "/v1/messages?beta=true", "/v1/messages/count_tokens", "/v1/messages/count_tokens?beta=true"])("POST %s with the credential swapped in", async (route) => {
    const { proxy, seen } = await setUp(ok);
    expect((await call(proxy.port, proxy.issue(), { route }).done).status).toBe(200);
    expect(seen).toMatchObject([{ method: "POST", url: route, key: CREDENTIAL }]);
  });
  it.each([
    ["GET", "/v1/messages"], ["DELETE", "/v1/messages"], ["DELETE", "/v1/files/x"], ["GET", "/v1/models"], ["POST", "/v1/files"], ["POST", "/v1/messages/batches"], ["POST", "/v1/messages/"],
    ["POST", "/v1/messages/../files"], ["POST", "/v1/messages/%2e%2e/files"], ["POST", "/v1/messagesx"], ["POST", "/v1/complete"], ["POST", "//v1/messages"],
  ])("not %s %s", async (method, route) => {
    const { proxy, seen } = await setUp(ok), t = proxy.issue();
    const r = await call(proxy.port, t, { method, route, body: "" }).done;
    expect([400, 403, 404]).toContain(r.status);
    expect(r.body).not.toContain(t);
    expect(r.body).not.toContain(CREDENTIAL);
    expect(seen).toHaveLength(0);
  });
  it.each(["http://192.0.2.1:80", "http://localhost:80", "ftp://127.0.0.1"])("nothing to %s", async (upstream) => {
    // No request is made, so nothing connects even when the code under test accepts the address.
    await expect(startCredentialProxy(upstream, CREDENTIAL).then((p) => p.close())).rejects.toThrow(/upstream/);
  });
  it("refuses an unusable credential at the start, without showing it", async () => {
    const e = await startCredentialProxy("http://127.0.0.1:9", `${CREDENTIAL}\n`).then((p) => { p.close(); return new Error("started"); }, (x: Error) => x);
    expect(e.message).not.toBe("started");
    expect(String(e.stack) + JSON.stringify(e)).not.toContain(CREDENTIAL);
  });
});

describe("pipelined requests on one connection (J1)", () => {
  const rq = (p: string) => `POST ${p} HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}`;
  const stub: http.RequestListener = (req, res) => { req.resume(); if (/stall/.test(req.url!)) { res.writeHead(200); res.write("x"); } else if (!/hang/.test(req.url!)) req.on("end", () => res.end("ok")); };
  const client = (port: number, text: string) => { const c = net.connect(port, "127.0.0.1"); const s = { c, closed: false, out: "" }; c.on("error", () => {}).on("close", () => (s.closed = true)).on("data", (d) => (s.out += d.toString("latin1"))); closers.push(() => c.destroy()); c.write(text); return s; };
  it("ends the queued request upstream and closes the client on revoke", async () => {
    const { proxy, seen } = await setUp(stub), t = proxy.issue();
    const s = client(proxy.port, rq(`/t/${t}/v1/messages?stall1`) + rq(`/t/${t}/v1/messages?hang2`));
    for (let i = 0; i < 100 && seen.length < 2; i++) await sleep(20);
    expect(seen.map((x) => x.url)).toEqual(["/v1/messages?stall1", "/v1/messages?hang2"]);
    proxy.revoke(t);
    await sleep(300);
    expect(seen.map((x) => x.closed)).toEqual([true, true]);
    expect(s.closed).toBe(true);
  });
  it("ends a revoked token's request queued behind another token's", async () => {
    const { proxy, seen } = await setUp(stub), keep = proxy.issue(), t = proxy.issue();
    client(proxy.port, rq(`/t/${keep}/v1/messages?stall1`) + rq(`/t/${t}/v1/messages?hang2`));
    for (let i = 0; i < 100 && seen.length < 2; i++) await sleep(20);
    proxy.revoke(t);
    await sleep(300);
    expect(seen[1].closed).toBe(true);
  });
  it("frees the slot of a queued request when the client disconnects", async () => {
    const { proxy, seen } = await setUp(stub, { maxConcurrent: 2 }), t = proxy.issue();
    const s = client(proxy.port, rq(`/t/${t}/v1/messages?stall1`) + rq(`/t/${t}/v1/messages?hang2`));
    for (let i = 0; i < 100 && seen.length < 2; i++) await sleep(20);
    s.c.destroy();
    await sleep(300);
    expect(seen.map((x) => x.closed)).toEqual([true, true]);
    const next = [3, 4].map((i) => client(proxy.port, rq(`/t/${t}/v1/messages?stall${i}`)));
    await sleep(300);
    expect(next.map((x) => x.out.slice(9, 12))).toEqual(["200", "200"]);
  });
});

describe("what a request may ask of the provider (no vendor-side egress)", () => {
  const msg = (content: unknown) => JSON.stringify({ model: "m", max_tokens: 9, messages: [{ role: "user", content }] });
  const img = (source: object) => ({ type: "image", source });
  const doc = (source: object) => ({ type: "document", source });
  const refused: [string, string][] = [
    ["not JSON", "x"], ["a JSON array", "[]"], ["JSON null", "null"], ["an empty body", ""],
    ...["web_search_20250305", "web_fetch_20250910", "code_execution_20250825", "bash_20250124", "text_editor_20250728", "memory_20250818", "tool_search_tool_regex_20251119", "mcp_toolset"].map(
      (type): [string, string] => [`server or vendor tool ${type}`, JSON.stringify({ model: "m", tools: [{ type, name: "x" }] })]),
    ["a client tool that code execution may call", JSON.stringify({ tools: [{ name: "x", input_schema: { type: "object" }, allowed_callers: ["code_execution_20250825"] }] })],
    ["a deferred tool (tool search)", JSON.stringify({ tools: [{ name: "x", input_schema: { type: "object" }, defer_loading: true }] })],
    ["tools that are not a list", JSON.stringify({ tools: { type: "web_search_20250305" } })],
    ...["mcp_servers", "container", "betas", "context_management", "compaction", "fallbacks", "thread", "workspace_id", "user_profile_id", "service_tier", "speed", "inference_geo", "diagnostics", "output_format", "__proto__", "extra"].map(
      (k): [string, string] => [`top-level ${k}`, `{"model":"m","${k}":[{"type":"url","url":"https://example.invalid","name":"x"}]}`]),
    ["an image by URL", msg([img({ type: "url", url: "https://example.invalid/a.png" })])],
    ["an image by file id", msg([img({ type: "file", file_id: "file_x" })])],
    ["a document by URL", msg([doc({ type: "url", url: "https://example.invalid/a.pdf" })])],
    ["a document by file id", msg([doc({ type: "file", file_id: "file_x" })])],
    ["a file id smuggled into a base64 source", msg([img({ type: "base64", media_type: "image/png", data: "AA==", file_id: "file_x" })])],
    ["a URL document inside a tool result", msg([{ type: "tool_result", tool_use_id: "t", content: [doc({ type: "url", url: "https://example.invalid/a.pdf" })] }])],
    ["a file image inside a content-source document", msg([doc({ type: "content", content: [img({ type: "file", file_id: "file_x" })] })])],
    ["a URL image in the system prompt", JSON.stringify({ system: [img({ type: "url", url: "https://example.invalid/a.png" })] })],
    ["a container upload block", msg([{ type: "container_upload", file_id: "file_x" }])],
    ["a server tool use block", msg([{ type: "server_tool_use", id: "s", name: "web_fetch", input: { url: "https://example.invalid" } }])],
    ["a message that is not an object", JSON.stringify({ messages: ["hi"] })],
    ["a null message", JSON.stringify({ messages: [null] })],
    ["a source of a type that is not inline, even with inline keys only", msg([img({ type: "url", media_type: "image/png", data: "https://example.invalid/a.png" })])],
    ["a file source with inline keys only", msg([doc({ type: "file", data: "file_x" })])],
    ["messages that are not a list", JSON.stringify({ messages: { role: "user", content: "hi" } })],
  ];
  it.each(refused)("refuses %s with 400 and sends nothing upstream", async (_name, body) => {
    const { proxy, seen } = await setUp(ok), t = proxy.issue();
    const r = await call(proxy.port, t, { body }).done;
    expect(r.status).toBe(400);
    expect(JSON.parse(r.body).error.type).toBe("proxy_refused");
    expect(r.body).not.toContain(t);
    expect(r.body).not.toContain(CREDENTIAL);
    expect(seen).toHaveLength(0);
  });
  it.each(["mcp-client-2025-11-20", "files-api-2025-04-14", "code-execution-2025-08-25", "web-fetch-2025-09-10", "", "a,b"])("refuses anthropic-beta %j with 400", async (beta) => {
    const { proxy, seen } = await setUp(ok);
    expect((await call(proxy.port, proxy.issue(), { headers: { "anthropic-beta": beta } }).done).status).toBe(400);
    expect(seen).toHaveLength(0);
  });
  it("never forwards duplicate keys: the upstream gets the body as the proxy read it", async () => {
    const { proxy, seen } = await setUp(ok), t = proxy.issue();
    expect((await call(proxy.port, t, { body: '{"tools":[],"tools":[{"type":"web_search_20250305","name":"w"}]}' }).done).status).toBe(400);
    expect((await call(proxy.port, t, { body: '{"tools":[{"type":"web_search_20250305","name":"w"}],"tools":[]}' }).done).status).toBe(200);
    expect(seen.map((s) => s.body)).toEqual(['{"tools":[]}']);
  });
  it("forwards a normal request byte for byte, with only the allowed headers", async () => {
    const { proxy, seen } = await setUp(ok);
    const body = JSON.stringify({
      model: "claude-x", max_tokens: 100, stream: true, metadata: { user_id: "u" }, stop_sequences: ["\n\nH:"], thinking: { type: "enabled", budget_tokens: 10 },
      output_config: { effort: "high" }, cache_control: { type: "ephemeral" }, tool_choice: { type: "auto" },
      system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
      tools: [{ name: "Bash", description: "d", input_schema: { type: "object", properties: { source: { type: "url" }, file_id: { type: "string" } } } }, { type: "custom", name: "Read", input_schema: { type: "object" }, strict: true }],
      messages: [
        { role: "user", content: "héllo  " },
        { role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "s" }, { type: "redacted_thinking", data: "d" }, { type: "tool_use", id: "toolu_1", name: "Bash", input: { source: { type: "url" } } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "out" }, img({ type: "base64", media_type: "image/png", data: "AA==" })] },
          doc({ type: "text", media_type: "text/plain", data: "plain" }), doc({ type: "content", content: [{ type: "text", text: "c" }] }), doc({ type: "base64", media_type: "application/pdf", data: "AA==" })] },
      ],
    });
    const r = await call(proxy.port, proxy.issue(), { body, headers: { "content-type": "application/json", accept: "application/json", "anthropic-version": "2023-06-01", "x-stainless-os": "MacOS", cookie: "c=1", authorization: "Bearer x", "x-api-key": "client-key", "anthropic-dangerous-direct-browser-access": "true", "user-agent": "ua" } }).done;
    expect(r.status).toBe(200);
    expect(seen[0].body).toBe(body);
    const h = seen[0].headers;
    expect(Object.keys(h).filter((k) => !["host", "connection"].includes(k)).sort()).toEqual(["accept", "anthropic-version", "content-length", "content-type", "x-api-key"]);
    expect(h).toMatchObject({ "x-api-key": CREDENTIAL, "content-length": String(Buffer.byteLength(body)), "content-type": "application/json", "anthropic-version": "2023-06-01", accept: "application/json" });
  });
  it("sends nothing upstream once the body is over the limit, even when what came before it is valid", async () => {
    const { proxy, seen } = await setUp(ok, { maxBodyBytes: 1000 });
    const r = await call(proxy.port, proxy.issue(), { body: (q) => { q.write("{}"); setTimeout(() => q.end(" ".repeat(999)), 50); } }).done;
    expect(r.status).toBe(413);
    await sleep(100);
    expect(seen).toHaveLength(0);
  });
  it("sends nothing upstream when the token is revoked after the body arrived and before it was checked", async () => {
    const { proxy, seen } = await setUp(ok), t = proxy.issue(), emit = http.IncomingMessage.prototype.emit;
    http.IncomingMessage.prototype.emit = function (this: http.IncomingMessage, ev: string, ...a: unknown[]) {
      if (ev === "end" && this.url?.startsWith(`/t/${t}/`)) proxy.revoke(t);
      return emit.call(this, ev, ...a);
    } as typeof emit;
    try {
      expect((await call(proxy.port, t).done).status).toBeUndefined();
    } finally { http.IncomingMessage.prototype.emit = emit; }
    await sleep(100);
    expect(seen).toHaveLength(0);
  });
  it("forwards count_tokens with the same rules", async () => {
    const { proxy, seen } = await setUp(ok), t = proxy.issue(), route = "/v1/messages/count_tokens";
    expect((await call(proxy.port, t, { route, body: msg("hi") }).done).status).toBe(200);
    expect((await call(proxy.port, t, { route, body: JSON.stringify({ model: "m", tools: [{ type: "web_fetch_20250910", name: "f" }] }) }).done).status).toBe(400);
    expect(seen.map((s) => s.url)).toEqual([route]);
  });
});
