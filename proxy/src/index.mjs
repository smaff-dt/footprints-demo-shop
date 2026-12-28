// A proxy in front of the demo shop: serves the GitHub Pages site, applies a few
// bot rules (403, 429) and sends one log record per request to Dynatrace, so that
// crawlers and agents that never run JavaScript are visible too. It is also the
// shop's backend for cart and checkout (shop-api.mjs), with a trace per request.
// See ../README.md.
import { encodeTraces } from "./otlp.mjs";
import { shopApi } from "./shop-api.mjs";
import { Trace } from "./trace.mjs";
import { CONFIG_VERSION, blockRule, identify, inRanges, isRateLimited, pageGroup, parseRanges } from "./rules.mjs";

const VISIT_ID = /^[\w-]{1,64}$/;

export default {
  async fetch(request, env, ctx) {
    const started = Date.now();
    const url = new URL(request.url);
    const client = identify(request.headers.get("user-agent"));
    const group = pageGroup(url.pathname, env.BASE_PATH);
    const visit = visitId(request, url);

    const answer = await respond(request, url, env, client, group, started, visit);
    // Logging must never slow down or break the shop.
    ctx.waitUntil(
      sendLog(request, url, env, { client, group, visit, started, ...answer }).catch((e) => console.error(`Log not sent: ${e.message}`)),
    );
    if (answer.trace) ctx.waitUntil(sendTrace(env, answer.trace).catch((e) => console.error(`Trace not sent: ${e.message}`)));

    const response = answer.response;
    // Simulated visits carry their id only on the first URL: the cookie ties the later requests to it.
    if (url.searchParams.has("fp_visit") && visit) response.headers.append("set-cookie", `fp_visit=${visit}; Path=/; Secure; SameSite=Lax`);
    return response;
  },
};

/**
 * → { response, rule, size, ttfb, trace }: `ttfb` is the origin's or the shop API's, null
 * when the proxy answered by itself; `trace` only for the shop API.
 */
