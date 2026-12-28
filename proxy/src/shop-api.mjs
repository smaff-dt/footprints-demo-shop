// The shop's backend: prices a cart, takes an order. Three services, reported as
// such in the traces: footprints-checkout → footprints-cart, footprints-payment.
// They are modules of this one Worker and their latency is made up (LATENCY);
// the calls, the errors and the traces are what really happened.
//
// FRICTION (agents only): the payment service scores each order with a new risk
// check that expects a person typing. An agent fills the form in one go, with no key
// pressed: 0 ms / 0 keys is NaN, the check throws and the order fails with a 500.
// Nothing here looks at the user agent: a person whose browser fills in the whole
// form would hit it too.
import { PRODUCTS } from "../../site/products.mjs";

const LATENCY = { cart: [15, 45], payment: [90, 260], risk: [20, 60] };
const wait = ([min, max]) => new Promise((r) => setTimeout(r, min + Math.random() * (max - min)));

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}
class RiskScoreError extends Error {
  name = "RiskScoreError";
}

/**
 * Answers `/api/…` of the shop, or null when it is not one of its paths.
 * `trace` collects the spans; `about` are attributes for the request's own span.
 */
export async function shopApi(request, route, env, trace, about) {
  const handler = { "/api/coupon": coupon, "/api/cart": priceCart, "/api/checkout": checkout }[route];
  if (!handler) return null;
  const method = request.method;
  const attributes = { "http.request.method": method, "http.route": route, "url.path": new URL(request.url).pathname, ...about };
  let status, body;
  try {
    await trace.span({ service: "footprints-checkout", name: `${method} ${route}`, kind: "server", attributes }, async (span) => {
      try {
        body = await handler(request, env, trace, span);
        status = 200;
      } catch (e) {
        status = e.status || 500;
        // Errors of the caller (4xx) are answers, not failures of the service.
        body = { error: status < 500 ? e.message : "Something went wrong, please try again." };
        if (status >= 500) throw e;
      } finally {
        span.attributes["http.response.status_code"] = status;
      }
    });
  } catch {
    // Already on the span; the caller gets the 500 below.
  }
  return { status, text: JSON.stringify(body) };
}

/** A call from one service to another: a client span and, inside, the other service's server span. */
function call(trace, parent, service, route, work) {
  const attributes = { "http.request.method": "POST", "http.route": route, "url.path": route };
  return trace.span({ parent, name: `POST ${route}`, kind: "client", attributes: { ...attributes, "server.address": service } }, (client) =>
    trace.span({ parent: client, service, name: `POST ${route}`, kind: "server", attributes }, async (span) => {
      const answered = (status) => {
        for (const s of [client, span]) s.attributes["http.response.status_code"] = status;
      };
      try {
        const result = await work(span);
        answered(200);
        return result;
      } catch (e) {
        answered(e.status || 500);
        throw e;
      }
    }),
  );
}

// FRICTION: the coupon service is missing, as on GitHub Pages.
async function coupon() {
  throw new HttpError(404, "No coupon service");
}

async function readOrder(request) {
  if (request.method !== "POST") throw new HttpError(405, "Use POST");
  const text = await request.text();
  let order = null;
  try {
    order = text.length <= 10_000 ? JSON.parse(text) : null;
  } catch {
    // answered below
  }
  const items = Array.isArray(order?.items) ? order.items : [];
  const valid = items.length > 0 && items.length <= PRODUCTS.length && items.every((i) => PRODUCTS.some((p) => p.id === i?.id) && Number.isInteger(i.qty) && i.qty > 0 && i.qty < 100);
  if (!valid) throw new HttpError(400, "Not a valid cart");
  return order;
}

function price(trace, parent, items) {
  return call(trace, parent, "footprints-cart", "/price", async (span) => {
    await wait(LATENCY.cart);
    const lines = items.map((i) => ({ ...PRODUCTS.find((p) => p.id === i.id), qty: i.qty }));
    const total = lines.reduce((sum, l) => sum + l.price * l.qty, 0);
    span.attributes["cart.items"] = lines.length;
    span.attributes["cart.value"] = total;
    return { total, unavailable: lines.filter((l) => l.stock === "out_of_stock").map((l) => l.id) };
  });
}

async function priceCart(request, env, trace, span) {
  const { items } = await readOrder(request);
  return price(trace, span, items);
}

async function checkout(request, env, trace, span) {
  const { items, form } = await readOrder(request);
  const { total, unavailable } = await price(trace, span, items);
  span.attributes["order.value"] = total;
  if (unavailable.length) throw new HttpError(409, `Out of stock: ${unavailable.join(", ")}`);
  await call(trace, span, "footprints-payment", "/authorize", async (payment) => {
    payment.attributes["order.value"] = total;
    const on = inRollout(span.attributes["ax.visit"], Number(env.RISK_CHECK_SHARE || 0));
    payment.attributes["feature_flag.key"] = "typing-risk-check";
    payment.attributes["feature_flag.result.variant"] = on ? "on" : "off";
    if (on) {
      await trace.span({ parent: payment, name: "risk.score" }, async (risk) => {
        await wait(LATENCY.risk);
        risk.attributes["risk.score"] = riskScore(form, risk);
      });
    }
    await wait(LATENCY.payment);
  });
  const id = `FP-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  span.attributes["order.id"] = id;
  return { order: id, total };
}

/**
 * The new check is on for a share of the visits, as in a gradual rollout. The same visit
 * always gets the same answer, so trying again does not help. Without an id, by chance.
 */
export function inRollout(visit, share) {
  if (!visit) return Math.random() < share;
  let h = 2166136261; // FNV-1a
  for (const c of visit) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return h / 2 ** 32 < share;
}

/** 0 (a person typing) … 1 (too fast to be one). */
export function riskScore(form, span = { attributes: {} }) {
  const keystrokes = Number(form?.keystrokes) || 0;
  const typingMs = Number(form?.typingMs) || 0;
  span.attributes["risk.keystrokes"] = keystrokes;
  span.attributes["risk.typing_ms"] = typingMs;
  const msPerKey = typingMs / keystrokes;
  const score = Math.max(0, 1 - msPerKey / 100);
  if (Number.isNaN(score)) throw new RiskScoreError("Cannot score the order: typing speed is not a number");
  return score;
}
