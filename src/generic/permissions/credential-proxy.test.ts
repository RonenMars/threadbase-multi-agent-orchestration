import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startCredentialProxy, type ProxyLimits } from "./credential-proxy";

const CREDENTIAL = "synthetic-credential-for-tests-only";
const closers: (() => void)[] = [];
afterEach(() => { for (const c of closers.splice(0)) c(); });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Seen { method?: string; url?: string; key?: unknown; bytes: number; closed: boolean }
async function setUp(handler: http.RequestListener, limits?: Partial<ProxyLimits>) {
  const seen: Seen[] = [];
  const stub = http.createServer((req, res) => {
    const s: Seen = { method: req.method, url: req.url, key: req.headers["x-api-key"], bytes: 0, closed: false };
    seen.push(s);
    req.on("data", (d: Buffer) => (s.bytes += d.length));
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
function call(port: number, token: string, o: { route?: string; method?: string; body?: string | ((req: http.ClientRequest) => void); waitMs?: number } = {}) {
  const got: Got = { body: "", ended: "open" };
  const req = http.request({ host: "127.0.0.1", port, agent: false, method: o.method ?? "POST", path: `/t/${token}${o.route ?? "/v1/messages"}` });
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
  it("ends a request that is still being sent", async () => {
    const { proxy, seen } = await setUp(() => {});
    const t = proxy.issue(), c = call(proxy.port, t, { body: (r) => void r.write("{") });
    while (!seen.length) await sleep(10);
    proxy.revoke(t);
    expect((await c.done).ended).toBe("cut");
    await sleep(100);
    expect(seen[0].closed).toBe(true);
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
    const t = proxy.issue(), big = "x".repeat(1001);
    expect((await call(proxy.port, t, { body: (r) => { r.setHeader("content-length", big.length); r.write("x"); } }).done).status).toBe(413);
    expect(seen).toHaveLength(0);
    expect((await call(proxy.port, t, { body: (r) => { r.write(big.slice(0, 500)); setTimeout(() => r.end(big.slice(500)), 50); } }).done).status).toBe(413);
    expect(await call(proxy.port, t, { body: big.slice(1) }).done).toMatchObject({ status: 200, body: "fine" });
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
