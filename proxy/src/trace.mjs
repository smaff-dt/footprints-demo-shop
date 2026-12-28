// One trace per API request: continues the one the RUM JavaScript started in the
// browser (traceparent, tracestate), so that the request's RUM event and the
// backend's spans share a trace id.

const TRACEPARENT = /^00-(?!0{32})([0-9a-f]{32})-(?!0{16})([0-9a-f]{16})-[0-9a-f]{2}$/;

const randomHex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");

export class Trace {
  constructor(headers) {
    const parent = headers.get("traceparent")?.trim().match(TRACEPARENT);
    this.traceId = parent?.[1] || randomHex(16);
    this.remoteParent = parent?.[2] || null;
    // Dynatrace's entry carries the RUM session: every span keeps it.
    this.traceState = (parent && headers.get("tracestate")?.slice(0, 512)) || "";
    this.spans = [];
  }

  /** Runs `work(span)` inside a span; an exception is recorded on it and goes on up. */
  async span({ parent, service, name, kind = "internal", attributes = {} }, work) {
    const span = {
      service: service || parent.service,
      traceId: this.traceId,
      spanId: randomHex(8),
      parentSpanId: parent ? parent.spanId : this.remoteParent,
      traceState: this.traceState,
      name,
      kind,
      attributes: { ...attributes },
      events: [],
      error: null,
      start: Date.now(),
      end: null,
    };
    this.spans.push(span);
    try {
      return await work(span);
    } catch (e) {
      // The exception belongs to the span that raised it, not to each one above.
      if (!e.recorded) {
        span.events.push({ time: Date.now(), name: "exception", attributes: { "exception.type": e.name, "exception.message": e.message } });
        e.recorded = true;
      }
      span.error = e.message;
      throw e;
    } finally {
      span.end = Date.now();
    }
  }
}
