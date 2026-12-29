// Simulated visitors for the demo shop. Each visit is a fresh browser (a new
// Dynatrace session) that behaves by the probabilities in sim/config.json:
// window size, how far it scrolls, what it clicks (at a random spot inside the
// element, like a person), and whether it buys. Everything it really did is
// appended to a log, one JSON line per visit: the ground truth sim/report.mjs
// compares with Footprints.
//
// Some visitors are AI agents (sim/config.json, "actors" and "agents"): they
// move like software, not like people. Every visit logs who it really was
// (actor, profile), so a people/agent classifier can be checked against it.
// Some visitors use the shop assistant first (sim/config.json, "assistant"),
// logged as assistant: { page, question, typed, understood, recommended, claimedAdd, inCart }.
// Some people arrive from an AI answer (sim/config.json, "aiReferral"): the AI
// assistant is the referrer, logged as aiReferral: "chatgpt" and so on.
// Every visit enters with ?fp_visit=<log id> and logs the Dynatrace cookies,
// so each log line can be joined to its Dynatrace session.
//
// Usage: node sim/visit.mjs --site https://<owner>.github.io/footprints-demo-shop/ [--visits 25] [--log logs/visits.jsonl]
//        [--actor person|agent-declared|agent-undeclared]   (forces one kind of visitor, for testing)
import { chromium } from "playwright";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
const config = JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf8"));
const SITE = (args.site || "http://localhost:8300/").replace(/\/?$/, "/");
const VISITS = Number(args.visits || config.visitsPerRun);
const PARALLEL = Number(args.parallel || config.parallel);
const LOG = args.log || "logs/visits.jsonl";
const QUIET = !!process.env.QUIET;
const FORCED_ACTOR = args.actor;
// Visits to a local copy are tests: they still reach Dynatrace through the RUM tag, so mark them.
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(SITE);

/** person, agent-declared or agent-undeclared, by the shares in config.actors. */
function pickActor() {
  const r = Math.random();
  const d = config.actors["agent-declared"];
  const u = config.actors["agent-undeclared"];
  return r < d ? "agent-declared" : r < d + u ? "agent-undeclared" : "person";
}
const AGENT_PROFILE = { "agent-declared": "declared", "agent-undeclared": "undeclared" };
/** Adds a query parameter, keeping the ones already there. */
const withParam = (url, key, value) => url + (url.includes("?") ? "&" : "?") + `${key}=${encodeURIComponent(value)}`;

const UA = {
  desktop: [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
  ],
  iphone: ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1"],
  android: ["Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36"],
};

/**
 * Client hints (navigator.userAgentData, Sec-CH-UA) that match a Chrome user agent:
 * without them Chromium keeps announcing its own brand and version, whatever the
 * user agent says. Other user agents (Safari, ChatGPT-User) keep Chromium's hints.
 */
function clientHints(ua) {
  const chrome = /Chrome\/(\d+)/.exec(ua);
  if (!chrome) return null;
  const major = chrome[1];
  const platform = /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : "Linux";
  const mobile = /Mobile/.test(ua);
  return {
    brands: [
      { brand: "Google Chrome", version: major },
      { brand: "Chromium", version: major },
      { brand: "Not_A Brand", version: "24" },
    ],
    fullVersionList: [
      { brand: "Google Chrome", version: `${major}.0.0.0` },
      { brand: "Chromium", version: `${major}.0.0.0` },
      { brand: "Not_A Brand", version: "24.0.0.0" },
    ],
    fullVersion: `${major}.0.0.0`,
    platform,
    platformVersion: platform === "Android" ? "14.0.0" : platform === "macOS" ? "15.5.0" : "19.0.0",
    architecture: mobile ? "" : platform === "macOS" ? "arm" : "x86",
    bitness: mobile ? "" : "64",
    model: /Pixel 8/.test(ua) ? "Pixel 8" : "",
    mobile,
    wow64: false,
  };
}

