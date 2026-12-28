// OpenTelemetry spans as OTLP protobuf. Dynatrace takes no JSON here, and the
// OpenTelemetry SDK is a lot of code for the few messages needed: this writes them
// by hand. Field numbers from opentelemetry-proto, trace/v1/trace.proto.

const utf8 = new TextEncoder();

function varint(n) {
  const out = [];
  let v = BigInt.asUintN(64, BigInt(n));
  while (v > 127n) {
    out.push(Number(v & 127n) | 128);
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

const tag = (field, wire) => varint((field << 3) | wire);

function bytes(field, data) {
  return [...tag(field, 2), ...varint(data.length), ...data];
}
const string = (field, s) => (s ? bytes(field, utf8.encode(s)) : []);
const enumeration = (field, n) => (n ? [...tag(field, 0), ...varint(n)] : []);
function fixed64(field, n) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return [...tag(field, 1), ...b];
}
function fixed32(field, n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return [...tag(field, 5), ...b];
}
const hex = (s) => Uint8Array.from(s.match(/../g) || [], (h) => parseInt(h, 16));
const nanos = (ms) => BigInt(Math.round(ms)) * 1_000_000n;

function anyValue(v) {
  if (typeof v === "boolean") return [...tag(2, 0), v ? 1 : 0];
  if (Number.isInteger(v)) return [...tag(3, 0), ...varint(v)];
  if (typeof v === "number") {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, v, true);
    return [...tag(4, 1), ...b];
  }
  return bytes(1, utf8.encode(String(v)));
}

const attributes = (field, attrs) =>
  Object.entries(attrs || {})
    .filter(([, v]) => v != null)
    .flatMap(([k, v]) => bytes(field, [...string(1, k), ...bytes(2, anyValue(v))]));

export const KIND = { internal: 1, server: 2, client: 3 };

function span(s) {
  return [
    ...bytes(1, hex(s.traceId)),
    ...bytes(2, hex(s.spanId)),
    ...string(3, s.traceState),
    ...(s.parentSpanId ? bytes(4, hex(s.parentSpanId)) : []),
    ...string(5, s.name),
    ...enumeration(6, KIND[s.kind]),
    ...fixed64(7, nanos(s.start)),
    ...fixed64(8, nanos(s.end)),
    ...attributes(9, s.attributes),
    ...s.events.flatMap((e) => bytes(11, [...fixed64(1, nanos(e.time)), ...string(2, e.name), ...attributes(3, e.attributes)])),
    ...(s.error ? bytes(15, [...string(2, s.error), ...enumeration(3, 2)]) : []),
    ...fixed32(16, 1), // sampled
  ];
}

/** Spans ({ service, … }) → ExportTraceServiceRequest, one resource per service. */
export function encodeTraces(spans, resource = {}) {
  const services = [...new Set(spans.map((s) => s.service))];
  return Uint8Array.from(
    services.flatMap((service) => {
      const own = spans.filter((s) => s.service === service);
      return bytes(1, [
        ...bytes(1, attributes(1, { "service.name": service, ...resource })),
        ...bytes(2, [...bytes(1, string(1, "footprints-proxy")), ...own.flatMap((s) => bytes(2, span(s)))]),
      ]);
    }),
  );
}
