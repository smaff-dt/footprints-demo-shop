// What Footprints should show, worked out from what the simulated visitors
// really did (the logs written by sim/visit.mjs), with Footprints' own
// definitions:
// - Visits: visits that saw the page.
// - Clicks, Visits clicking, Click share: clicks on the element (typing in a
//   field starts with a click), visits with at least one, share of all the
//   page's clicks. The cookie bar's own rows are left out (not in Footprints'
//   pictures), its clicks still count in the total.
// - Exposure: visits that saw at least half of the element (scrolled far
//   enough), or clicked it, over the page's visits.
// - Click rate: visits clicking over visits that saw it.
// - Conversion: of the visits clicking, the share that reached the order
//   confirmation afterwards.
// - Rage clicks: visits that clicked it 3+ times in 2 s, over visits clicking.
// - Errors after click: visits with an error within 3 s of clicking, over
//   visits clicking (only Apply coupon fails, every time).
// - Slow response: visits whose slowest moment, over 0.2 s, was on it, over
//   the page's visits (the aperture buttons take 450 ms, each key in the zip
//   code 300 ms; nothing else is slow).
//
// Usage: node sim/report.mjs [logs folder or files…] [--since 2026-11-24T08:00] [--device desktop|mobile] [--out report.md]
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PRODUCTS } from "../site/products.mjs";

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf("--" + name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const since = opt("since");
// Footprints' device filter on the window width: desktop ≥ 1024 px, mobile < 768 px.
const device = opt("device") || "all";
const onDevice = (v) => (device === "desktop" ? v.width >= 1024 : device === "mobile" ? v.width < 768 : true);
const outFile = opt("out") || "report.md";
const inputs = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1].startsWith("--")));
const files = (inputs.length ? inputs : ["logs"]).flatMap((p) =>
  statSync(p).isDirectory() ? readdirSync(p).filter((f) => f.endsWith(".jsonl")).map((f) => join(p, f)) : [p],
);
const visits = files
  .flatMap((f) => readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)))
  .filter((v) => !v.failed && (!since || v.at >= since) && onDevice(v));

