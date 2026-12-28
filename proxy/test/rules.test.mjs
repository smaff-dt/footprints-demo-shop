import { test } from "node:test";
import assert from "node:assert/strict";
import { inRollout, riskScore } from "../src/shop-api.mjs";
import { blockRule, identify, inRanges, isRateLimited, pageGroup, parseIp, parseRanges } from "../src/rules.mjs";

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const ua = (name) => `Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ${name}/1.0; +https://example.com`;

test("identify: AI crawlers by family, other bots, tools, browsers", () => {
  assert.equal(identify(ua("GPTBot")).family, "addestramento");
  assert.equal(identify(ua("OAI-SearchBot")).family, "ricerca");
  assert.equal(identify(ua("ChatGPT-User")).family, "per_utente");
  assert.equal(identify(ua("Claude-SearchBot")).provider, "anthropic");
  assert.deepEqual(identify("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"), { kind: "bot", name: "Googlebot" });
  assert.equal(identify("python-requests/2.32.0").kind, "strumento");
  assert.equal(identify("curl/8.5.0").name, "curl");
  assert.equal(identify("node").kind, "strumento");
  assert.equal(identify(null).kind, "strumento");
  assert.equal(identify(CHROME).kind, "browser");
});

test("pageGroup", () => {
  const base = "/footprints-demo-shop";
  const cases = {
    "/footprints-demo-shop/": "home",
    "/footprints-demo-shop": "home",
    "/footprints-demo-shop/product/SKY-130": "prodotto",
    "/footprints-demo-shop/product/SKY-130.html": "prodotto",
    "/footprints-demo-shop/cart": "carrello",
    "/footprints-demo-shop/checkout": "checkout",
    "/footprints-demo-shop/order-confirmed": "ordine",
    "/footprints-demo-shop/img/SKY-130.svg": "risorsa",
    "/footprints-demo-shop/api/coupon": "api",
    "/footprints-demo-shop-2/cart": "altro",
    "/robots.txt": "file_agenti",
    "/.well-known/ucp": "file_agenti",
    "/wp-admin": "altro",
  };
  for (const [path, group] of Object.entries(cases)) assert.equal(pageGroup(path, base), group, path);
});

test("blockRule: crawlers read, agents acting for a person buy, scripts do neither", () => {
  assert.equal(blockRule(identify(ua("GPTBot")), "prodotto"), null);
  assert.equal(blockRule(identify(ua("GPTBot")), "checkout"), "crawler-su-acquisto");
  assert.equal(blockRule(identify(ua("ChatGPT-User")), "checkout"), null);
  assert.equal(blockRule(identify("curl/8.5.0"), "home"), null); // the visitors workflow checks the home with curl
  assert.equal(blockRule(identify("curl/8.5.0"), "prodotto"), "strumenti-automatici");
  assert.equal(blockRule(identify(CHROME), "checkout"), null);
  assert.equal(blockRule(identify(ua("OAI-SearchBot")), "prodotto", "GPTBot:home, oai-searchbot:prodotto"), "regola-demo");
});

test("isRateLimited: never people or their agents, never images", () => {
  assert.equal(isRateLimited(identify(ua("ChatGPT-User")), "prodotto"), false);
  assert.equal(isRateLimited(identify(CHROME), "prodotto"), false);
  assert.equal(isRateLimited(identify(ua("GPTBot")), "risorsa"), false);
  assert.equal(isRateLimited(identify(ua("GPTBot")), "prodotto"), true);
});

test("IP ranges", () => {
  const ranges = parseRanges({ prefixes: [{ ipv4Prefix: "216.73.216.0/22" }, { ipv4Prefix: "34.162.230.222/32" }, { ipv6Prefix: "2001:db8::/32" }] });
  assert.equal(inRanges("216.73.219.255", ranges), true);
  assert.equal(inRanges("216.73.220.0", ranges), false);
  assert.equal(inRanges("34.162.230.222", ranges), true);
  assert.equal(inRanges("2001:db8:1::5", ranges), true);
  assert.equal(inRanges("2001:db9::1", ranges), false);
  assert.equal(inRanges("not an ip", ranges), false);
  assert.equal(parseIp("::1").value, 1n);
  assert.equal(parseIp("300.1.1.1"), null);
});

test("risk check: a person typing passes, a form filled in one go breaks it", () => {
  assert.equal(riskScore({ keystrokes: 80, typingMs: 14000 }), 0);
  assert.equal(riskScore({ keystrokes: 80, typingMs: 800 }), 0.9);
  assert.throws(() => riskScore({ keystrokes: 0, typingMs: 0 }), /not a number/);
  assert.throws(() => riskScore(undefined), /not a number/);
});

test("rollout: same visit, same answer; about the share asked for", () => {
  const visits = Array.from({ length: 2000 }, () => crypto.randomUUID());
  const on = visits.filter((v) => inRollout(v, 0.6));
  assert.ok(on.every((v) => inRollout(v, 0.6)));
  assert.ok(Math.abs(on.length / 2000 - 0.6) < 0.06, String(on.length));
  assert.equal(visits.some((v) => inRollout(v, 0)), false);
  assert.equal(visits.every((v) => inRollout(v, 1)), true);
});
