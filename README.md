# Footprints demo shop

A small fictional shop ("Skyward Optics") with **simulated visitors**, to check
[Footprints](https://github.com/smaff-dt/Footprints-mvp) against numbers we
know. The visitors follow the probabilities in `sim/config.json` and log
everything they really do; `sim/report.mjs` turns the logs into what Footprints
should show. Nothing is for sale.

## What is in it

| Part | Where |
| --- | --- |
| The shop: home, 10 product pages, cart, checkout, order confirmation | `site/` (source), `docs/` (built, served by GitHub Pages) |
| The Dynatrace RUM JavaScript tag, first in every page's `<head>` | `site/rum-tag.html` |
| Simulated visitors (Playwright) | `sim/visit.mjs`, probabilities in `sim/config.json` |
| What Footprints should show, and who the visitors really were | `sim/report.mjs` |
| Server side: a Cloudflare Worker that logs every request to Dynatrace, with bot rules (403, 429) and a traced backend for cart and checkout; see [proxy/README.md](proxy/README.md) | `proxy/` |
| Simulated crawlers, for the proxy | `sim/crawl.mjs` |
| 150 visits per run on GitHub Actions; logs on the `logs` branch | `.github/workflows/visitors.yml` |

Like real shops, it has a sticky header, a cookie banner fixed at the bottom,
product pictures shown late by a script, a layout for desktop, tablet and
phone, and visits arriving from a newsletter (`?utm_source=newsletter`).

### Friction built in on purpose

| Where | What | Footprints metric |
| --- | --- | --- |
| Product pages, Aperture buttons (Large, Pro) | The page takes 450 ms to react | Slow response |
| Checkout, Zip code | 300 ms for every key typed | Slow response |
| Cart, Apply coupon | The coupon service is missing: the request fails (404) and the page throws an error. 40% of the visitors it happens to leave right after (`cart.couponErrorLeave`; the log has `couponError` and `leftAfterCouponError`) | Errors after click, lower conversion |
| Product pages, "Which size is right for me?" | Looks like a link, does nothing; half the visitors who click it click 4 times | Rage clicks |

### Visitors

- 70% desktop (1920, 1536, 1440, 1366 and 1280 px wide windows), 30% phones
  (390, 412 and 360 px).
- 80% land on the home page (15% of them from the newsletter), 20% on a
  product page.
- They scroll to a chosen depth, click at a random spot inside elements, and
  follow home → product → cart → checkout → order confirmed, each step with
  its own probability.

### Out of stock

A product with `stock: "out_of_stock"` in `site/products.mjs` (now the Deep Sky
200 Dobsonian, `DOB-200`, the one "Shop the sale" opens) shows "Out of stock"
and a disabled Add to cart button. The page says so in three ways:

- to people, on the page;
- to search engines and AI agents, in a schema.org `Product` (JSON-LD) with
  `offers.availability` `https://schema.org/OutOfStock` (every product page
  has one, `InStock` for the others);
- to Dynatrace, with the new RUM JavaScript API: every product page sends
  `dynatrace.sendEvent` with `event_properties.product.id` and
  `event_properties.product.availability` (`in_stock` or `out_of_stock`). In
  `user.events` they are custom events with these fields. Dynatrace keeps
  them only if the two keys are in the frontend's allowed API-reported
  properties (Experience Vitals › frontend › Settings › Capture properties),
  unless config-less properties are on.

In the simulator, 60% of the people and 70% of the agents who land on it
leave (`outOfStock` in `sim/config.json`); the others look at another product.
The log marks those visits with `outOfStockSeen: true`.

### Shop assistant

Every page has an **Ask Skyward** button (bottom right) that opens a small
shop assistant. It is the "AI the shop invests in" of the demo, kept simple:
no LLM, keyword rules in `site/shop.js` (`RULES`). It understands six
suggestions and free questions about first telescopes, planets, galaxies,
travel, the Sun, binoculars, gifts and accessories, recommends one product,
and can add it to the cart, then takes the visitor there.

It reports every step to Dynatrace RUM as custom events (`dynatrace.sendEvent`):

| Key (`event_properties.…`) | Values |
| --- | --- |
| `assistant.step` | `opened`, `asked`, `not_understood`, `recommended`, `opened_product`, `added_to_cart`, `closed` |
| `assistant.conversation` | One id per browser tab session, on every step |
| `assistant.page` | Where it was used: `home`, `product`, `cart`, `checkout`, `order_confirmed` |
| `assistant.intent` | On `asked`, `recommended`, `added_to_cart`: `beginner`, `planets`, `deep_sky`, `travel`, `solar`, `binoculars`, `gift`, `accessories`, `unknown` |
| `product.id` | On `recommended`, `opened_product`, `added_to_cart` |

The order confirmation page reports the **verified outcome**:
`order.products` (product ids, comma separated), `order.value` (USD) and,
when an assistant line was in the cart, `assistant.conversation`.

`added_to_cart` is what the assistant **says** it did. FRICTION: it does not
check stock, so for the Deep Sky 200 (out of stock, what "Galaxies and
nebulae" leads to) it says "added to your cart" but the cart stays as it was.
Claimed adds against real orders is the assistant's funnel in Lense.

As for `product.*`, Dynatrace keeps these keys only if they are in the
frontend's allowed API-reported properties: `assistant.step`,
`assistant.conversation`, `assistant.page`, `assistant.intent`,
`order.products`, `order.value`.

In the simulator (`assistant` in `sim/config.json`), 12% of the people, 35%
of the declared agents and 15% of the undeclared agents open it on the page
they land on. People pick a suggestion or type (35%), agents always type a
question, some of which the assistant does not understand. 55% of the people
and 70% of the agents accept its Add to cart. Visitors who find an empty cart
leave. The log has `assistant: { page, question, typed, understood,
recommended, claimedAdd, inCart }` and `emptyCart`; `report.md` has a "Shop
assistant" section.

#### The assistant as an AI system

Each answer is reported as a model call would be, on the `recommended` and
`not_understood` steps:

| Key (`event_properties.…`) | Values |
| --- | --- |
| `assistant.model` | `assistant-small` (questions up to 30 characters) or `assistant-large` (longer ones) |
| `assistant.tokens_in` | Prompt tokens: about 1,900 (small) or 3,400 (large), plus the question |
| `assistant.tokens_out` | Answer tokens (answer length / 4) |
| `assistant.latency_ms` | How long the visitor waited for the answer: small 350–900 ms, large 1.3–3.4 s, with a slow tail (+3–8 s for 3% of the small and 10% of the large answers) |

The answer really takes that long (a "…" bubble in the meantime). Cost is not
sent: Lense computes it from the tokens and a price per model.

FRICTION (wrong answers): the small model picks the wrong product for 20% of
the questions it understands (`MISROUTE` in `site/shop.js`, e.g. galaxies →
the planets telescope). Whether an answer was wrong is not sent: it shows in
what the visitor does next and in the verified order. In the simulator a
wrong answer (not the product of `assistant.expected` for the question) is
followed by asking again with a longer question, which goes to the large
model (50%), closing the assistant (30%), or going on with it. People wait
2.5–9 s for an answer, then close it; agents wait 20 s. The log also has
`waitedMs`, `gaveUpWaiting`, `wrongAnswer`, `askedAgain` and
`closedAfterWrongAnswer`; `report.md` has "Waits and wrong answers".

These four keys too must be in the frontend's allowed API-reported
properties (`tokens_in`, `tokens_out` and `latency_ms` as numbers).

### Visits from AI answers

12% of the people arrive from a link in an AI answer (`aiReferral` in
`sim/config.json`): ChatGPT 55% (referrer `https://chatgpt.com/` and
`?utm_source=chatgpt.com`, as ChatGPT adds it), Perplexity 18%, Gemini 10%,
Copilot 9%, Claude 8% (referrer only). 80% of them land on a product page.
In Dynatrace the referrer is `page.source.url.*` of the first view. The log has
`aiReferral` (`chatgpt`, `perplexity`…); `report.md` has a "Visits from AI
answers" section. The shares are indicative, not market data.

### People and AI agents

Each visit is played by an **actor**, logged as `actor` with a `profile`:

| Actor | Share | Profile | How it behaves |
| --- | ---: | --- | --- |
| `person` | 75% | `person-desktop`, `person-mobile` | As above: scrolls with the wheel, moves the mouse, accepts or rejects the cookie banner, types the zip code key by key. Holds each click and key down for 40–140 ms (`people.pressMs`) |
| `agent-declared` | 10% | `declared` | Says who it is: user agent with `ChatGPT-User/1.0; +https://openai.com/bot`. Quick and direct. Desktop windows from 1280×800 to 1920×1080 |
| `agent-undeclared` | 15% | `undeclared` | Normal Chrome user agent. Varied windows, 15% of them mobile with an Android Chrome user agent; no wheel and no mouse moves, clicks without moving to the element, waits 100–300 ms, opens product pages by URL, reads the page text, ignores the cookie banner and the coupon, fills the zip code in one go. 30% of them scroll by script while reading (logged as `scriptScroll`) |

Shares are `actors` in `sim/config.json`; the agents' own step probabilities
are in `agents` in the same file, separate from the people's:

| Step | Declared agent | Undeclared agent |
| --- | ---: | ---: |
| Lands on a product page (by URL) | 70% | 100% |
| Product pages seen | 1–3 | 1–2 |
| Product → add to cart | 60% | 50% |
| Cart → checkout | 70% | 60% |
| Checkout → places the order | 30% | 60% |

How hard the agents are to tell from people, all in `agents` in `sim/config.json`:

| Setting | What it does |
| --- | --- |
| `viewports` | Windows the agent picks from, by weight. A window with `mobile: true` uses `userAgentMobile`, touch and DPR 3, so the user agent always matches the window |
| `clickJitterPx` | Clicks land up to this many pixels from the element's centre (3), not on the exact centre |
| `scriptScroll` (undeclared) | `share` of the agents that scroll by script (`window.scrollBy`), in `steps` of `stepPx` with `pauseMs` between them; logged as `scriptScroll: true` on the visit and `scriptScrolls` on each view |

Declared agents usually stop before paying (they hand the payment back to
the person): those visits are logged with `stoppedAt: "payment"`. There is no
LLM behind the agents for now: they follow these probabilities.

### Matching a visit with Dynatrace

- Every visit enters with `?fp_visit=<visit id>` in the URL (after the
  newsletter parameters, when there are any); the same id is `id` in the log,
  so a Dynatrace session can be matched with what the visitor really was.
- At the end of a visit the Dynatrace cookies (`dt*`, `rx*`) are saved in the
  log as `rumCookies`.
- Visits run against `localhost` are tagged `local-test` in the log (`tag`).
  They still reach Dynatrace through the RUM tag. They also log `uaCheck`:
  the user agent and client hints the page saw, and how many requests said
  "Headless" (it must be 0).
- The browser runs in Chrome's new headless mode (Playwright channel
  `chromium`), and visits with a Chrome user agent get matching client hints
  (`Sec-CH-UA`, `navigator.userAgentData`: Google Chrome, same version and
  platform). The default headless shell announced `HeadlessChrome` in its
  client hints, so Dynatrace counted simulated people as robots. Visits with a
  Safari or ChatGPT-User user agent keep Chromium's own client hints (real
  Safari has none).

### How many visits

The workflow asks for a run every 20 minutes, but GitHub starts scheduled
runs only when it has capacity: in practice **1 to 4 runs a day**, so about
**150 to 600 visits a day** (150 per run), not the 7,000+ the schedule
suggests. A run of 150 visits with 6 browsers takes about 6 minutes. For
more visits, start the workflow by hand (Actions → Simulated visitors → Run
workflow) with a larger number.

## Use

```bash
npm install
npm run build                 # site/ → docs/
npm run serve                 # http://localhost:8300/
node sim/visit.mjs --site http://localhost:8300/ --visits 10 --log logs/local.jsonl
node sim/visit.mjs --site http://localhost:8300/ --visits 1 --actor agent-declared --log logs/local.jsonl
node sim/report.mjs logs      # → report.md
```

To check Footprints: take snapshots of the shop's pages in Footprints (app:
the shop's frontend on the Dynatrace environment), set the period to the
days the visitors ran, and compare with `report.md`, built from the `logs`
branch for the same days (`--since 2026-11-24`). Compare shares rather than
counts: Dynatrace may drop or still be closing a few sessions.
