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

const here = fileURLToPath(new URL(".", import.meta.url));
const BASE = "/footprints-demo-shop";
const HOME = readFileSync(`${here}../../docs/index.html`);
const PRODUCT = readFileSync(`${here}../../docs/product/SKY-130.html`);
const CHROME = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

const seenByOrigin = [];
const ingested = [];
let dynatraceStatus = 204;
// Fresh for every run: wrangler dev keeps the rate limit counters on disk.
const state = mkdtempSync(join(tmpdir(), "footprints-proxy-"));
let worker, shop, dynatrace, site;

const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));

before(async () => {
  shop = createServer((req, res) => {
    seenByOrigin.push(req);
    const path = req.url.split("?")[0];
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
    let text = "";
    req.on("data", (d) => (text += d)).on("end", () => {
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
      "--var", `ORIGIN:http://127.0.0.1:${shopPort}`, "--var", `DT_ENV_URL:http://127.0.0.1:${dtPort}/`, "--var", "DT_TOKEN:test-token",
      "--var", "BLOCK_EXTRA:OAI-SearchBot:prodotto"],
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
async function visit(path, userAgent, { method = "GET", headers = {} } = {}) {
  const from = ingested.length;
  const res = await new Promise((resolve, reject) => {
    // node:http, not fetch: fetch sets its own user agent and hides redirects and cookies.
    const req = httpRequest(site + path, { method, headers: { ...(userAgent ? { "user-agent": userAgent } : {}), ...headers } }, (r) => {
      const chunks = [];
      r.on("data", (d) => chunks.push(d)).on("end", () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject).end();
  });
  for (let i = 0; ingested.length === from && i < 100; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(ingested.length, from + 1, `one log record for ${path}`);
  return { ...res, sent: ingested[from], log: ingested[from].records[0] };
}

test("a person gets the shop unchanged; one record goes to Dynatrace", async () => {
  const r = await visit(`${BASE}/product/SKY-130?email=someone@example.com`, CHROME, { headers: { cookie: "dtCookie=secret", referer: "https://chatgpt.com/c/123" } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, PRODUCT);
  assert.equal(r.sent.url, "/api/v2/logs/ingest");
  assert.equal(r.sent.headers.authorization, "Api-Token test-token");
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
  assert.deepEqual(r.body, HOME);
});
