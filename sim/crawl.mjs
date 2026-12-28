// Simulated crawlers for the server side: they ask for pages without running
// JavaScript, so only the proxy (proxy/) sees them, never the RUM.
// Every request carries x-fp-sim, so the proxy marks it ax.simulated = true.
// Usage: node sim/crawl.mjs --site https://…workers.dev/footprints-demo-shop/ [--log crawl.jsonl]
import { appendFileSync } from "node:fs";
import { request as http } from "node:http";
import { request as https } from "node:https";
import { PRODUCTS } from "../site/products.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
if (!args.site) {
  console.error("Usage: node sim/crawl.mjs --site <shop behind the proxy> [--log crawl.jsonl]");
  process.exit(1);
}
const SITE = args.site.replace(/\/?$/, "/");
const ROOT = new URL("/", SITE).href;

const ai = (name, version, link) => `Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ${name}/${version}; +${link}`;
// pages: product pages read; checkout: also follows the links to cart and checkout;
// burst: no pause between pages, so it runs into the proxy's rate limit.
const VISITORS = [
  { name: "GPTBot", ua: ai("GPTBot", "1.4", "https://openai.com/gptbot"), pages: 30, checkout: true, burst: true },
  { name: "OAI-SearchBot", ua: ai("OAI-SearchBot", "1.4", "https://openai.com/searchbot"), pages: 8 },
  { name: "ChatGPT-User", ua: ai("ChatGPT-User", "1.0", "https://openai.com/bot"), pages: 3, checkout: true },
  { name: "ClaudeBot", ua: ai("ClaudeBot", "1.0", "claudebot@anthropic.com"), pages: 10, checkout: true },
  { name: "Claude-SearchBot", ua: ai("Claude-SearchBot", "1.0", "https://www.anthropic.com"), pages: 6 },
  { name: "PerplexityBot", ua: ai("PerplexityBot", "1.0", "https://perplexity.ai/perplexitybot"), pages: 8 },
  { name: "Perplexity-User", ua: ai("Perplexity-User", "1.0", "https://perplexity.ai/perplexity-user"), pages: 2 },
  { name: "Googlebot", ua: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", pages: 10, checkout: true },
  { name: "python-requests", ua: "python-requests/2.32.0", pages: 5 },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function get(url, ua) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const req = (url.startsWith("https:") ? https : http)(url, { headers: { "user-agent": ua, "x-fp-sim": "1" }, timeout: 20000 }, (res) => {
      let bytes = 0;
      res.on("data", (d) => (bytes += d.length)).on("end", () => resolve({ status: res.statusCode, bytes, ms: Date.now() - started })).on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timeout"))).on("error", reject).end();
  });
}

async function crawl(v) {
  const products = Array.from({ length: v.pages }, (_, i) => `${SITE}product/${PRODUCTS[i % PRODUCTS.length].id}`);
  const urls = [`${ROOT}robots.txt`, `${ROOT}llms.txt`, SITE, ...products, ...(v.checkout ? [`${SITE}cart`, `${SITE}checkout`] : [])];
  const byStatus = {};
  for (const url of urls) {
    const entry = { at: new Date().toISOString(), crawler: v.name, url, ...(await get(url, v.ua).catch((e) => ({ status: 0, error: e.message }))) };
    if (args.log) appendFileSync(args.log, JSON.stringify(entry) + "\n");
    byStatus[entry.status] = (byStatus[entry.status] || 0) + 1;
    if (!v.burst) await sleep(300 + Math.random() * 900);
  }
  return { crawler: v.name, requests: urls.length, ...byStatus };
}

const results = await Promise.all(VISITORS.map(crawl));
console.table(results);
// Status 0 is a request that got no answer at all: the site is wrong or down.
if (results.some((r) => r[0])) process.exitCode = 1;