const SLOW = { "variant-large": 450, "variant-pro": 450, zip: 300 };
const ERRORS = new Set(["apply-coupon"]);
const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(1)}%` : "–");

function analyse(pageKey) {
  // Every visit that saw the page; its views of it, merged.
  const seen = [];
  for (const v of visits) {
    const views = v.views.filter((w) => pageKey(w.path));
    if (views.length) seen.push({ v, views });
  }
  const els = new Map();
  let totalClicks = 0;
  const slowestOn = new Map();
  for (const { v, views } of seen) {
    const confirmedAt = v.views.findIndex((w) => w.path.startsWith("/order-confirmed"));
    const perVisit = new Map();
    let slowest = null;
    for (const w of views) {
      const viewIndex = v.views.indexOf(w);
      for (const e of w.events) {
        const r = perVisit.get(e.key) || { clicks: 0, rage: false, converted: false };
        r.clicks += e.times || 1;
        if (e.kind === "rage") r.rage = true;
        if (confirmedAt > viewIndex) r.converted = true;
        perVisit.set(e.key, r);
        // Every click counts in the page's total, the cookie bar's too (Footprints
        // divides by all the clicks recorded on the page, shown or not).
        totalClicks += e.times || 1;
        if (SLOW[e.key] && (!slowest || SLOW[e.key] > SLOW[slowest])) slowest = e.key;
      }
      for (const [key, box] of Object.entries(w.boxes || {})) {
        const r = perVisit.get(key) || { clicks: 0, rage: false, converted: false };
        if (w.maxBottom >= box[1] + box[3] / 2) r.saw = true;
        perVisit.set(key, r);
      }
    }
    if (slowest) slowestOn.set(slowest, (slowestOn.get(slowest) || 0) + 1);
    for (const [key, r] of perVisit) {
      const t = els.get(key) || { clicks: 0, clicking: 0, saw: 0, converted: 0, rage: 0, errors: 0 };
      t.clicks += r.clicks;
      if (r.clicks) t.clicking++;
      if (r.saw || r.clicks) t.saw++;
      if (r.clicks && r.converted) t.converted++;
      if (r.rage) t.rage++;
      if (r.clicks && ERRORS.has(key)) t.errors++;
      els.set(key, t);
    }
  }
  return { visits: seen.length, totalClicks, els, slowestOn };
}

const CATEGORIES = ["Telescopes", "Binoculars", "Accessories", "Books"];
/** The element's name as Footprints shows it (cards in lists are named by position). */
function shownName(key, pageName) {
  if (key.startsWith("card:") && pageName.startsWith("Home")) {
    const i = PRODUCTS.findIndex((p) => p.id === key.slice(5));
    return `Best sellers · position ${i + 1} (${key.slice(5)})`;
  }
  if (key.startsWith("card:")) return `You may also like · ${key.slice(5)}`;
  if (key.startsWith("category:")) return `Shop by category · position ${CATEGORIES.indexOf(key.slice(9)) + 1} (${key.slice(9)})`;
  if (key.startsWith("nav:")) return `${key.slice(4)} (link)`;
  if (key.startsWith("footer:")) return `${key.slice(7)} (footer link)`;
  const BY_ID = {
    "hero-cta": "Shop the sale (link)", "hero-secondary": "See best sellers (link)", search: "Search (field)",
    "newsletter-email": "Email (field)", "newsletter-submit": "Sign up (button)", "variant-large": "Large +$120 (button)",
    "variant-pro": "Pro +$260 (button)", "size-guide": "Which size is right for me? (link)", "add-to-cart": "Add to cart (button)",
    "coupon-code": "Coupon code (field)", "apply-coupon": "Apply (button)", "go-checkout": "Checkout (link)",
    "continue-shopping": "Continue shopping (link)", "place-order": "Place order (button)",
  };
  return BY_ID[key] || `${key} (field)`;
}

function table(name, pageKey) {
  const a = analyse(pageKey);
  if (!a.visits) return "";
  // The cookie banner and the assistant are left out: Footprints hides what is fixed to the bottom in its pictures.
  const rows = [...a.els.entries()].filter(([key, t]) => t.clicks > 0 && !key.startsWith("cookie-") && !key.startsWith("assistant-")).sort((x, y) => y[1].clicks - x[1].clicks);
  let md = `## ${name}\n\n${a.visits} visits, ${a.totalClicks} clicks.\n\n`;
  md += "| Element | Clicks | Visits clicking | Click share | Exposure | Click rate | Conversion | Rage clicks | Errors after click | Slow response |\n";
  md += "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n";
  for (const [key, t] of rows) {
    md += `| ${shownName(key, name)} | ${t.clicks} | ${t.clicking} | ${pct(t.clicks, a.totalClicks)} | ${pct(t.saw, a.visits)} | ${pct(t.clicking, t.saw)} | ${pct(t.converted, t.clicking)} | ${pct(t.rage, t.clicking)} | ${pct(t.errors, t.clicking)} | ${a.slowestOn.has(key) ? pct(a.slowestOn.get(key), a.visits) : "–"} |\n`;
  }
  return md + "\n";
}

function scrollReach(path) {
  // Desktop visits by window width: how far down 75%, 50% and 25% of them saw.
  const byWidth = new Map();
  for (const v of visits) {
    if (v.mobile) continue;
    const ws = v.views.filter((w) => w.path === path);
    if (!ws.length) continue;
    const list = byWidth.get(v.width) || [];
    list.push(Math.max(...ws.map((w) => w.maxBottom)));
    byWidth.set(v.width, list);
  }
  let md = `## Scroll reach on ${path} (desktop)\n\n| Window width | Visits | 75% see down to | 50% see down to | 25% see down to |\n| ---: | ---: | ---: | ---: | ---: |\n`;
  for (const [w, list] of [...byWidth.entries()].sort((a, b) => b[1].length - a[1].length)) {
    const s = list.sort((a, b) => b - a);
    const at = (q) => s[Math.max(0, Math.ceil(q * s.length) - 1)];
    md += `| ${w} px | ${s.length} | ${at(0.75)} px | ${at(0.5)} px | ${at(0.25)} px |\n`;
  }
  return md + "\n";
}

/**
 * Who the visitors really were (the ground truth for a people/agent classifier):
 * visits and journey per actor. Logs written before actors existed count as people.
 */
