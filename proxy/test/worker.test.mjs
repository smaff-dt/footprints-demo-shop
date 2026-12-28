// The Worker in Cloudflare's own runtime (wrangler dev), between the built shop
// in docs/ served like GitHub Pages and a stand-in for Dynatrace.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import protobuf from "protobufjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const BASE = "/footprints-demo-shop";
const HOME = readFileSync(`${here}../../docs/index.html`);
const CSS = readFileSync(`${here}../../docs/shop.css`);
const PRODUCT = readFileSync(`${here}../../docs/product/SKY-130.html`);
const CHROME = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

// The part of opentelemetry-proto (trace/v1/trace.proto) that the Worker sends.
const { root } = protobuf.parse(`syntax = "proto3";
  message Request { repeated ResourceSpans resource_spans = 1; }
  message ResourceSpans { Resource resource = 1; repeated ScopeSpans scope_spans = 2; }
  message Resource { repeated KeyValue attributes = 1; }
  message ScopeSpans { Scope scope = 1; repeated Span spans = 2; }
  message Scope { string name = 1; }
  message Span { bytes trace_id = 1; bytes span_id = 2; string trace_state = 3; bytes parent_span_id = 4; string name = 5; int32 kind = 6;
    fixed64 start = 7; fixed64 end = 8; repeated KeyValue attributes = 9; repeated Event events = 11; Status status = 15; fixed32 flags = 16; }
  message Event { fixed64 time = 1; string name = 2; repeated KeyValue attributes = 3; }
  message Status { string message = 2; int32 code = 3; }
  message KeyValue { string key = 1; Value value = 2; }
  message Value { oneof value { string s = 1; bool b = 2; int64 i = 3; double d = 4; } }`, { keepCase: true });
const attrs = (list = []) => Object.fromEntries(list.map((a) => [a.key, Object.values(a.value)[0]]));
function decodeSpans(buffer) {
  const Request = root.lookupType("Request");
  const message = Request.toObject(Request.decode(buffer), { longs: Number });
  return message.resource_spans.flatMap((r) =>
    r.scope_spans[0].spans.map((s) => ({
      ...s, service: attrs(r.resource.attributes)["service.name"], attributes: attrs(s.attributes), ms: (s.end - s.start) / 1e6,
      events: (s.events || []).map((e) => ({ name: e.name, attributes: attrs(e.attributes) })),
      trace: s.trace_id.toString("hex"), id: s.span_id.toString("hex"), parent: s.parent_span_id?.toString("hex"),
    })),
  );
}

const traces = [];
const seenByOrigin = [];
const ingested = [];
let dynatraceStatus = 204;
// Fresh for every run: wrangler dev keeps the rate limit counters on disk.
const state = mkdtempSync(join(tmpdir(), "skyward-proxy-"));
let worker, shop, dynatrace, site;

const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));