const rnd = Math.random;
const chance = (p) => rnd() < p;
const between = (a, b) => a + rnd() * (b - a);
const pick = (list) => list[Math.floor(rnd() * list.length)];
function weighted(items) {
  const total = items.reduce((s, i) => s + i.weight, 0);
  let r = rnd() * total;
  for (const i of items) if ((r -= i.weight) <= 0) return i;
  return items[items.length - 1];
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pause = () => sleep(between(config.pause.minMs, config.pause.maxMs));

/** What the page keeps track of: how far down the visitor saw. */
const TRACK_SCRIPT = `
  window.__fpMax = 0;
  const seen = () => { window.__fpMax = Math.max(window.__fpMax, window.scrollY + window.innerHeight); };
  addEventListener("scroll", seen, { passive: true });
  addEventListener("load", seen);
`;

/** Where every element the report cares about is, keyed by a stable name. */
function boxesInPage() {
  const out = {};
  const add = (key, el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return;
    out[key] = [Math.round(r.left + scrollX), Math.round(r.top + scrollY), Math.round(r.width), Math.round(r.height)];
  };
  const productOf = (a) => (a.getAttribute("href") || "").split("/").pop();
  document.querySelectorAll("[id]").forEach((el) => {
    if (["cart-count", "variant-note", "cookie-banner", "newsletter-thanks", "coupon-message", "cart-body", "cart-total"].includes(el.id)) return;
    add(el.id, el);
  });
  document.querySelectorAll(".main-nav a").forEach((a) => add("nav:" + a.textContent.trim(), a));
  document.querySelectorAll(".category").forEach((a) => add("category:" + a.textContent.trim(), a));
  document.querySelectorAll(".grid .card").forEach((a) => add("card:" + productOf(a), a));
  document.querySelectorAll(".site-footer a").forEach((a) => add("footer:" + a.textContent.trim(), a));
  return out;
}

async function visit(n) {
  const actor = FORCED_ACTOR || pickActor();
  const agent = AGENT_PROFILE[actor] ? config.agents[AGENT_PROFILE[actor]] : null;
  // Agents: a window from their own set, with a user agent that matches it.
  const agentSize = agent ? weighted(agent.viewports) : null;
  const mobile = agent ? !!agentSize.mobile : chance(1 - config.devices.desktopShare);
  const size = agent ? agentSize : weighted(mobile ? config.devices.mobile : config.devices.desktop);
  const ua = agent ? (mobile ? agent.userAgentMobile : agent.userAgent) : pick(UA[mobile ? size.ua : "desktop"]);
  const scriptScroll = !!(agent && agent.scriptScroll && chance(agent.scriptScroll.share));
  const browser = await browserFor(ua);
  const ctx = await browser.newContext({
    viewport: { width: size.width, height: size.height },
    isMobile: mobile,
    hasTouch: mobile,
    deviceScaleFactor: mobile ? 3 : 1,
    userAgent: ua,
    locale: "en-US",
  });
  await ctx.addInitScript(TRACK_SCRIPT);
  const page = await ctx.newPage();
  const hints = clientHints(ua);
  if (hints) {
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Emulation.setUserAgentOverride", { userAgent: ua, acceptLanguage: "en-US", userAgentMetadata: hints });
  }
  const log = {
    id: randomUUID(),
    at: new Date().toISOString(),
    actor,
    profile: agent ? AGENT_PROFILE[actor] : mobile ? "person-mobile" : "person-desktop",
    ...(LOCAL ? { tag: "local-test" } : {}),
    mobile,
    width: size.width,
    height: size.height,
    ...(scriptScroll ? { scriptScroll: true } : {}),
    views: [],
    converted: false,
  };
  const agentPause = () => (agent ? sleep(between(agent.pause.minMs, agent.pause.maxMs)) : pause());
  let view = null;
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  // Local runs check that nothing the shop or Dynatrace sees says "Headless".
  let headlessRequests = 0;
  let rumHints = null;
  if (LOCAL) page.on("request", (r) => {
    const h = r.headers();
    if (/headless/i.test(`${h["user-agent"]} ${h["sec-ch-ua"]}`)) headlessRequests++;
    if (/dynatrace/.test(r.url()) && h["sec-ch-ua"]) rumHints = h["sec-ch-ua"];
  });

  const pathOf = (url) => {
    const p = url.startsWith(SITE) ? "/" + url.slice(SITE.length) : new URL(url).pathname;
    return p.split("#")[0].split("?")[0] || "/";
  };
  async function enter() {
    await page.waitForLoadState("load");
    await sleep(between(700, 1400)); // pictures arrive, the visitor looks
    view = { path: pathOf(page.url()), at: Date.now(), events: [], maxBottom: 0, boxes: {} };
    log.views.push(view);
  }
  async function record() {
    // Before leaving a page: how far it was seen, and where things were.
    try {
      const r = await page.evaluate(`({ max: window.__fpMax || 0, boxes: (${boxesInPage.toString()})() })`);
      view.maxBottom = Math.max(view.maxBottom, Math.round(r.max));
      view.boxes = r.boxes;
    } catch {
      // the page is already gone
    }
  }
  async function scrollTo(y) {
    const target = Math.max(0, y - size.height * between(0.3, 0.6));
    for (let guard = 0; guard < 60; guard++) {
      const now = await page.evaluate("scrollY");
      if (Math.abs(now - target) < 80) break;
      const step = Math.sign(target - now) * Math.min(Math.abs(target - now), between(250, 500));
      await page.mouse.wheel(0, step);
      await sleep(between(120, 320));
      if ((await page.evaluate("scrollY")) === now) break; // bottom of the page
    }
    await sleep(between(300, 900));
  }
  /** Where a section starts on the page (waits for it to be there). */
  async function topOf(selector, offset) {
    await page.locator(selector).first().waitFor({ state: "attached", timeout: 4000 }).catch(() => {});
    return page.evaluate(([sel, off]) => {
      const el = document.querySelector(sel);
      return el ? el.getBoundingClientRect().top + scrollY + off : scrollY;
    }, [selector, offset]);
  }
  async function scrollToBottom() {
    await scrollTo(await page.evaluate("document.documentElement.scrollHeight"));
  }
  /** Clicks a random spot inside the element (5–95% of its box), as a person would. */
  async function click(selector, key, { times = 1, gapMs = [120, 300], kind = "click" } = {}) {
    const el = page.locator(selector).first();
    if (!(await el.isVisible().catch(() => false))) return false;
    if (agent) {
      // An agent jumps to the element (no wheel) and clicks near its centre, with no mouse path.
      await el.scrollIntoViewIfNeeded().catch(() => {});
      const b = await el.boundingBox();
      if (!b) return false;
      const jx = Math.min(agent.clickJitterPx || 0, b.width / 2 - 1);
      const jy = Math.min(agent.clickJitterPx || 0, b.height / 2 - 1);
      const ax = b.x + b.width / 2 + between(-jx, jx);
      const ay = b.y + b.height / 2 + between(-jy, jy);
      await page.mouse.click(ax, ay);
      const asy = await page.evaluate("scrollY").catch(() => 0);
      view.events.push({ kind, key, times: 1, x: Math.round(ax), y: Math.round(ay + asy), t: Date.now() - view.at });
      return true;
    }
    const box0 = await el.boundingBox();
    await scrollTo((await page.evaluate("scrollY")) + box0.y);
    // The spot must be on the element itself, not on something over it (the
    // sticky header, the cookie bar): else the log would say a click happened
    // where it did not.
    let x, y;
    for (let attempt = 0; ; attempt++) {
      const box = await el.boundingBox();
      if (!box) return false;
      x = box.x + box.width * between(0.05, 0.95);
      y = box.y + box.height * between(0.05, 0.95);
      const onIt = await el.evaluate((node, [px, py]) => {
        const hit = document.elementFromPoint(px, py);
        return !!hit && (node === hit || node.contains(hit));
      }, [x, y]);
      if (onIt) break;
      if (attempt === 4) return false;
      await el.evaluate((node) => node.scrollIntoView({ block: "center" }));
      await sleep(between(200, 400));
    }
    await page.mouse.move(x, y, { steps: 5 });
    for (let i = 0; i < times; i++) {
      // A person holds the button down for a moment.
      await page.mouse.click(x + between(-2, 2), y + between(-2, 2), { delay: press() });
      if (i < times - 1) await sleep(between(gapMs[0], gapMs[1]));
    }
    const sy = await page.evaluate("scrollY").catch(() => 0);
    view.events.push({ kind, key, times, x: Math.round(x), y: Math.round(y + sy), t: Date.now() - view.at });
    return true;
  }
  async function type(selector, key, text) {
    if (!(await click(selector, key, { kind: "type" }))) return false;
    // People type key by key; an agent fills the whole field in one go.
    if (agent) await page.locator(selector).first().fill(text);
    else
      for (const ch of text) {
        await page.keyboard.press(ch, { delay: press() }); // key down … key up
        await sleep(between(30, 100));
      }
    return true;
  }
  /** Clicks something that loads another page. */
  async function go(selector, key) {
    await record();
    const ok = await click(selector, key);
    if (!ok) return false;
    const failed = page.locator("#checkout-message:not(:empty)");
    await Promise.race([
      page.waitForURL((u) => pathOf(u.toString()) !== view.path || u.toString().includes("#"), { timeout: 8000 }),
      ...(key === "place-order" ? [failed.waitFor({ timeout: 8000 })] : []),
    ]).catch(() => {});
    if (key === "place-order" && (await failed.isVisible().catch(() => false))) {
      log.checkoutError = true; // the backend refused the order
      await sleep(between(2500, 4000)); // reads the message: long enough for Session Replay to show it
    }
    if (pathOf(page.url()) !== view.path) await enter();
    return true;
  }

  async function home() {
    const H = config.home;
    // How far this visitor will get on the home page.
    const reach = { hero: true };
    for (const s of ["categories", "bestSellers", "benefits", "newsletter", "footer"]) {
      if (!chance(H.reach[s])) break;
      reach[s] = true;
    }
    await pause();
    if (chance(H.click.heroCta)) return go("#hero-cta", "hero-cta");
    if (chance(H.click.heroSecondary)) {
      await click("#hero-secondary", "hero-secondary");
      reach.bestSellers = true;
      await pause();
    }
    if (chance(H.click.nav)) {
      const i = Math.floor(rnd() * 4);
      if (await page.locator(".main-nav a").nth(i).isVisible()) return go(`.main-nav a >> nth=${i}`, "nav:" + (await page.locator(".main-nav a").nth(i).textContent({ timeout: 3000 })).trim());
    }
    if (chance(H.click.search)) {
      if (await type("#search", "search", pick(["dobsonian", "binoculars", "moon filter", "eyepiece"]))) {
        await page.keyboard.press("Enter");
        await pause();
      }
    }
    if (reach.categories) {
      await scrollTo(await topOf(".categories", 0));
      if (chance(H.click.category)) {
        const i = Math.floor(rnd() * 4);
        return go(`.category >> nth=${i}`, "category:" + (await page.locator(".category").nth(i).textContent({ timeout: 3000 })).trim());
      }
    }
    if (reach.bestSellers) {
      await scrollTo(await topOf("#best-sellers", 200));
      if (chance(H.click.product)) {
        // Earlier cards are clicked more, as on real shops.
        const k = weighted(H.click.productWeights.map((w, idx) => ({ weight: w, idx }))).idx;
        const href = await page.locator("#best-sellers .card").nth(k).getAttribute("href");
        return go(`#best-sellers .card >> nth=${k}`, "card:" + href.split("/").pop());
      }
    }
    if (reach.benefits) await scrollTo(await topOf(".benefits", 100));
    if (reach.newsletter) {
      await scrollTo(await topOf(".newsletter", 100));
      if (chance(H.click.newsletter)) {
        await type("#newsletter-email", "newsletter-email", `visitor${Math.floor(rnd() * 1e6)}@example.com`);
        await click("#newsletter-submit", "newsletter-submit");
        await pause();
      }
    }
    if (reach.footer) {
      await scrollToBottom();
      if (chance(H.click.footer)) {
        const links = page.locator(".site-footer a");
        const i = Math.floor(rnd() * (await links.count()));
        return go(`.site-footer a >> nth=${i}`, "footer:" + (await links.nth(i).textContent({ timeout: 3000 })).trim());
      }
    }
    await pause();
    return false;
  }

  let productPages = 0;
  async function product() {
    const P = config.product;
    productPages++;
    await pause();
    if (chance(P.variant)) {
      // The page takes 450 ms to react to this click.
      const id = pick(["variant-large", "variant-pro"]);
      if (await click("#" + id, id)) await pause();
    }
    if (chance(P.sizeGuide)) {
      const rage = chance(P.sizeGuideRage);
      await click("#size-guide", "size-guide", rage ? { times: 4, gapMs: [150, 300], kind: "rage" } : {});
      await pause();
    }
    if (chance(P.reviews)) await scrollTo(await topOf(".reviews", 200));
    if (await outOfStock()) {
      // Cannot buy it: leave, or look at something similar.
      if (chance(config.outOfStock.leavePerson)) return false;
      const k = Math.floor(rnd() * 5);
      const href = await page.locator(".grid .card").nth(k).getAttribute("href");
      return go(`.grid .card >> nth=${k}`, "card:" + href.split("/").pop());
    }
    if (chance(P.addToCart)) return go("#add-to-cart", "add-to-cart");
    if (productPages < P.maxProductPages && chance(P.related)) {
      const k = Math.floor(rnd() * 5);
      const href = await page.locator(".grid .card").nth(k).getAttribute("href");
      return go(`.grid .card >> nth=${k}`, "card:" + href.split("/").pop());
    }
    await pause();
    return false;
  }

  /** The cart is empty: the visitor came here because the assistant said it added a product it could not. */
  async function emptyCart() {
    const text = await page.locator("#cart-body").first().innerText({ timeout: 3000 }).catch(() => "");
    if (!/empty/i.test(text)) return false;
    log.emptyCart = true;
    return true;
  }

  /**
   * The shop assistant, on the page the visitor landed on: opens it, picks a
   * suggestion or types a question, and may accept its Add to cart (which
   * takes the visitor to the cart). True when the visitor is now on the cart.
   */
  async function useAssistant() {
    const A = config.assistant;
    if (!A || !chance(A.use[actor] || 0)) return false;
    const rec = { page: view.path };
    log.assistant = rec;
    const wait = () => (agent ? agentPause() : pause());
    await wait();
    if (!(await click("#assistant-open", "assistant-open"))) {
      rec.failed = "no assistant button";
      return false;
    }
    await sleep(between(300, 700));
    rec.typed = chance(agent ? A.typeOwnQuestion.agent : A.typeOwnQuestion.person);
    if (rec.typed) {
      rec.question = pick(A.questions);
      await type("#assistant-input", "assistant-input", rec.question);
      await click("#assistant-send", "assistant-send");
    } else {
      const chips = page.locator(".assistant-chip");
      const k = Math.floor(rnd() * (await chips.count()));
      rec.question = await chips.nth(k).getAttribute("data-question");
      await click(`.assistant-chip >> nth=${k}`, "assistant-chip");
    }
    // The answer takes as long as the model does: a person waits so long, then
    // closes the assistant; an agent waits longer.
    const answered = async (before) => {
      const t0 = Date.now();
      const patience = agent ? A.patienceMs.agent : between(A.patienceMs.person[0], A.patienceMs.person[1]);
      const ok = await page
        .waitForFunction((n) => document.querySelectorAll("#assistant-log .bot:not(.typing)").length > n, before, { timeout: patience })
        .then(() => true)
        .catch(() => false);
      rec.waitedMs = (rec.waitedMs || 0) + (Date.now() - t0);
      return ok;
    };
    const botCount = () => page.locator("#assistant-log .bot:not(.typing)").count().catch(() => 0);
    if (!(await answered(await botCount()))) {
      rec.gaveUpWaiting = true;
      await click("#assistant-close", "assistant-close");
      return false;
    }
    await sleep(between(400, 900));
    const view_ = page.locator("#assistant-view");
    if (!(await view_.isVisible().catch(() => false))) {
      rec.understood = false;
      await wait();
      await click("#assistant-close", "assistant-close");
      return false;
    }
    rec.understood = true;
    rec.recommended = (await view_.getAttribute("href")).split("/").pop();
    // A wrong answer (not the product the question asked for): ask again, give up, or go on with it.
    const expected = A.expected && A.expected[rec.question];
    if (expected && rec.recommended !== expected) {
      rec.wrongAnswer = rec.recommended;
      const r = rnd();
      if (r < A.afterWrongAnswer.askAgain) {
        rec.askedAgain = true;
        await wait();
        const before = await botCount();
        await type("#assistant-input", "assistant-input", "Not that. I asked for: " + rec.question);
        await click("#assistant-send", "assistant-send");
        if (!(await answered(before))) {
          rec.gaveUpWaiting = true;
          await click("#assistant-close", "assistant-close");
          return false;
        }
        await sleep(between(400, 900));
        rec.recommended = (await page.locator("#assistant-view").getAttribute("href").catch(() => "")).split("/").pop();
      } else if (r < A.afterWrongAnswer.askAgain + A.afterWrongAnswer.close) {
        rec.closedAfterWrongAnswer = true;
        await wait();
        await click("#assistant-close", "assistant-close");
        return false;
      }
    }
    if (agent) await readText();
    await wait();
    if (!chance(agent ? A.addToCart.agent : A.addToCart.person)) {
      rec.claimedAdd = false;
      await click("#assistant-close", "assistant-close");
      return false;
    }
    rec.claimedAdd = true;
    const ok = await go("#assistant-add", "assistant-add");
    rec.inCart = await page
      .evaluate((id) => JSON.parse(localStorage.getItem("demo-cart") || "[]").some((l) => l.id === id), rec.recommended)
      .catch(() => false);
    return ok && view.path.startsWith("/cart");
  }

  async function cart() {
    const C = config.cart;
    await pause();
    if (await emptyCart()) return false;
    if (chance(C.coupon)) {
      await type("#coupon-code", "coupon-code", pick(["WINTER10", "SKY20", "FREESHIP"]));
      await click("#apply-coupon", "apply-coupon");
      await sleep(1500);
      // The coupon service is missing, so applying always fails with a 404:
      // some visitors give up there.
      log.couponError = true;
      if (chance(C.couponErrorLeave)) {
        log.leftAfterCouponError = true;
        return false;
      }
    }
    if (chance(C.checkout)) return go("#go-checkout", "go-checkout");
    if (chance(C.continue)) return go("#continue-shopping", "continue-shopping");
    return false;
  }

  async function checkout() {
    await pause();
    const fields = [
      ["#email", "email", `visitor${Math.floor(rnd() * 1e6)}@example.com`],
      ["#first-name", "first-name", pick(["Anna", "Luca", "Maria", "Tom", "Sofia"])],
      ["#last-name", "last-name", pick(["Rossi", "Smith", "Meyer", "Garcia"])],
      ["#address", "address", `${Math.floor(between(1, 200))} Orion Street`],
      ["#city", "city", pick(["Milan", "Vienna", "Boston", "Madrid"])],
      ["#zip", "zip", String(Math.floor(between(10000, 99999)))],
      ["#card", "card", "4111111111111111"],
    ];
    const order = chance(config.checkout.placeOrder);
    const stopAt = order ? fields.length : Math.floor(between(1, fields.length));
    for (const [sel, key, text] of fields.slice(0, stopAt)) {
      await type(sel, key, text);
      await sleep(between(200, 600));
    }
    if (order) {
      const ok = await go("#place-order", "place-order");
      if (ok && view.path.startsWith("/order-confirmed")) log.converted = true;
      return ok && !log.checkoutError; // whoever cannot order leaves
    }
    return false;
  }

  // ---- AI agents: direct and quick; they read the page text instead of scrolling.
  const PRODUCT_IDS = ["SKY-100", "SKY-130", "TRV-70", "DOB-200", "BIN-1050", "BIN-842", "EYE-KIT", "FLT-SUN", "MNT-EQ3", "BK-ATLAS"];
  const agentProductPages = agent ? Math.round(between(agent.productPages.min, agent.productPages.max)) : 0;
  /** The product on this page cannot be bought (marked in the log). */
  async function outOfStock() {
    const oos = await page.locator("#add-to-cart").first().isDisabled().catch(() => false);
    if (oos) log.outOfStockSeen = true;
    return oos;
  }
  const press = () => between(config.people.pressMs.min, config.people.pressMs.max);
  async function readText() {
    const text = await page.locator("main").first().innerText({ timeout: 3000 }).catch(() => "");
    view.read = (view.read || 0) + text.length;
    if (scriptScroll) {
      // Scrolls by script while reading: no wheel, no mouse.
      const S = agent.scriptScroll;
      const n = Math.round(between(S.steps.min, S.steps.max));
      for (let i = 0; i < n; i++) {
        await page.evaluate((dy) => window.scrollBy(0, dy), Math.round(between(S.stepPx.min, S.stepPx.max))).catch(() => {});
        await sleep(between(S.pauseMs.min, S.pauseMs.max));
      }
      view.scriptScrolls = (view.scriptScrolls || 0) + n;
    }
  }
  async function openProductByUrl() {
    await record();
    await page.goto(SITE + "product/" + pick(PRODUCT_IDS), { waitUntil: "load" });
    await enter();
    return true;
  }
  async function agentStep(p) {
    await agentPause();
    await readText();
    if (p === "/" || p === "/index.html") return openProductByUrl();
    if (p.startsWith("/product/")) {
      productPages++;
      if (await outOfStock()) return chance(config.outOfStock.leaveAgent) ? false : openProductByUrl();
      if (chance(agent.addToCart)) return go("#add-to-cart", "add-to-cart");
      return productPages < agentProductPages ? openProductByUrl() : false;
    }
    if (p.startsWith("/cart")) {
      if (await emptyCart()) return false;
      return chance(agent.checkout) ? go("#go-checkout", "go-checkout") : false;
    }
    if (p.startsWith("/checkout")) {
      const fields = [
        ["#email", "email", `agent${Math.floor(rnd() * 1e6)}@example.com`],
        ["#first-name", "first-name", "Alex"],
        ["#last-name", "last-name", "Doe"],
        ["#address", "address", `${Math.floor(between(1, 200))} Orion Street`],
        ["#city", "city", "Boston"],
        ["#zip", "zip", String(Math.floor(between(10000, 99999)))],
      ];
      for (const [sel, key, text] of fields) await type(sel, key, text);
      if (!chance(agent.placeOrder)) {
        log.stoppedAt = "payment"; // hands over to its person before the card
        return false;
      }
      await type("#card", "card", "4111111111111111");
      const ok = await go("#place-order", "place-order");
      if (ok && view.path.startsWith("/order-confirmed")) log.converted = true;
      return ok && !log.checkoutError; // whoever cannot order leaves
    }
    if (p.startsWith("/order-confirmed")) log.converted = true;
    return false;
  }

  try {
    // Some people arrive from an AI answer (ChatGPT, Perplexity…): the link carries the
    // assistant as referrer, and sometimes a utm_source (ChatGPT adds utm_source=chatgpt.com).
    const R = config.aiReferral;
    const aiRef = !agent && R && chance(R.share) ? weighted(R.sources) : null;
    const fromNewsletter = !agent && !aiRef && chance(config.entry.homeFromNewsletter);
    const toHome = agent ? !chance(agent.entryProduct) : aiRef ? !chance(R.landOnProduct) : chance(config.entry.home);
    let startUrl = toHome
      ? SITE + (fromNewsletter ? "?utm_source=newsletter&utm_medium=email" : "")
      : SITE + "product/" + pick(agent || aiRef ? PRODUCT_IDS : ["SKY-100", "SKY-130", "DOB-200", "BIN-1050", "EYE-KIT"]);
    if (aiRef && aiRef.utm) startUrl = withParam(startUrl, "utm_source", aiRef.utm);
    log.entry = pathOf(startUrl) + (fromNewsletter ? "?utm_source=newsletter" : "") + (aiRef && aiRef.utm ? `?utm_source=${aiRef.utm}` : "");
    if (aiRef) log.aiReferral = aiRef.id;
    await page.goto(withParam(startUrl, "fp_visit", log.id), { waitUntil: "load", ...(aiRef ? { referer: aiRef.referrer } : {}) });
    await enter();
    if (agent) {
      // Agents ignore the cookie banner and never try a coupon.
      await useAssistant();
      for (let steps = 0; steps < 12; steps++) if (!(await agentStep(view.path))) break;
    } else {
    // The cookie banner: accept, reject, or leave it there.
    const c = rnd();
    if (c < config.cookies.accept) await click("#cookie-accept", "cookie-accept");
    else if (c < config.cookies.accept + config.cookies.reject) await click("#cookie-reject", "cookie-reject");
    await useAssistant();

    for (let steps = 0; steps < 12; steps++) {
      const p = view.path;
      let moved;
      if (p === "/" || p === "/index.html") moved = await home();
      else if (p.startsWith("/product/")) moved = await product();
      else if (p.startsWith("/cart")) moved = await cart();
      else if (p.startsWith("/checkout")) moved = await checkout();
      else if (p.startsWith("/order-confirmed")) {
        log.converted = true;
        moved = chance(config.confirmed.backToShop) ? await go("#back-to-shop", "back-to-shop") : false;
      } else moved = false;
      if (!moved) break;
    }
    }
    await record();
    if (LOCAL) {
      log.uaCheck = await page
        .evaluate(() => ({ userAgent: navigator.userAgent, brands: navigator.userAgentData ? navigator.userAgentData.brands.map((b) => b.brand).join("|") : null }))
        .catch(() => null);
    }
    // Leaving lets the RUM tag send what it still holds.
    await page.goto("about:blank").catch(() => {});
    await sleep(1500);
  } catch (err) {
    log.failed = String(err && err.message ? err.message : err).slice(0, 300);
  } finally {
    log.pageErrors = errors.length;
    if (log.uaCheck) Object.assign(log.uaCheck, { headlessRequests, rumHints });
    // The Dynatrace cookies, to join this visit to its Dynatrace session (with fp_visit in the entry URL).
    log.rumCookies = (await ctx.cookies().catch(() => []))
      .filter((c) => /^(dt|rx)/i.test(c.name))
      .map(({ name, value }) => ({ name, value }));
    await ctx.close();
  }
  mkdirSync(dirname(LOG), { recursive: true });
  appendFileSync(LOG, JSON.stringify(log) + "\n");
  if (!QUIET) {
    const path = log.views.map((v) => v.path + (v.events.length ? `[${v.events.map((e) => e.key + (e.times > 1 ? "×" + e.times : "")).join(",")}]` : "")).join(" → ");
    console.log(`#${n} ${log.actor} ${log.mobile ? "mobile" : "desktop"} ${log.width}x${log.height}${log.converted ? " BUY" : ""}${log.failed ? " FAILED " + log.failed : ""}: ${path}`);
  }
  return log;
}

// The "chromium" channel is Chrome's new headless mode: unlike the default headless
// shell, it does not announce "HeadlessChrome" in its client hints, which the RUM tag
// reads (Dynatrace would then count simulated people as robots).
// One browser per user agent, started with that user agent: when a visitor leaves a
// page, the RUM tag's last beacon (page and view summaries) is sent by the browser
// itself, with the browser's own user agent, not the one set on the page.
const browsers = new Map();
function browserFor(ua) {
  if (!browsers.has(ua)) {
    browsers.set(ua, chromium.launch({ channel: "chromium", args: ["--disable-blink-features=AutomationControlled", `--user-agent=${ua}`] }));
  }
  return browsers.get(ua);
}
let next = 0;
const workers = Array.from({ length: Math.min(PARALLEL, VISITS) }, async () => {
  while (next < VISITS) {
    const n = ++next;
    // Spread the visits out a little.
    await sleep(between(0, 3000));
    await visit(n);
  }
});
await Promise.all(workers);
await Promise.all([...browsers.values()].map(async (b) => (await b).close()));
console.log(`${VISITS} visits to ${SITE} logged in ${LOG}`);
