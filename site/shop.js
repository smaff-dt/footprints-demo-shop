// Behaviour shared by every page of the demo shop. The friction built in on
// purpose is marked FRICTION: it is what Footprints should find.
(function () {
  var BASE = document.documentElement.getAttribute("data-base") || "./";

  // Behind the proxy (proxy/) the shop has a backend for cart and checkout, and the
  // page says so. On GitHub Pages it has none: everything stays in the browser.
  var BACKEND = document.documentElement.getAttribute("data-backend") === "on";
  function post(path, data) {
    return fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
  }
  function cartItems() {
    return readCart().map(function (l) { return { id: l.id, qty: l.qty }; });
  }

  // Busy wait: keeps the page from reacting, like heavy code on a real site.
  function busy(ms) {
    var end = performance.now() + ms;
    while (performance.now() < end) {
      /* nothing */
    }
  }

  // Sends a custom event to Dynatrace RUM (event properties, new RUM JavaScript
  // API). The tag may still be starting: try for a few seconds. Dynatrace keeps
  // each key only if it is in the frontend's allowed API-reported properties.
  function rumEvent(props) {
    var tries = 0;
    (function send() {
      var dt = window.dynatrace;
      if (dt && typeof dt.sendEvent === "function") dt.sendEvent(props);
      else if (tries++ < 20) setTimeout(send, 250);
    })();
  }

  // Cart, kept in the browser.
  function readCart() {
    try {
      return JSON.parse(localStorage.getItem("demo-cart") || "[]");
    } catch (e) {
      return [];
    }
  }
  function writeCart(lines) {
    try {
      localStorage.setItem("demo-cart", JSON.stringify(lines));
    } catch (e) {
      /* private mode */
    }
  }
  function cartCount() {
    return readCart().reduce(function (n, l) { return n + l.qty; }, 0);
  }
  function showCount() {
    var el = document.getElementById("cart-count");
    if (el) el.textContent = String(cartCount());
  }

  // Cookie banner, fixed at the bottom until answered.
  function cookies() {
    var banner = document.getElementById("cookie-banner");
    if (!banner) return;
    var answered = null;
    try {
      answered = localStorage.getItem("demo-cookies");
    } catch (e) {
      /* ignore */
    }
    if (!answered) banner.classList.add("show");
    banner.querySelectorAll("button").forEach(function (b) {
      b.addEventListener("click", function () {
        try {
          localStorage.setItem("demo-cookies", b.getAttribute("data-answer"));
        } catch (e) {
          /* ignore */
        }
        banner.classList.remove("show");
      });
    });
  }

  // Pictures shown late by a script, as many shops do (lazy loading by hand).
  function latePictures() {
    var boxes = document.querySelectorAll("[data-picture]");
    boxes.forEach(function (box, i) {
      var url = box.getAttribute("data-picture");
      var show = function () {
        box.style.backgroundImage = 'url("' + url + '")';
      };
      var delay = 200 + (i % 5) * 250;
      if ("IntersectionObserver" in window) {
        var io = new IntersectionObserver(function (entries) {
          if (entries.some(function (e) { return e.isIntersecting; })) {
            io.disconnect();
            setTimeout(show, delay);
          }
        }, { rootMargin: "200px" });
        io.observe(box);
      } else {
        setTimeout(show, delay);
      }
    });
  }

  // Newsletter: a confirmation, nothing is sent.
  function newsletter() {
    var form = document.getElementById("newsletter-form");
    if (!form) return;
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      form.style.display = "none";
      document.getElementById("newsletter-thanks").style.display = "block";
    });
  }

  // Product page.
  function productPage() {
    var add = document.getElementById("add-to-cart");
    if (!add) return;
    // Tells Dynatrace RUM whether the product could be bought (event properties,
    // new RUM JavaScript API). The tag may still be starting: try for a few seconds.
    var product = document.querySelector(".product");
    if (product) {
      rumEvent({
        "event_properties.product.id": product.getAttribute("data-product-id"),
        "event_properties.product.availability": product.getAttribute("data-availability"),
      });
    }
    // FRICTION (slow response): choosing an aperture recalculates everything, 450 ms.
    document.querySelectorAll(".variant").forEach(function (b) {
      b.addEventListener("click", function () {
        busy(450);
        document.querySelectorAll(".variant").forEach(function (o) { o.classList.toggle("selected", o === b); });
        document.getElementById("variant-note").textContent = "Selected: " + b.textContent;
      });
    });
    // FRICTION (dead click): looks like a link, does nothing.
    document.getElementById("size-guide").addEventListener("click", function (e) {
      e.preventDefault();
    });
    add.addEventListener("click", function () {
      if (add.disabled) return;
      var lines = readCart();
      var id = add.getAttribute("data-id");
      var line = lines.find(function (l) { return l.id === id; });
      var qty = parseInt(document.getElementById("qty").value, 10) || 1;
      if (line) line.qty += qty;
      else lines.push({ id: id, name: add.getAttribute("data-name"), price: Number(add.getAttribute("data-price")), qty: qty });
      writeCart(lines);
      location.href = BASE + "cart";
    });
  }

  // Cart page.
  function cartPage() {
    var body = document.getElementById("cart-body");
    if (!body) return;
    var lines = readCart();
    var total = 0;
    body.innerHTML = "";
    if (lines.length === 0) {
      body.innerHTML = '<tr><td colspan="4">Your cart is empty.</td></tr>';
    }
    lines.forEach(function (l) {
      total += l.price * l.qty;
      var tr = document.createElement("tr");
      tr.innerHTML = "<td>" + l.name + "</td><td>" + l.qty + "</td><td>$" + l.price + "</td><td>$" + l.price * l.qty + "</td>";
      body.appendChild(tr);
    });
    document.getElementById("cart-total").textContent = "$" + total;
    // The backend's price is the one that counts.
    if (BACKEND && lines.length) {
      post("api/cart", { items: cartItems() })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (priced) {
          if (priced) document.getElementById("cart-total").textContent = "$" + priced.total;
        })
        .catch(function () { /* the browser's total stays */ });
    }
    // FRICTION (error after click): the coupon service is missing, so the
    // request fails (404) and the page throws an error.
    document.getElementById("apply-coupon").addEventListener("click", function () {
      var msg = document.getElementById("coupon-message");
      var code = document.getElementById("coupon-code").value || "WINTER";
      fetch(BASE + "api/coupon?code=" + encodeURIComponent(code))
        .then(function (r) {
          if (!r.ok) throw new Error("Coupon service failed: HTTP " + r.status);
          return r.json();
        })
        .catch(function (err) {
          msg.textContent = "Sorry, we could not check this coupon.";
          setTimeout(function () {
            throw err;
          });
        });
    });
  }

  // Checkout page.
  function checkoutPage() {
    var form = document.getElementById("checkout-form");
    if (!form) return;
    // FRICTION (slow response): checking the zip code on every key, 300 ms.
    document.getElementById("zip").addEventListener("input", function () {
      busy(300);
    });
    // How the form was typed, for the backend's risk check: how many keys, in how long.
    var keys = 0, firstKey = 0, lastKey = 0;
    form.addEventListener("keydown", function (e) {
      keys++;
      firstKey = firstKey || e.timeStamp;
      lastKey = e.timeStamp;
    });
    function confirmed() {
      // The order, kept until the confirmation page reports it to Dynatrace.
      try {
        sessionStorage.setItem("demo-last-order", JSON.stringify(readCart()));
      } catch (err) {
        /* ignore */
      }
      writeCart([]);
      location.href = BASE + "order-confirmed";
    }
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      if (!BACKEND) return confirmed();
      var button = document.getElementById("place-order");
      // Made here, not in the page: on GitHub Pages the checkout stays as it was.
      var message = document.getElementById("checkout-message");
      if (!message) {
        message = document.createElement("div");
        message.className = "message";
        message.id = "checkout-message";
        message.setAttribute("role", "alert");
        button.parentNode.appendChild(message);
      }
      button.disabled = true;
      message.textContent = "";
      // What was typed (name, address, card) never leaves the browser.
      post("api/checkout", { items: cartItems(), form: { keystrokes: keys, typingMs: Math.round(lastKey - firstKey) } })
        .then(function (r) {
          if (!r.ok) throw new Error("HTTP " + r.status);
          confirmed();
        })
        .catch(function () {
          button.disabled = false;
          message.textContent = "Sorry, we could not place your order. Please try again.";
        });
    });
  }

  // Order confirmed: the verified outcome. Tells Dynatrace what was really
  // ordered, its value, and the assistant conversation that led to it, if any.
  function confirmedPage() {
    if (!document.getElementById("back-to-shop")) return;
    var lines;
    try {
      lines = JSON.parse(sessionStorage.getItem("demo-last-order") || "null");
      sessionStorage.removeItem("demo-last-order");
    } catch (e) {
      lines = null;
    }
    if (!lines || !lines.length) return;
    var conv = lines.map(function (l) { return l.conversation; }).filter(Boolean)[0] || "";
    var props = {
      "event_properties.order.products": lines.map(function (l) { return l.id; }).join(","),
      "event_properties.order.value": lines.reduce(function (s, l) { return s + l.price * l.qty; }, 0),
    };
    if (conv) props["event_properties.assistant.conversation"] = conv;
    rumEvent(props);
  }

  // ---- Shop assistant: a simple rule-based assistant, the "AI the shop invests
  // in" of the demo. It picks a product from keywords, adds it to the cart, and
  // reports every step to Dynatrace RUM (event_properties.assistant.*):
  //   opened → asked → recommended (or not_understood) → added_to_cart.
  // "added_to_cart" is what the assistant SAYS it did. What really happened is
  // in the cart and in the order (event_properties.order.*).
  // FRICTION (broken promise): the assistant does not check stock. For the
  // Deep Sky 200 (out of stock) it says "added to your cart", but the cart
  // refuses it and stays as it was.
  var RULES = [
    { intent: "deep_sky", words: ["galax", "nebula", "deep sky", "deep-sky", "faint", "dobson", "bigger", "biggest", "large aperture"], product: "DOB-200" },
    { intent: "planets", words: ["planet", "saturn", "jupiter", "mars", "rings"], product: "SKY-130" },
    { intent: "travel", words: ["travel", "holiday", "vacation", "light", "portable", "compact", "camping", "trip"], product: "TRV-70" },
    { intent: "solar", words: ["sun", "solar", "eclipse"], product: "FLT-SUN" },
    { intent: "binoculars", words: ["binocular", "bird", "hiking", "both eyes"], product: "BIN-1050" },
    { intent: "gift", words: ["gift", "present", "under $100", "cheap", "budget", "book", "atlas"], product: "BK-ATLAS" },
    { intent: "accessories", words: ["eyepiece", "accessor", "mount", "tracking"], product: "EYE-KIT" },
    { intent: "beginner", words: ["first", "beginner", "start", "kid", "child", "moon", "easy"], product: "SKY-100" },
  ];
  var WHY = {
    deep_sky: "With 200 mm of aperture it gathers the faint light of galaxies and nebulae.",
    planets: "Its 130 mm mirror shows Saturn's rings and Jupiter's bands.",
    travel: "It fits in a backpack and sets up in a minute.",
    solar: "It makes the Sun safe to look at, eclipses included.",
    binoculars: "Wide field, bright image: the classic for scanning the Milky Way.",
    gift: "A favourite present: every season's sky, on paper.",
    accessories: "Four eyepieces to get more out of the telescope you already have.",
    beginner: "Easy to set up, sharp views of the Moon, nothing to collimate.",
  };
  // ---- The assistant as an AI system. In the demo the "models" are the rules
  // above, but each answer is reported as a model call would be: which model
  // answered, tokens in and out, and how long the visitor waited
  // (event_properties.assistant.model / tokens_in / tokens_out / latency_ms, on
  // the "recommended" and "not_understood" steps). Cost is not sent: Lense
  // computes it from the tokens and a price per model.
  // Routing: short questions go to the small model, longer ones to the large.
  // FRICTION (wrong answers): the small model sometimes picks the wrong product
  // (MISROUTE); the large one is right but slow, with a long tail. Whether an
  // answer was wrong is not sent: it shows in what the visitor does next (asks
  // again, leaves) and in the verified order.
  var MODELS = {
    small: { id: "assistant-small", prompt: 1900, perWord: 1.4, wait: [350, 900], tail: 0.03, misroute: 0.2 },
    large: { id: "assistant-large", prompt: 3400, perWord: 1.4, wait: [1300, 3400], tail: 0.1, misroute: 0 },
  };
  var MISROUTE = { deep_sky: "planets", planets: "beginner", travel: "binoculars", solar: "beginner", binoculars: "travel", gift: "accessories", accessories: "gift", beginner: "gift" };
  function route(question) {
    return String(question).length > 30 ? MODELS.large : MODELS.small;
  }
  function modelCall(model, question, answer) {
    var w = model.wait;
    var ms = w[0] + Math.random() * (w[1] - w[0]);
    if (Math.random() < model.tail) ms += 3000 + Math.random() * 5000;
    var words = String(question).split(/\s+/).filter(Boolean).length;
    return {
      "assistant.model": model.id,
      "assistant.tokens_in": Math.round(model.prompt + words * model.perWord + Math.random() * 120),
      "assistant.tokens_out": Math.round(String(answer).length / 4 + 12),
      "assistant.latency_ms": Math.round(ms),
    };
  }
  function catalogue(id) {
    return (window.SKYWARD_PRODUCTS || []).filter(function (p) { return p.id === id; })[0];
  }
  function understand(text) {
    var t = String(text || "").toLowerCase();
    for (var i = 0; i < RULES.length; i++) {
      for (var j = 0; j < RULES[i].words.length; j++) if (t.indexOf(RULES[i].words[j]) >= 0) return RULES[i];
    }
    return null;
  }
  function pageType() {
    var p = location.pathname;
    if (/\/product\//.test(p)) return "product";
    if (/\/cart/.test(p)) return "cart";
    if (/\/checkout/.test(p)) return "checkout";
    if (/\/order-confirmed/.test(p)) return "order_confirmed";
    return "home";
  }
  function conversationId() {
    var id = null;
    try {
      id = sessionStorage.getItem("demo-assistant-conversation");
    } catch (e) {
      /* ignore */
    }
    if (!id) {
      id = "c-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
      try {
        sessionStorage.setItem("demo-assistant-conversation", id);
      } catch (e) {
        /* ignore */
      }
    }
    return id;
  }
  function assistantEvent(step, extra) {
    var props = {
      "event_properties.assistant.step": step,
      "event_properties.assistant.conversation": conversationId(),
      "event_properties.assistant.page": pageType(),
    };
    for (var k in extra || {}) props["event_properties." + k] = extra[k];
    rumEvent(props);
  }
  function assistant() {
    var open = document.getElementById("assistant-open");
    var panel = document.getElementById("assistant-panel");
    if (!open || !panel) return;
    var log = document.getElementById("assistant-log");
    var input = document.getElementById("assistant-input");
    function say(text, who) {
      var p = document.createElement("p");
      p.className = who;
      p.textContent = text;
      log.appendChild(p);
      log.scrollTop = log.scrollHeight;
      return p;
    }
    open.addEventListener("click", function () {
      panel.hidden = false;
      open.hidden = true;
      assistantEvent("opened");
      input.focus();
    });
    document.getElementById("assistant-close").addEventListener("click", function () {
      panel.hidden = true;
      open.hidden = false;
      assistantEvent("closed");
    });
    function ask(question) {
      if (!question) return;
      say(question, "me");
      var rule = understand(question);
      var model = route(question);
      if (rule && Math.random() < model.misroute) {
        var wrong = MISROUTE[rule.intent];
        rule = RULES.filter(function (r) { return r.intent === wrong; })[0] || rule;
      }
      assistantEvent("asked", rule ? { "assistant.intent": rule.intent } : { "assistant.intent": "unknown" });
      var answer = rule
        ? "I recommend the " + catalogue(rule.product).name + ". " + WHY[rule.intent]
        : "Sorry, I did not get that. Try one of the suggestions: first telescope, planets, galaxies, travel, binoculars or a gift.";
      var call = modelCall(model, question, answer);
      var typing = say("…", "bot typing");
      setTimeout(function () {
        typing.remove();
        reply(rule, answer, call);
      }, call["assistant.latency_ms"]);
    }
    function reply(rule, answer, call) {
      say(answer, "bot");
      if (!rule) {
        assistantEvent("not_understood", call);
        return;
      }
      var p = catalogue(rule.product);
      var props = { "assistant.intent": rule.intent, "product.id": p.id };
      for (var k in call) props[k] = call[k];
      assistantEvent("recommended", props);
      var card = document.createElement("div");
      card.className = "assistant-reco";
      card.innerHTML =
        '<span class="name"></span><span class="price"></span>' +
        '<div class="row"><button type="button" class="btn btn-primary" id="assistant-add">Add to cart</button>' +
        '<a class="btn btn-ghost" id="assistant-view">See product</a></div>';
      card.querySelector(".name").textContent = p.name;
      card.querySelector(".price").textContent = "$" + p.price;
      var view = card.querySelector("#assistant-view");
      view.href = BASE + "product/" + p.id;
      view.addEventListener("click", function () {
        assistantEvent("opened_product", { "product.id": p.id });
      });
      // Earlier recommendations lose their buttons' ids: the newest is the one to use.
      log.querySelectorAll("#assistant-add, #assistant-view").forEach(function (el) { el.removeAttribute("id"); });
      log.appendChild(card);
      log.scrollTop = log.scrollHeight;
      card.querySelector(".btn-primary").addEventListener("click", function () {
        // The assistant's claim: sent whatever the cart does next.
        assistantEvent("added_to_cart", { "assistant.intent": rule.intent, "product.id": p.id });
        say("Done: the " + p.name + " is in your cart. Taking you there now.", "bot");
        if (p.stock !== "out_of_stock") {
          var lines = readCart();
          var line = lines.filter(function (l) { return l.id === p.id; })[0];
          if (line) {
            line.qty += 1;
            line.conversation = conversationId();
          } else lines.push({ id: p.id, name: p.name, price: p.price, qty: 1, conversation: conversationId() });
          writeCart(lines);
        }
        setTimeout(function () {
          location.href = BASE + "cart";
        }, 600);
      });
    }
    panel.querySelectorAll(".assistant-chip").forEach(function (chip) {
      chip.addEventListener("click", function () {
        ask(chip.getAttribute("data-question"));
      });
    });
    document.getElementById("assistant-form").addEventListener("submit", function (e) {
      e.preventDefault();
      var q = input.value.trim();
      input.value = "";
      ask(q);
    });
  }

  document.addEventListener("DOMContentLoaded", function () {
    showCount();
    cookies();
    latePictures();
    newsletter();
    productPage();
    cartPage();
    checkoutPage();
    confirmedPage();
    assistant();
  });
})();