function byActor() {
  const steps = [
    ["Home", (p) => p === "/"],
    ["Product page", (p) => p.startsWith("/product/")],
    ["Cart", (p) => p.startsWith("/cart")],
    ["Checkout", (p) => p.startsWith("/checkout")],
    ["Order confirmed", (p) => p.startsWith("/order-confirmed")],
  ];
  const actors = new Map();
  for (const v of visits) {
    const a = v.actor || "person";
    const list = actors.get(a) || [];
    list.push(v);
    actors.set(a, list);
  }
  let md = `## Visitors by actor\n\nVisits that reached each step (any order). Orders = visits that reached the order confirmation.\n\n`;
  md += `| Actor | Visits | Share | ${steps.map(([n]) => n).join(" | ")} | Orders | Stopped before paying |\n`;
  md += `| --- | ---: | ---: | ${steps.map(() => "---:").join(" | ")} | ---: | ---: |\n`;
  for (const [a, list] of [...actors.entries()].sort((x, y) => y[1].length - x[1].length)) {
    const reach = steps.map(([, f]) => list.filter((v) => v.views.some((w) => f(w.path))).length);
    const orders = list.filter((v) => v.converted).length;
    const stopped = list.filter((v) => v.stoppedAt === "payment").length;
    md += `| ${a} | ${list.length} | ${pct(list.length, total)} | ${reach.join(" | ")} | ${orders} (${pct(orders, list.length)}) | ${stopped} |\n`;
  }
  return md + "\n";
}

function couponEffect() {
  // Cart visits that tried the coupon (it always fails) against those that did not.
  const inCart = visits.filter((v) => v.views.some((w) => w.path.startsWith("/cart")));
  const row = (label, list) => {
    const checkout = list.filter((v) => v.views.some((w) => w.path.startsWith("/checkout"))).length;
    const orders = list.filter((v) => v.converted).length;
    return `| ${label} | ${list.length} | ${checkout} (${pct(checkout, list.length)}) | ${orders} (${pct(orders, list.length)}) |\n`;
  };
  const hit = inCart.filter((v) => v.couponError);
  let md = `## Coupon error and conversion\n\nCart visits. The coupon always fails (404); ${hit.filter((v) => v.leftAfterCouponError).length} of the ${hit.length} visits that hit it left right after.\n\n`;
  md += `| Cart visits | Visits | Reached checkout | Orders |\n| --- | ---: | ---: | ---: |\n`;
  return md + row("Coupon error", hit) + row("No coupon error", inCart.filter((v) => !v.couponError)) + "\n";
}

/**
 * The shop assistant's funnel, by actor: what the assistant says (it added the
 * product to the cart) against what really happened (the product in the cart,
 * then in an order). The gap is the out-of-stock product it does not check.
 */
function assistantFunnel() {
  const used = visits.filter((v) => v.assistant && !v.assistant.failed);
  if (!used.length) return "";
  const rows = new Map();
  for (const v of used) {
    const a = v.actor || "person";
    rows.set(a, [...(rows.get(a) || []), v]);
  }
  const line = (label, list, base) => {
    const understood = list.filter((v) => v.assistant.understood).length;
    const claimed = list.filter((v) => v.assistant.claimedAdd).length;
    const inCart = list.filter((v) => v.assistant.claimedAdd && v.assistant.inCart).length;
    const orders = list.filter((v) => v.assistant.claimedAdd && v.converted).length;
    const share = base ? pct(list.length, base) : "–";
    return `| ${label} | ${list.length} (${share}) | ${understood} (${pct(understood, list.length)}) | ${claimed} | ${inCart} (${pct(inCart, claimed)}) | ${orders} (${pct(orders, claimed)}) |\n`;
  };
  const byActor = (a) => visits.filter((v) => (v.actor || "person") === a).length;
  let md = `## Shop assistant\n\nVisits that opened the assistant, by actor (share of that actor's visits). "Says added" is the assistant's own claim (RUM event assistant.step = added_to_cart); "Really in cart" and "Orders" are what happened. Orders count visits that went on to the order confirmation after the assistant's add.\n\n`;
  md += `| Actor | Opened | Recommended a product | Says added to cart | Really in cart | Orders |\n| --- | ---: | ---: | ---: | ---: | ---: |\n`;
  for (const [a, list] of [...rows.entries()].sort((x, y) => y[1].length - x[1].length)) md += line(a, list, byActor(a));
  md += line("All", used, total);
  const byProduct = new Map();
  for (const v of used.filter((x) => x.assistant.recommended)) {
    const r = byProduct.get(v.assistant.recommended) || { n: 0, claimed: 0, inCart: 0 };
    r.n++;
    if (v.assistant.claimedAdd) r.claimed++;
    if (v.assistant.claimedAdd && v.assistant.inCart) r.inCart++;
    byProduct.set(v.assistant.recommended, r);
  }
  md += `\n| Recommended product | Times | Says added | Really in cart |\n| --- | ---: | ---: | ---: |\n`;
  for (const [id, r] of [...byProduct.entries()].sort((x, y) => y[1].n - x[1].n)) md += `| ${id} | ${r.n} | ${r.claimed} | ${r.inCart} |\n`;
  const empty = visits.filter((v) => v.emptyCart).length;
  md += `\n${empty} visits reached an empty cart after the assistant's add and left.\n\n`;
  // The assistant as an AI system: waits, wrong answers, and what people did next.
  const n = (f) => used.filter((v) => f(v.assistant)).length;
  const waits = used.map((v) => v.assistant.waitedMs).filter((x) => x != null).sort((a, b) => a - b);
  const q = (p) => (waits.length ? Math.round(waits[Math.min(waits.length - 1, Math.floor(p * waits.length))]) : 0);
  const wrong = used.filter((v) => v.assistant.wrongAnswer);
  md += `### Waits and wrong answers\n\nTime to the assistant's answer (all answers of a visit): median ${q(0.5)} ms, 90th percentile ${q(0.9)} ms. ${n((a) => a.gaveUpWaiting)} visits closed it before the answer came.\n\n`;
  md += `A wrong answer is a product other than the one the question asked for (sim/config.json, assistant.expected). ${wrong.length} visits got one: ${n((a) => a.askedAgain)} asked again, ${n((a) => a.closedAfterWrongAnswer)} closed the assistant, the others went on with it. Orders after a wrong answer: ${wrong.filter((v) => v.converted).length} (${pct(wrong.filter((v) => v.converted).length, wrong.length)}); after a right one: ${used.filter((v) => v.assistant.understood && !v.assistant.wrongAnswer && v.converted).length} (${pct(used.filter((v) => v.assistant.understood && !v.assistant.wrongAnswer && v.converted).length, used.filter((v) => v.assistant.understood && !v.assistant.wrongAnswer).length)}).\n\n`;
  return md;
}

