# The shop's server side

A Cloudflare Worker in front of the shop on GitHub Pages. Crawlers and headless
agents don't run JavaScript, so Dynatrace RUM never sees them: the Worker does. It

1. serves the GitHub Pages site under the same path (`/footprints-demo-shop/…`);
2. applies a few bot rules, which give real 403s and 429s;
3. sends one log record per request to Dynatrace, after the answer has left.

It sees only what goes through its own address. Visits to
`smaff-dt.github.io` still bypass it.

## Bot rules (`src/rules.mjs`)

| `ax.block.rule` | Answer | Who, where |
| --- | --- | --- |
| `crawler-su-acquisto` | 403 | Training and search crawlers and other bots, on cart, checkout and order pages |
| `strumenti-automatici` | 403 | Scripts (curl, python-requests, headless Chrome…) and requests without a user agent, on product, cart, checkout and order pages |
| `limite-richieste` | 429 | Crawlers, other bots and scripts, over about 20 pages a minute per bot and IP |
| `regola-demo` | 403 | What `BLOCK_EXTRA` in `wrangler.jsonc` says, e.g. `OAI-SearchBot:prodotto`; off by default |
| `origine` | 403, 429 | Not ours: GitHub Pages answered so |

Agents acting for a person (ChatGPT-User, Claude-User, Perplexity-User) can go
to the checkout and are not rate limited. Browsers are never blocked or limited, so an agent that uses a
normal Chrome user agent passes as a browser here. Cloudflare counts the limit
per location and approximately.

## What it sends

Logs with `log.source = "footprints-proxy"`:

| Field | Meaning |
| --- | --- |
| `url.path`, `http.request.method`, `http.response.status_code`, `http.response.body.size` | The request and its answer (size before compression) |
| `ax.ttfb.ms` | Until GitHub Pages started to answer; missing when the Worker answered by itself |
| `user_agent.original`, `ax.client.kind`, `ax.client.name` | Kind: `crawler_ai`, `bot`, `strumento`, `browser` |
| `ax.crawler.provider`, `ax.crawler.family` | AI crawlers only; families as in the `ax.crawler.daily` contract |
| `ax.verified` | The IP is in the provider's published ranges (OpenAI, Anthropic, Perplexity); missing when unknown |
| `ax.page.group` | `home`, `prodotto`, `carrello`, `checkout`, `ordine`, `file_agenti`, `risorsa` (images, styles), `altro` |
| `ax.block.rule` | See above |
| `ax.simulated`, `ax.visit` | From the simulators; `ax.visit` is the `fp_visit` id, kept in a cookie for the whole visit, so a request joins its RUM session and the simulator's log |
| `client.asn`, `client.org`, `client.country`, `ax.referrer.host` | Where it comes from |

No client IP addresses, query strings or cookies are sent.

`dql/crawler-daily.dql` turns the logs into `ax.crawler.daily` rows;
`dql/blocks.dql` lists the 403s and 429s by rule.

## Try it locally

```bash
cd proxy
npm install
npm test
```

The tests run the Worker in Cloudflare's runtime, between the built shop and a
stand-in for Dynatrace: nothing leaves the machine.

## Publish

Needs a free Cloudflare account (100,000 requests a day) and a Dynatrace access
token with the `logs.ingest` scope.

```bash
cd proxy
npm install
npx wrangler login
npx wrangler deploy                     # prints https://footprints-shop.<account>.workers.dev
npx wrangler secret put DT_ENV_URL      # the environment's API address: https://<id>.live.dynatrace.com,
                                        # or its equivalent without ".apps" on other stages
npx wrangler secret put DT_TOKEN
```

Until both secrets are set the shop works and nothing is sent. Then send the
simulated crawlers and look for the logs:

```bash
node ../sim/crawl.mjs --site https://footprints-shop.<account>.workers.dev/footprints-demo-shop/
npx wrangler tail                       # shows "Log not sent: …" if Dynatrace refuses them
```

Last, set the repository variable `SHOP_SITE` (Settings › Secrets and variables ›
Actions › Variables) to that same address, with the final `/`: the scheduled
visitors then go through the Worker too, together with the simulated crawlers.
