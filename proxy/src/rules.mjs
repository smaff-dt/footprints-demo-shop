// Who is asking, for which page, and whether the shop's bot rules let it through.
// Pure functions, no Worker APIs: tested in test/rules.test.mjs.
// Values of the ax.* fields follow the ax.crawler.daily contract of Lense.

export const CONFIG_VERSION = "footprints-proxy-v2";

const OPENAI = "https://openai.com/";
// `ips`: the provider's published IP ranges, to tell the real crawler from a borrowed user agent.
export const CRAWLERS = [
  { name: "GPTBot", provider: "openai", family: "addestramento", ips: `${OPENAI}gptbot.json` },
  { name: "OAI-SearchBot", provider: "openai", family: "ricerca", ips: `${OPENAI}searchbot.json` },
  { name: "ChatGPT-User", provider: "openai", family: "per_utente", ips: `${OPENAI}chatgpt-user.json` },
  { name: "ClaudeBot", provider: "anthropic", family: "addestramento", ips: "https://claude.com/crawling/bots.json" },
  { name: "Claude-SearchBot", provider: "anthropic", family: "ricerca", ips: "https://claude.com/crawling/bots.json" },
  { name: "Claude-User", provider: "anthropic", family: "per_utente", ips: "https://claude.com/crawling/bots.json" },
  { name: "PerplexityBot", provider: "perplexity", family: "ricerca", ips: "https://www.perplexity.ai/perplexitybot.json" },
  { name: "Perplexity-User", provider: "perplexity", family: "per_utente", ips: "https://www.perplexity.ai/perplexity-user.json" },
  { name: "CCBot", provider: "commoncrawl", family: "addestramento" },
  { name: "meta-externalagent", provider: "meta", family: "addestramento" },
  { name: "meta-externalfetcher", provider: "meta", family: "per_utente" },
  { name: "Bytespider", provider: "bytedance", family: "addestramento" },
  { name: "Amazonbot", provider: "amazon", family: "addestramento" },
  { name: "MistralAI-User", provider: "mistral", family: "per_utente" },
];

const TOOL = /curl|wget|python|scrapy|go-http-client|okhttp|axios|undici|^node|java\/|libwww|HeadlessChrome|PhantomJS/i;
const OTHER_BOT = /([\w.-]*(?:bot|crawler|spider)[\w.-]*)/i;

/** kind: crawler_ai | bot (search engines, SEO…) | strumento (scripts, no user agent) | browser */
export function identify(userAgent) {
  const ua = userAgent || "";
  const lower = ua.toLowerCase();
  const crawler = CRAWLERS.find((c) => lower.includes(c.name.toLowerCase()));
  if (crawler) return { kind: "crawler_ai", ...crawler };
  if (!ua) return { kind: "strumento", name: "no-user-agent" };
  const tool = ua.match(TOOL);
  if (tool) return { kind: "strumento", name: tool[0].toLowerCase().replace("/", "") };
  const bot = ua.match(OTHER_BOT);
  if (bot) return { kind: "bot", name: bot[1] };
  return { kind: "browser", name: "browser" };
}

/** `path` is the URL path, `base` the folder the shop lives under. */
export function pageGroup(path, base) {
  if (/^\/(robots|llms|llms-full)\.txt$/.test(path) || path.startsWith("/.well-known/")) return "file_agenti";
  if (path !== base && !path.startsWith(`${base}/`)) return "altro";
  const p = path.slice(base.length).replace(/\.html$/, "");
  if (p.startsWith("/api/")) return "api";
  if (p === "" || p === "/" || p === "/index") return "home";
  if (/\.\w+$/.test(p)) return "risorsa";
  if (p.startsWith("/product/")) return "prodotto";
  if (p === "/cart") return "carrello";
  if (p === "/checkout") return "checkout";
  if (p === "/order-confirmed") return "ordine";
  return "altro";
}

const PURCHASE = ["carrello", "checkout", "ordine", "api"];

/** The rule that answers 403, or null. Agents acting for a person may buy; crawlers and scripts may not. */
export function blockRule(client, group, extra = "") {
  const wanted = `${client.name}:${group}`.toLowerCase();
  if (extra.toLowerCase().split(",").some((r) => r.trim() === wanted)) return "regola-demo";
  if (client.kind === "strumento" && (group === "prodotto" || PURCHASE.includes(group))) return "strumenti-automatici";
  const indexes = client.kind === "bot" || (client.kind === "crawler_ai" && client.family !== "per_utente");
  if (indexes && PURCHASE.includes(group)) return "crawler-su-acquisto";
  return null;
}

/**
 * Never people, nor agents acting for a person: the simulated visits of a run share one IP,
 * and a 429 in the middle of a visit would change the funnel. Images and styles don't count.
 */
export const isRateLimited = (client, group) => client.kind !== "browser" && client.family !== "per_utente" && group !== "risorsa";

/** IP address → { bits, value }, or null. */
export function parseIp(ip) {
  if (/^\d+(\.\d+){3}$/.test(ip)) {
    const parts = ip.split(".").map(Number);
    if (parts.some((n) => n > 255)) return null;
    return { bits: 32, value: parts.reduce((v, n) => v * 256n + BigInt(n), 0n) };
  }
  if (!/^[0-9a-f:]+$/i.test(ip) || !ip.includes(":")) return null;
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const [head, tail] = halves.map((h) => (h ? h.split(":") : []));
  const zeros = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array(Math.max(zeros, 0)).fill("0"), ...(tail || [])];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  return { bits: 128, value: groups.reduce((v, g) => v * 65536n + BigInt(`0x${g}`), 0n) };
}

/** The providers' JSON ({ prefixes: [{ ipv4Prefix | ipv6Prefix }] }) → ranges for inRanges. */
export function parseRanges(json) {
  return json.prefixes.flatMap((p) => {
    const [ip, length] = (p.ipv4Prefix || p.ipv6Prefix || "").split("/");
    const parsed = parseIp(ip);
    if (!parsed) return [];
    const shift = BigInt(parsed.bits - Number(length ?? parsed.bits));
    return [{ bits: parsed.bits, shift, network: parsed.value >> shift }];
  });
}

export function inRanges(ip, ranges) {
  const parsed = parseIp(ip);
  return !!parsed && ranges.some((r) => r.bits === parsed.bits && parsed.value >> r.shift === r.network);
}