/** Visits from AI answers (the AI assistant as referrer), by source: funnel and orders, next to the other people. */
function aiReferrals() {
  const people = visits.filter((v) => (v.actor || "person") === "person");
  const ref = people.filter((v) => v.aiReferral);
  if (!ref.length) return "";
  const groups = new Map();
  for (const v of ref) groups.set(v.aiReferral, [...(groups.get(v.aiReferral) || []), v]);
  const row = (label, list) => {
    const reach = (f) => list.filter((v) => v.views.some((w) => f(w.path))).length;
    const product = reach((p) => p.startsWith("/product/"));
    const cart = reach((p) => p.startsWith("/cart"));
    const orders = list.filter((v) => v.converted).length;
    return `| ${label} | ${list.length} | ${product} (${pct(product, list.length)}) | ${cart} (${pct(cart, list.length)}) | ${orders} (${pct(orders, list.length)}) |\n`;
  };
  let md = `## Visits from AI answers\n\nPeople who arrived from a link in an AI answer (referrer: the assistant's site), by source, against the other people.\n\n`;
  md += `| Source | Visits | Product page | Cart | Orders |\n| --- | ---: | ---: | ---: | ---: |\n`;
  for (const [id, list] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length)) md += row(id, list);
  md += row("All AI answers", ref);
  md += row("Other people", people.filter((v) => !v.aiReferral));
  return md + "\n";
}

const total = visits.length;
const converted = visits.filter((v) => v.converted).length;
const mobile = visits.filter((v) => v.mobile).length;
const first = visits.map((v) => v.at).sort()[0];
const last = visits.map((v) => v.at).sort().at(-1);
let md = `# What Footprints should show${device === "all" ? "" : ` (${device})`}\n\nFrom ${total} simulated visits, ${first ? first.slice(0, 16).replace("T", " ") : "–"} to ${last ? last.slice(0, 16).replace("T", " ") : "–"} UTC. ${pct(mobile, total)} on phones; ${converted} orders (${pct(converted, total)} of visits).\n\n`;
md += "Dynatrace may count a few visits less (sessions it drops or has not closed yet): compare shares, not exact counts.\n\n";
md += table("Home page (/)", (p) => p === "/");
md += scrollReach("/");
md += table("Product pages (path starts with /product/)", (p) => p.startsWith("/product/"));
md += table("Cart (/cart)", (p) => p.startsWith("/cart"));
md += table("Checkout (/checkout)", (p) => p.startsWith("/checkout"));
md += byActor();
md += couponEffect();
md += assistantFunnel();
md += aiReferrals();
writeFileSync(outFile, md);
console.log(`${total} visits → ${outFile}`);
