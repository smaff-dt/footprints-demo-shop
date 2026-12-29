# The shop's server side

A Cloudflare Worker in front of the shop on GitHub Pages. Crawlers and headless
agents don't run JavaScript, so Dynatrace RUM never sees them: the Worker does. It

1. serves the GitHub Pages site under the same path (`/footprints-demo-shop/…`);
2. applies a few bot rules, which give real 403s and 429s;
3. sends one log record per request to Dynatrace, after the answer has left;
4. is the shop's backend for cart and checkout, with an OpenTelemetry trace per call.

It sees only what goes through its own address. Visits to
`smaff-dt.github.io` still bypass it.

## Two uses, kept apart

| | Footprints | Lense |
| --- | --- | --- |
| Address | `smaff-dt.github.io/footprints-demo-shop/` | This Worker |
| RUM frontend | `Footprints_demo_shop` (`site/rum-tag.html`) | `Skyward Optics` (`RUM_TAG_SRC` in `wrangler.jsonc`) |
| Simulated visitors | 150 per run, logged in `logs/` (branch `logs`) | 150 more, logged in `logs-lense/` |
| Backend, bot rules, failing orders | No | Yes |

Footprints tells pages apart by their full address, and its snapshots belong to one
address: its visitors must stay on GitHub Pages. The Worker replaces the RUM tag in the
pages it serves; without `RUM_TAG_SRC` it leaves it out.

The first data, of 28 December 2026, has services and logs called `footprints-*`, and
150 visits to the Worker recorded in Footprints' frontend.

## Bot rules (`src/rules.mjs`)

| `ax.block.rule` | Answer | Who, where |
| --- | --- | --- |
| `crawler-su-acquisto` | 403 | Training and search crawlers and other bots, on cart, checkout, order pages and the shop API |
| `strumenti-automatici` | 403 | Scripts (curl, python-requests, headless Chrome…) and requests without a user agent, on product, cart, checkout, order pages and the shop API |
| `limite-richieste` | 429 | Crawlers, other bots and scripts, over about 20 pages a minute per bot and IP |
| `regola-demo` | 403 | What `BLOCK_EXTRA` in `wrangler.jsonc` says, e.g. `OAI-SearchBot:prodotto`; off by default |
| `origine` | 403, 429 | Not ours: GitHub Pages answered so |

Agents acting for a person (ChatGPT-User, Claude-User, Perplexity-User) can go
to the checkout and are not rate limited. Browsers are never blocked or limited, so an agent that uses a
normal Chrome user agent passes as a browser here. Cloudflare counts the limit
per location and approximately.

## The backend (`src/shop-api.mjs`)

| Path | Does |
| --- | --- |
| `POST …/api/cart` | Prices the cart; called when the cart page opens |
| `POST …/api/checkout` | Prices and authorizes an order; called by Place order |
| `GET …/api/coupon` | 404: the coupon service is missing, as on GitHub Pages |

Pages served by the Worker carry `data-backend="on"`, which makes `shop.js` call
it. On GitHub Pages there is no backend and orders stay in the browser, as before.
What visitors type (name, address, card) never leaves the browser.

The traces have three services: `skyward-checkout` calls `skyward-cart` and
`skyward-payment`. They are modules of this one Worker, and their latency is made
up; calls, errors and exceptions are what really happened.

### The fault that hits agents, not people

The payment service has a new risk check, on for 60% of the visits
(`RISK_CHECK_SHARE`; a visit always gets the same answer). It scores how fast the
form was typed. Agents fill it in one go, with no key pressed: 0 ms / 0 keys is not
a number, the check throws `RiskScoreError` and the order gets a 500. Nothing looks
at the user agent, so undeclared agents fail too, and so would a person whose
browser autofills the whole form. `RISK_CHECK_SHARE: "0"` is the fix.

In the simulator the visit has `checkoutError: true` and ends there. **Agents'
orders are about 60% fewer** than on GitHub Pages.

### From the browser to the backend