async function respond(request, url, env, client, group, started, visit) {
  const own = (status, text, headers = {}, rule = null) => ({
    response: new Response(request.method === "HEAD" ? null : text, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers } }),
    rule,
    size: new TextEncoder().encode(text).length,
    ttfb: null,
  });

  const blocked = blockRule(client, group, env.BLOCK_EXTRA);
  if (blocked) return own(403, "Forbidden: automated access is not allowed here.\n", {}, blocked);
  if (env.BOT_LIMIT && isRateLimited(client, group)) {
    const key = `${client.name}:${request.headers.get("cf-connecting-ip") || ""}`;
    const { success } = await env.BOT_LIMIT.limit({ key });
    if (!success) return own(429, "Too many requests.\n", { "retry-after": "60" }, "limite-richieste");
  }

  // The root belongs to this Worker, not to the shop. The missing llms.txt is a 404 on purpose.
  if (url.pathname === "/robots.txt") return own(200, "User-agent: *\nAllow: /\n");
  if (url.pathname === "/") return own(302, "", { location: `${env.BASE_PATH}/` });
  if (url.pathname !== env.BASE_PATH && !url.pathname.startsWith(`${env.BASE_PATH}/`)) return own(404, "Not found.\n");

  if (group === "api") {
    const trace = new Trace(request.headers);
    const about = { "user_agent.original": request.headers.get("user-agent"), "ax.client.kind": client.kind, "ax.client.name": client.name, "ax.visit": visit, "ax.simulated": isSimulated(request, visit) };
    const result = await shopApi(request, url.pathname.slice(env.BASE_PATH.length), env, trace, about);
    if (!result) return own(404, "Not found.\n");
    return { ...own(result.status, result.text, { "content-type": "application/json" }), ttfb: Date.now() - started, trace };
  }

  // Only what the origin needs: no cookies, no client address.
  const headers = new Headers();
  for (const name of ["accept", "user-agent", "if-none-match", "if-modified-since"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (request.method !== "GET" && request.method !== "HEAD") return own(405, "Method not allowed.\n", { allow: "GET, HEAD" });
  let origin, body, ttfb;
  try {
    origin = await fetch(env.ORIGIN + url.pathname + url.search, { method: request.method, headers, redirect: "manual" });
    ttfb = Date.now() - started;
    // Read whole to know its size: the shop's files are a few KB each.
    body = await origin.arrayBuffer();
  } catch (e) {
    console.error(`Origin unreachable: ${e.message}`);
    return own(502, "The shop is not reachable.\n");
  }
  const size = body.byteLength;
  if (origin.status === 200 && origin.headers.get("content-type")?.startsWith("text/html")) {
    body = forLense(new TextDecoder().decode(body), env, await stylesheet(env));
  }
  const response = new Response(size ? body : null, { status: origin.status, headers: origin.headers });
  // The body is already decompressed: Cloudflare compresses it again for the client.
  response.headers.delete("content-encoding");
  response.headers.delete("content-length");
  // Session Replay loads images (and styles it has not stored) from here, into a page of
  // Dynatrace's: they must be readable from another site.
  if (group === "risorsa") {
    response.headers.set("access-control-allow-origin", "*");
    response.headers.set("cross-origin-resource-policy", "cross-origin");
  }
  const location = response.headers.get("location");
  if (location?.startsWith(env.ORIGIN)) response.headers.set("location", location.slice(env.ORIGIN.length));
  return { response, rule: origin.status === 403 || origin.status === 429 ? "origine" : null, size, ttfb };
}

/**
 * The same pages serve two uses: on GitHub Pages they are Footprints' test site, here
 * they are Lense's. So here they report to a RUM frontend of their own (RUM_TAG_SRC);
 * without one they report to none, never to Footprints'.
 */
function forLense(html, env, css) {
  const tag = env.RUM_TAG_SRC ? `<script type="text/javascript" src="${env.RUM_TAG_SRC}" crossorigin="anonymous"></script>` : "";
  return html
    .replace("<html ", '<html data-backend="on" ') // tells shop.js that there is a backend
    .replace(/<script\b[^>]*\bsrc="[^"]*\/jstag\/[^"]*"[^>]*><\/script>/, () => tag)
    // In the page, the styles are part of what Session Replay records: the replay does not
    // depend on Dynatrace having stored shop.css, nor on loading it from here.
    .replace(/<link rel="stylesheet" href="[^"]*shop\.css">/, (link) => (css ? `<style>${css}</style>` : link))
    .replace("Demo store for testing Footprints.", "Demo store.");
}

let styles = { css: null, until: 0 };

/** shop.css, kept for five minutes; null when the origin does not give it: the page then links it as usual. */
async function stylesheet(env) {
  if (Date.now() < styles.until) return styles.css;
  try {
    const res = await fetch(`${env.ORIGIN}${env.BASE_PATH}/shop.css`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    styles = { css: await res.text(), until: Date.now() + 300_000 };
    return styles.css;
  } catch (e) {
    console.warn(`shop.css not available: ${e.message}`);
    return null;
  }
}

const isSimulated = (request, visit) => !!visit || request.headers.has("x-fp-sim");

function visitId(request, url) {
  const cookie = request.headers.get("cookie")?.match(/(?:^|;\s*)fp_visit=([^;]+)/)?.[1];
  const id = url.searchParams.get("fp_visit") || cookie || "";
  return VISIT_ID.test(id) ? id : null;
}

async function sendLog(request, url, env, { client, group, visit, started, response, rule, size, ttfb, trace }) {
  if (!env.DT_ENV_URL || !env.DT_TOKEN) {
    console.warn("DT_ENV_URL or DT_TOKEN missing: nothing sent to Dynatrace");
    return;
  }
  const cf = request.cf || {};
  // Lowercase keys: tenants on the classic pipeline lowercase them anyway. No client IP,
  // no query string: they can identify a person.
  const record = {
    timestamp: started,
    severity: response.status >= 400 ? "warn" : "info",
    content: `${request.method} ${url.pathname} ${response.status} ${client.name}${rule ? ` (${rule})` : ""}`,
    "log.source": "skyward-proxy",
    "event.provider": "lense",
    "http.request.method": request.method,
    "url.path": url.pathname,
    "http.response.status_code": response.status,
    "http.response.body.size": size,
    "user_agent.original": request.headers.get("user-agent") || "",
    "ax.ttfb.ms": ttfb,
    "ax.client.kind": client.kind,
    "ax.client.name": client.name,
    "ax.crawler.provider": client.provider,
    "ax.crawler.family": client.family,
    "ax.verified": await verified(client, request.headers.get("cf-connecting-ip")),
    "ax.page.group": group,
    "ax.block.rule": rule,
    "ax.visit": visit,
    "ax.simulated": isSimulated(request, visit),
    // Links the log to its trace.
    trace_id: trace?.traceId,
    span_id: trace?.spans[0]?.spanId,
    "ax.referrer.host": hostOf(request.headers.get("referer")),
    "client.asn": cf.asn,
    "client.org": cf.asOrganization,
    "client.country": cf.country,
    "ax.config.version": CONFIG_VERSION,
  };
  for (const key of Object.keys(record)) if (record[key] == null) delete record[key];

  // 204: accepted. 200: accepted only in part, so for one record: refused.
  await ingest(env, "/api/v2/logs/ingest", "application/json; charset=utf-8", JSON.stringify([record]), 204);
}

async function sendTrace(env, trace) {
  if (!env.DT_ENV_URL || !env.DT_TOKEN) return; // sendLog says so
  await ingest(env, "/api/v2/otlp/v1/traces", "application/x-protobuf", encodeTraces(trace.spans, { "service.version": CONFIG_VERSION }), 200);
}

async function ingest(env, path, type, body, accepted) {
  // Classic access tokens and platform tokens go in different headers.
  const scheme = env.DT_TOKEN.startsWith("dt0c01.") ? "Api-Token" : "Bearer";
  const send = () =>
    fetch(env.DT_ENV_URL.replace(/\/+$/, "") + path, {
      method: "POST",
      headers: { authorization: `${scheme} ${env.DT_TOKEN}`, "content-type": type },
      body,
      signal: AbortSignal.timeout(8000),
    });
  let result = await send();
  if (result.status === 429 || result.status >= 500) {
    await new Promise((r) => setTimeout(r, 1000));
    result = await send();
  }
  if (result.status !== accepted) throw new Error(`Dynatrace answered ${result.status} ${(await result.text()).slice(0, 300)}`);
}

function hostOf(referer) {
  try {
    return new URL(referer).host;
  } catch {
    return null;
  }
}

const rangesByUrl = new Map();

/** true/false when the provider publishes its IP ranges, null when we cannot tell. */
async function verified(client, ip) {
  if (!client.ips || !ip) return null;
  try {
    if (!rangesByUrl.has(client.ips)) {
      const res = await fetch(client.ips, { cf: { cacheTtl: 86400, cacheEverything: true }, signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      rangesByUrl.set(client.ips, parseRanges(await res.json()));
    }
    return inRanges(ip, rangesByUrl.get(client.ips));
  } catch (e) {
    console.warn(`IP ranges of ${client.name} not available: ${e.message}`);
    return null;
  }
}