before(async () => {
  shop = createServer((req, res) => {
    seenByOrigin.push(req);
    const path = req.url.split("?")[0];
    if (path === `${BASE}/shop.css`) return res.writeHead(200, { "content-type": "text/css; charset=utf-8" }).end(CSS);
    if (path === BASE) return res.writeHead(301, { location: `http://127.0.0.1:${shop.address().port}${BASE}/` }).end();
    const body = { [`${BASE}/`]: HOME, [`${BASE}/product/SKY-130`]: PRODUCT, [`${BASE}/checkout`]: PRODUCT }[path];
    if (!body) return res.writeHead(404, { "content-type": "text/html" }).end("<h1>404</h1>");
    if (req.headers["if-none-match"] === '"v1"') return res.writeHead(304, { etag: '"v1"' }).end();
    setTimeout(() => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-encoding": "gzip", etag: '"v1"' });
      res.end(req.method === "HEAD" ? undefined : gzipSync(body));
    }, 60);
  });
  dynatrace = createServer((req, res) => {
    const chunks = [];
    req.on("data", (d) => chunks.push(d)).on("end", () => {
      const body = Buffer.concat(chunks);
      if (req.url.endsWith("/v1/traces")) {
        traces.push({ headers: req.headers, spans: decodeSpans(body) });
        return res.writeHead(200).end();
      }
      const text = body.toString();
      ingested.push({ url: req.url, headers: req.headers, records: JSON.parse(text) });
      res.writeHead(dynatraceStatus).end();
    });
  });
  const [shopPort, dtPort] = [await listen(shop), await listen(dynatrace)];
  const port = 20000 + Math.floor(Math.random() * 20000);
  site = `http://127.0.0.1:${port}`;
  worker = spawn(
    process.execPath,
    [`${here}../node_modules/wrangler/bin/wrangler.js`, "dev", "--port", port, "--ip", "127.0.0.1", "--inspector-port", "0", "--show-interactive-dev-session=false", "--persist-to", state,
      "--var", `ORIGIN:http://127.0.0.1:${shopPort}`, "--var", `DT_ENV_URL:http://127.0.0.1:${dtPort}/`, "--var", "DT_TOKEN:dt0c01.test",
      "--var", "BLOCK_EXTRA:OAI-SearchBot:prodotto", "--var", "RISK_CHECK_SHARE:1", "--var", "RUM_TAG_SRC:https://rum.example/jstag/lense.js"],
    { cwd: `${here}..`, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1", HTTPS_PROXY: "", https_proxy: "", HTTP_PROXY: "", http_proxy: "" } },
  );
  let output = "";
  worker.stdout.on("data", (d) => (output += d));
  worker.stderr.on("data", (d) => (output += d));
  for (let i = 0; ; i++) {
    if (await fetch(`${site}/robots.txt`, { headers: { "user-agent": CHROME } }).then((r) => r.ok, () => false)) break;
    if (i > 120) throw new Error(`wrangler dev did not start:\n${output}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  // The log of that first request, or the first test would count it as its own.
  while (!ingested.length) await new Promise((r) => setTimeout(r, 20));
});

after(async () => {
  if (worker) {
    const exited = new Promise((r) => worker.once("exit", r));
    worker.kill("SIGTERM");
    await exited;
  }
  rmSync(state, { recursive: true, force: true });
  for (const server of [shop, dynatrace]) {
    server?.close();
    server?.closeAllConnections();
  }
});

/** Asks the Worker for a page and waits for the log record it sends. */
async function visit(path, userAgent, { method = "GET", headers = {}, body } = {}) {
  const from = ingested.length;
  const res = await new Promise((resolve, reject) => {
    // node:http, not fetch: fetch sets its own user agent and hides redirects and cookies.
    const req = httpRequest(site + path, { method, headers: { ...(userAgent ? { "user-agent": userAgent } : {}), ...headers } }, (r) => {
      const chunks = [];
      r.on("data", (d) => chunks.push(d)).on("end", () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject).end(body);
  });
  for (let i = 0; ingested.length === from && i < 100; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(ingested.length, from + 1, `one log record for ${path}`);
  return { ...res, sent: ingested[from], log: ingested[from].records[0] };
}

test("a person gets the shop, marked as having a backend; one record goes to Dynatrace", async () => {
  const r = await visit(`${BASE}/product/SKY-130?email=someone@example.com`, CHROME, { headers: { cookie: "dtCookie=secret", referer: "https://chatgpt.com/c/123" } });
  assert.equal(r.status, 200);
  // Only what tells the two uses apart: Lense's RUM frontend, never Footprints'.
  const original = PRODUCT.toString();
  const [footprintsTag] = original.match(/<script[^>]*jstag[^>]*><\/script>/);
  assert.equal(r.body.toString(), original
    .replace("<html ", '<html data-backend="on" ')
    .replace(footprintsTag, '<script type="text/javascript" src="https://rum.example/jstag/lense.js" crossorigin="anonymous"></script>')
    .replace('<link rel="stylesheet" href="../shop.css">', () => `<style>${CSS}</style>`)
    .replace("Demo store for testing Footprints.", "Demo store."));
  assert.equal(r.sent.url, "/api/v2/logs/ingest");
  assert.equal(r.sent.headers.authorization, "Api-Token dt0c01.test");
  assert.equal(r.log["http.response.status_code"], 200);
  assert.equal(r.log["http.response.body.size"], PRODUCT.length);
  assert.equal(r.log["ax.client.kind"], "browser");
  assert.equal(r.log["ax.page.group"], "prodotto");
  assert.equal(r.log["ax.simulated"], false);
  assert.equal(r.log["ax.referrer.host"], "chatgpt.com");
  assert.ok(r.log["ax.ttfb.ms"] >= 50, `ttfb ${r.log["ax.ttfb.ms"]}`);
  assert.ok(!("ax.crawler.provider" in r.log));
  assert.ok(!JSON.stringify(r.log).includes("someone@example.com"), "no query string in the log");
  assert.equal(seenByOrigin.at(-1).headers.cookie, undefined);
});

test("images and styles can be loaded by Session Replay, from another site", async () => {
  const r = await visit(`${BASE}/shop.css`, CHROME, { headers: { origin: "https://example.apps.dynatrace.com" } });
  assert.equal(r.status, 200);
  assert.equal(r.headers["access-control-allow-origin"], "*");
  assert.equal(r.headers["cross-origin-resource-policy"], "cross-origin");
  assert.equal((await visit(`${BASE}/`, CHROME)).headers["cross-origin-resource-policy"], undefined);
});

test("403: crawlers on the checkout, scripts on products, the demo rule", async () => {
  const before = seenByOrigin.length;
  const gpt = await visit(`${BASE}/checkout`, "compatible; GPTBot/1.4");
  assert.equal(gpt.status, 403);
  assert.equal(gpt.log["ax.block.rule"], "crawler-su-acquisto");
  assert.equal(gpt.log["ax.crawler.provider"], "openai");
  assert.equal(gpt.log["ax.crawler.family"], "addestramento");
  assert.ok(!("ax.ttfb.ms" in gpt.log));
  assert.equal((await visit(`${BASE}/product/SKY-130`, "python-requests/2.32.0")).log["ax.block.rule"], "strumenti-automatici");
  assert.equal((await visit(`${BASE}/product/SKY-130`, null)).status, 403);
  assert.equal((await visit(`${BASE}/product/SKY-130`, "compatible; OAI-SearchBot/1.4")).log["ax.block.rule"], "regola-demo");
  assert.equal(seenByOrigin.length, before, "blocked requests never reach the origin");
  assert.equal((await visit(`${BASE}/checkout`, "compatible; ChatGPT-User/1.0")).status, 200);
});

test("429: a crawler in a hurry, but never a person", async () => {
  const statuses = [];
  // More than twice the limit: some are refused even if a new minute starts halfway.
  for (let i = 0; i < 45; i++) statuses.push((await visit(`${BASE}/product/SKY-130`, "compatible; ClaudeBot/1.0")).status);
  assert.equal(statuses.filter((s) => s === 200).length + statuses.filter((s) => s === 429).length, 45);
  assert.ok(statuses.includes(429));
  const last = ingested.at(-1).records[0];
  assert.equal(last["ax.block.rule"], "limite-richieste");
  for (let i = 0; i < 25; i++) assert.equal((await visit(`${BASE}/`, CHROME)).status, 200);
});

test("files for agents, redirects, missing pages, other methods", async () => {
  const robots = await visit("/robots.txt", "compatible; PerplexityBot/1.0");
  assert.equal(robots.status, 200);
  assert.equal(robots.log["ax.page.group"], "file_agenti");
  assert.equal((await visit("/llms.txt", "compatible; PerplexityBot/1.0")).status, 404);
  assert.equal((await visit("/", CHROME)).headers.location, `${BASE}/`);
  assert.equal((await visit(BASE, CHROME)).headers.location, `${BASE}/`);
  assert.equal((await visit(`${BASE}/nope`, CHROME)).status, 404);
  assert.equal((await visit(`${BASE}/%2e%2e/other-repo/`, CHROME)).status, 404);
  assert.equal((await visit(`${BASE}/`, CHROME, { method: "POST" })).status, 405);
  assert.equal((await visit(`${BASE}/`, CHROME, { method: "HEAD" })).status, 200);
  const cached = await visit(`${BASE}/`, CHROME, { headers: { "if-none-match": '"v1"' } });
  assert.equal(cached.status, 304);
  assert.equal(cached.body.length, 0);
});

test("simulated visits: the visit id follows the browser through a cookie", async () => {
  const entry = await visit(`${BASE}/?fp_visit=abc-123`, CHROME);
  assert.equal(entry.log["ax.visit"], "abc-123");
  assert.equal(entry.log["ax.simulated"], true);
  const cookie = entry.headers["set-cookie"][0];
  assert.match(cookie, /^fp_visit=abc-123;/);
  assert.equal((await visit(`${BASE}/product/SKY-130`, CHROME, { headers: { cookie: cookie.split(";")[0] } })).log["ax.visit"], "abc-123");
  const bad = await visit(`${BASE}/?fp_visit=a%0d%0aSet-Cookie:x`, CHROME);
  assert.equal(bad.headers["set-cookie"], undefined);
  assert.equal((await visit(`${BASE}/`, "compatible; Googlebot/2.1", { headers: { "x-fp-sim": "1" } })).log["ax.simulated"], true);
});

test("the shop keeps working when Dynatrace refuses the logs", async () => {
  dynatraceStatus = 401;
  const r = await visit(`${BASE}/`, CHROME);
  dynatraceStatus = 204;
  assert.equal(r.status, 200);
  assert.ok(r.body.includes("Skyward"));
});

const CART = { items: [{ id: "SKY-130", qty: 2 }, { id: "BK-ATLAS", qty: 1 }] };
const TYPED = { keystrokes: 80, typingMs: 14000 };
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const RUM = { traceparent: `00-${TRACE_ID}-00f067aa0ba902b7-01`, tracestate: "abc-123@dt=dtr;session" };

/** Posts to the shop API → the answer, the log record and the spans of its trace. */
async function api(route, data, { userAgent = CHROME, headers = {}, method = "POST" } = {}) {
  const from = traces.length;
  const r = await visit(`${BASE}/api/${route}`, userAgent, { method, headers: { "content-type": "application/json", ...headers }, body: typeof data === "string" ? data : data && JSON.stringify(data) });
  for (let i = 0; traces.length === from && i < 100; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(traces.length, from + 1);
  return { ...r, json: JSON.parse(r.body), spans: traces[from].spans, sent: traces[from] };
}

test("an order typed by a person: 200, one trace through three services, from the browser's own", async () => {
  const r = await api("checkout", { ...CART, form: TYPED }, { headers: RUM });
  assert.equal(r.status, 200);
  assert.equal(r.json.total, 1087);
  assert.match(r.json.order, /^FP-/);
  assert.equal(r.sent.headers["content-type"], "application/x-protobuf");
  assert.deepEqual([...new Set(r.spans.map((s) => s.service))].sort(), ["skyward-cart", "skyward-checkout", "skyward-payment"]);
  assert.ok(r.spans.every((s) => s.trace === TRACE_ID && s.trace_state === RUM.tracestate));
  const entry = r.spans.find((s) => s.parent === "00f067aa0ba902b7");
  assert.equal(entry.service, "skyward-checkout");
  assert.equal(entry.kind, 2);
  assert.equal(entry.attributes["http.response.status_code"], 200);
  assert.equal(entry.attributes["order.value"], 1087);
  assert.ok(entry.ms >= 100, `entry span ${entry.ms} ms`);
  for (const s of r.spans) if (s !== entry) assert.ok(r.spans.some((p) => p.id === s.parent), `${s.name} has its parent`);
  assert.ok(!r.spans.some((s) => s.status));
  assert.equal(r.log.trace_id, TRACE_ID);
  assert.equal(r.log.span_id, entry.id);
  assert.equal(r.log["ax.page.group"], "api");
});

test("the same order filled in by an agent: 500, and the trace says why", async () => {
  const r = await api("checkout", { ...CART, form: { keystrokes: 0, typingMs: 0 } });
  assert.equal(r.status, 500);
  assert.ok(!r.body.includes("typing"), "the cause is not told to the caller");
  const failed = r.spans.filter((s) => s.status?.code === 2);
  assert.deepEqual(failed.map((s) => `${s.service} ${s.name}`).sort(), [
    "skyward-checkout POST /api/checkout", "skyward-checkout POST /authorize", "skyward-payment POST /authorize", "skyward-payment risk.score",
  ]);
  const exceptions = r.spans.flatMap((s) => s.events.map((e) => ({ span: s.name, ...e.attributes })));
  assert.deepEqual(exceptions, [{ span: "risk.score", "exception.type": "RiskScoreError", "exception.message": "Cannot score the order: typing speed is not a number" }]);
  assert.match(r.log.trace_id, /^[0-9a-f]{32}$/);
});

test("shop API: cart price, out of stock, bad requests, coupon, bots", async () => {
  assert.equal((await api("cart", CART)).json.total, 1087);
  const gone = await api("checkout", { items: [{ id: "DOB-200", qty: 1 }], form: TYPED });
  assert.equal(gone.status, 409);
  assert.ok(!gone.spans.some((s) => s.status), "a 4xx is not a failure of the service");
  for (const bad of ["not json", {}, { items: [{ id: "NOPE", qty: 1 }] }, { items: [{ id: "SKY-130", qty: -1 }] }, "null"]) assert.equal((await api("checkout", bad)).status, 400);
  assert.equal((await api("coupon?code=X", undefined, { method: "GET" })).status, 404);
  assert.equal((await api("checkout", undefined, { method: "GET" })).status, 405);
  const before = traces.length;
  assert.equal((await visit(`${BASE}/api/checkout`, "python-requests/2.32.0", { method: "POST" })).status, 403);
  assert.equal((await visit(`${BASE}/api/nope`, CHROME)).status, 404);
  assert.equal(traces.length, before);
  assert.equal((await api("checkout", { ...CART, form: TYPED }, { userAgent: "compatible; ChatGPT-User/1.0" })).status, 200, "the user agent does not matter");
});