The Dynatrace RUM JavaScript adds `traceparent` and `tracestate` to same-origin
fetch calls. The Worker continues that trace, so the RUM request event and the spans
share `trace.id`. Page loads cannot be linked: without OneAgent, only fetch and XHR
can ([docs](https://docs.dynatrace.com/docs/observe/digital-experience/rum/concepts/frontend-backend-linking)).
The spans carry no Kubernetes fields: queries must use `service.name`.

## What it sends

Traces go to `/api/v2/otlp/v1/traces` (protobuf). Logs with `log.source = "skyward-proxy"`:

| Field | Meaning |
| --- | --- |
| `url.path`, `http.request.method`, `http.response.status_code`, `http.response.body.size` | The request and its answer (size before compression) |
| `ax.ttfb.ms` | Until GitHub Pages started to answer, or the backend's answer time; missing when the Worker answered by itself |
| `user_agent.original`, `ax.client.kind`, `ax.client.name` | Kind: `crawler_ai`, `bot`, `strumento`, `browser` |
| `ax.crawler.provider`, `ax.crawler.family` | AI crawlers only; families as in the `ax.crawler.daily` contract |
| `ax.verified` | The IP is in the provider's published ranges (OpenAI, Anthropic, Perplexity); missing when unknown |
| `ax.page.group` | `home`, `prodotto`, `carrello`, `checkout`, `ordine`, `file_agenti`, `api` (the backend), `risorsa` (images, styles), `altro` |
| `ax.block.rule` | See above |
| `ax.simulated`, `ax.visit` | From the simulators; `ax.visit` is the `fp_visit` id, kept in a cookie for the whole visit, so a request joins its RUM session and the simulator's log |
| `trace_id`, `span_id` | Backend calls only: the trace of the call |
| `client.asn`, `client.org`, `client.country`, `ax.referrer.host` | Where it comes from |

No client IP addresses, query strings or cookies are sent.

`dql/crawler-daily.dql` turns the logs into `ax.crawler.daily` rows;
`dql/blocks.dql` lists the 403s and 429s by rule; `dql/checkout-failures.dql` goes
from refused orders to the exception and the RUM sessions behind them.

## Try it locally

```bash
cd proxy
npm install
npm test
```

The tests run the Worker in Cloudflare's runtime, between the built shop and a
stand-in for Dynatrace: nothing leaves the machine.

## Publish

Needs a free Cloudflare account (100,000 requests a day) and one Dynatrace access
token with the scopes `logs.ingest` and `openTelemetryTrace.ingest` (or a platform
token with `openpipeline:logs:ingest` and `openpipeline:traces:ingest`).

```bash
cd proxy
npm install
npx wrangler login
npx wrangler deploy                     # prints https://skyward-shop.<account>.workers.dev
npx wrangler secret put DT_ENV_URL      # the environment's API address: https://<id>.live.dynatrace.com,
                                        # or its equivalent without ".apps" on other stages
npx wrangler secret put DT_TOKEN
```

Until both secrets are set the shop works and nothing is sent. Then send the
simulated crawlers and look for the logs:

```bash
node ../sim/crawl.mjs --site https://skyward-shop.<account>.workers.dev/footprints-demo-shop/
npx wrangler tail                       # shows "Log not sent" or "Trace not sent" if Dynatrace refuses them
```

The scheduled run (`.github/workflows/visitors.yml`) sends Lense's visitors and the
simulated crawlers to `LENSE_SITE`, after Footprints' own.

## Blind trial of Lense

`node trial/publish.mjs` publishes, for four hours from the next full hour, a version of
the Worker whose changes are encrypted in `trial/trial.enc`, so that whoever develops
Lense does not know them. After that the shop goes back to normal by itself; the next
`npx wrangler deploy` removes them. `lense-visitors.yml` sends the visitors on request.
Once it is over, `node trial/publish.mjs --solution` prints what was changed.
The first trial, of 28 December 2026, is in `trial/first-trial.md`; the second, of 29 December 2026, in `trial/second-trial.md`.
