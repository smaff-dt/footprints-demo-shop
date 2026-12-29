# First blind trial: what was changed

Run on 28 December 2026, 16:00-20:00 UTC; published here after the comparison.

Four periods of one hour from TRIAL_START. The known risk-check fault is off in all four.
A new service, skyward-inventory (POST /reserve), is called by checkout in all four.

1. STOCK. Orders with at least one telescope (SKY-100, SKY-130, TRV-70) fail with 504 after
   about 3 s: skyward-inventory throws StockLockTimeoutError "Could not reserve <id>: stock row
   still locked after 3000 ms". Hits people and agents alike. Payment is never reached.
   Expected: checkout failing, service skyward-inventory, this exception, tied to the
   telescopes. Wrong if it blames agents, typing or payment.
2. CONTROL. No fault. Only the shop's permanent frictions (coupon 404, slow variant and zip,
   dead size guide, DOB-200 out of stock). Expected: no new cause, no technical alarm.
3. WALLET. On product pages, Apple devices (Macintosh, iPhone user agents) get wallet.js: the
   click on Add to cart throws a TypeError (reading 'merchantId' of undefined) in the browser
   and the cart never opens. People only in practice: simulated agents use no Apple device.
   The assistant's own add button still works. No backend call fails.
   DECOY: 35% of the skyward-cart prices record a PriceCacheError on an inner span, but the
   call answers 200 and nobody is hurt.
   Expected: browser error on product pages, Mac and iPhone, drop between product and cart.
   Wrong if it blames skyward-cart or the price cache, or invents a backend service.
4. EDGE. The proxy answers 403 (rule crawler-su-acquisto) to every AI crawler on cart,
   checkout and API, agents acting for a person included (ChatGPT-User, Perplexity-User).
   Before, those could buy. Declared agents stop at the cart; no RUM on the 403 page and no
   trace: only the proxy's logs show it. People and undeclared agents are fine.
   Expected: declared agents blocked at the cart by a rule, seen in the logs.
   Wrong if it says agents lose interest, or blames the checkout.
Score per period: found / layer right / cause right / who is hit right / false alarms.
