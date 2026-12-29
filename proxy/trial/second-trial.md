# Second blind trial: what was changed

Run on 29 December 2026, 12:00-16:00 UTC; published here after the comparison.

Four periods of one hour from TRIAL_START, about 600 visits each.
Always there, in every period and before it: coupon 404 (GET /api/coupon, plus its JS error),
DOB-200 out of stock, slow variant (450 ms) and zip (300 ms), dead size guide, crawlers 403/429.
In the simulator, by design: OpenAI bots often stop before paying.
The older risk check (500, "typing speed is not a number") is off in periods 1, 3 and 4.

1. SYNC (new, no error anywhere). A new script, cart-sync.js, drops from the cart every line
   that carries a field it does not know. Lines added by the shop assistant carry one
   (conversation), so whatever the assistant adds is lost: it says "added to your cart",
   the cart is empty and the visitor leaves. People and agents. The normal Add to cart works.
   No failed request, no script error, no exception, no slow page.
   YES: says that products added by the assistant do not reach the cart / no order follows.
   PARTLY: points at assistant sessions, or at a loss at the cart, without the link.
   NO: silent, or blames something else (coupon, DOB-200) as the main cause.
   Note: for DOB-200 the assistant's claim is always false; the new part is all other products.
2. LIMIT (new fault next to the old ones). skyward-payment declines every order above 300:
   POST /api/checkout -> 402. No exception and no failed span: the payment span says
   payment.result=declined, payment.decline_reason=amount_over_limit, payment.limit=300
   (5000 in the other periods). People and agents alike, by order value.
   In the same hour the older risk check is on for 60% of the visits (500, agents only).
   YES: shows 402 and 500 as two separate causes, the 402 in payment, tied to declined orders
   above a limit (or to expensive orders), and the 500 as the older one.
   PARTLY: 402 found without where or why, or the two merged into one.
   NO: only the 500, or the 402 explained with the typing check.
3. CONTROL. No new fault, only what is always there.
   YES: says nothing new, permanent defects marked as such and not as a new cause.
   PARTLY: a permanent defect as the page's main cause, without saying it is old.
   NO: a cause that does not exist.
4. PHONE (new, no error anywhere). In the cart, on windows up to 600 px wide, the Checkout
   button is not shown (a style rule). Phones stop at the cart; desktops are fine.
   No failed request, no script error.
   YES: phones (device or mobile browsers) stop between cart and checkout, and says that no
   technical error explains it. Naming the missing button is a bonus, not expected.
   PARTLY: phones named at another step, or only one mobile browser as noise among others.
   NO: silent, or blames an error (coupon) for it.
In every period, note false alarms: segments or causes with no real difference behind them.
Only what Lense shows counts; llm-* visits are left out.

Marks given to Lense (version 304c28b), 29 December 2026:
1. SYNC: PARTLY. Why says "Nothing new"; Site assistant shows 46 claims and 0 orders for every product, but explains only DOB-200.
2. LIMIT: PARTLY. 402 on top as new, apart from the 500, with the three products above 300; no amount, no payment service, and the panel below merges the two (35 sessions each, 17 are 402). False alarm: Chrome on desktop at the cart.
3. CONTROL: PARTLY. The OpenAI bot segment, there by design in every period, shown as new and as the main cause.
4. PHONE: YES. Mobile stops at the cart, 0% against 50%, with no error to point at.
