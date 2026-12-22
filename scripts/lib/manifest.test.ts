import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { crawlDomain, isPublicAddress, isPublicDomain, isX402Challenge, pathsOnHost, probeX402Discovery, validateManifest } from "./manifest.ts";

const domain = "api.vendor.io";
const manifest = { version: "1.3", origin: domain, payout_address: "0x1111111111111111111111111111111111111111" };

function transport(responses: { body?: string; status?: number; headers?: Record<string, string>; stall?: boolean; abort?: boolean }[], addresses = ["8.8.8.8"]) {
  const calls: string[] = [];
  const methods: string[] = [];
  const sockets: string[] = [];
  const request = (url, options, receive) => {
    calls.push(url.href);
    methods.push(options.method ?? "GET");
    const req = new EventEmitter() as EventEmitter & { end: () => void };
    let response: PassThrough | undefined;
    const abort = () => {
      response?.destroy();
      req.emit("error", new Error("aborted"));
    };
    options.signal.addEventListener("abort", abort, { once: true });
    req.end = () => queueMicrotask(() => {
      options.lookup(url.hostname, { all: true }, (error, records) => {
        if (error) { options.signal.removeEventListener("abort", abort); req.emit("error", error); return; }
        sockets.push(...records.map((record) => record.address));
        const spec = responses.shift() ?? {};
        response = new PassThrough();
        Object.assign(response, { statusCode: spec.status ?? 200, headers: { "content-type": "application/json", ...spec.headers } });
        response.on("close", () => options.signal.removeEventListener("abort", abort));
        receive(response);
        if (spec.abort) { response.emit("aborted"); response.destroy(); }
        else if (!spec.stall) response.end(spec.body ?? JSON.stringify(manifest));
      });
    });
    return req;
  };
  const lookup = async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  return { calls, methods, sockets, options: { request, lookup } };
}

test("official validator accepts supported versions and custom payment protocols", () => {
  for (const version of ["1.0", "1.1", "1.2", "1.3", "1.4"]) {
    assert.equal(validateManifest({ ...manifest, version }, domain).success, true);
  }
  assert.equal(validateManifest({ ...manifest, payments: { custom: { network: "nano:mainnet" } } }, domain).success, true);
});

test("truthy version, A2A cards, malformed schema and origin mismatches are not verified", () => {
  for (const value of [null, [], { version: true }, { version: "1.3.6", skills: [] },
    { ...manifest, intents: [null] }, { ...manifest, payout_address: "" },
    { ...manifest, origin: "other.vendor.io" }, { ...manifest, origin: "vendor.io" }]) {
    assert.equal(validateManifest(value, domain).success, false);
  }
});

test("domain and IP policies reject reserved, private and mapped destinations", () => {
  for (const name of ["example.com", "a.example.org", "localhost", "a.internal", "a.test", "127.1", "127.0.0.1", "[::1]", "x@y.io", "a.io:443", "bad_label.io", "a.io/path"]) assert.equal(isPublicDomain(name), false, name);
  for (const address of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "100.64.0.1", "192.168.0.1", "::1", "fc00::1", "fe80::1", "fec0::1", "64:ff9b:1::a9fe:a9fe", "::ffff:127.0.0.1", "2001:db8::1"]) assert.equal(isPublicAddress(address), false, address);
  assert.equal(isPublicDomain("xn--bcher-kva.de"), true);
  assert.equal(isPublicAddress("3fff::1"), false);
  assert.equal(isPublicAddress("5f00::1"), false);
  assert.equal(isPublicAddress("2606:4700:4700::1111"), true);
});

test("a stalled response body reaches an explicit timeout outcome", async () => {
  const fixture = transport([{ stall: true }]);
  const start = Date.now();
  const result = await crawlDomain(domain, { ...fixture.options, timeoutMs: 30 });
  assert.equal(result.error, "timeout");
  assert.ok(Date.now() - start < 1000);
});

test("streamed body size is enforced in bytes, including Unicode and exact boundary", async () => {
  const body = JSON.stringify({ ...manifest, description: "é" });
  for (const maxBytes of [Buffer.byteLength(body), Buffer.byteLength(body) - 1]) {
    const fixture = transport([{ body }]);
    const result = await crawlDomain(domain, { ...fixture.options, maxBytes });
    assert.equal(result.success, maxBytes === Buffer.byteLength(body));
    if (!result.success) assert.equal(result.error, "too_large");
  }
});

test("malformed JSON, status, compression and aborted bodies fail without hanging", async () => {
  for (const spec of [{ body: "{" }, { status: 402 }, { headers: { "content-type": "text/html" } },
    { headers: { "content-encoding": "gzip" } }, { abort: true }]) {
    assert.equal((await crawlDomain(domain, transport([spec]).options)).success, false);
  }
});

test("redirects share the deadline and cannot switch protocol, credentials or network boundary", async () => {
  for (const location of ["http://other.vendor.io/agent.json", "https://user:secret@other.vendor.io/agent.json", "https://other.vendor.io:8443/agent.json", "https://127.0.0.1/agent.json"]) {
    const fixture = transport([{ status: 302, headers: { location } }]);
    assert.equal((await crawlDomain(domain, fixture.options)).success, false);
    assert.equal(fixture.calls.length, 1);
  }
  const fixture = transport([{ status: 302, headers: { location: "/manifest.json" } }, { stall: true }]);
  assert.equal((await crawlDomain(domain, { ...fixture.options, timeoutMs: 30 })).error, "timeout");
  const repeated = transport(Array.from({ length: 2 }, () => ({ status: 302, headers: { location: "/again.json" } })));
  assert.equal((await crawlDomain(domain, repeated.options)).error, "too_many_redirects");
  assert.equal(repeated.calls.length, 2);
});

test("socket lookup rejects mixed public/private DNS answers and binds public addresses", async () => {
  const blocked = transport([{}], ["8.8.8.8", "127.0.0.1"]);
  assert.equal((await crawlDomain(domain, blocked.options)).error, "blocked_address");
  assert.deepEqual(blocked.sockets, []);
  const allowed = transport([{}]);
  assert.equal((await crawlDomain(domain, allowed.options)).success, true);
  assert.deepEqual(allowed.sockets, ["8.8.8.8"]);
  for (const address of ["fec0::1", "64:ff9b:1::a9fe:a9fe"]) {
    const special = transport([{}], [address]);
    assert.equal((await crawlDomain(domain, special.options)).error, "blocked_address");
    assert.deepEqual(special.sockets, []);
  }
});

test("DNS failures and empty answers become bounded failures", async () => {
  const empty = transport([{}], []);
  assert.equal((await crawlDomain(domain, empty.options)).error, "blocked_address");
  const failed = transport([{}]);
  assert.equal((await crawlDomain(domain, { ...failed.options, lookup: async () => { throw new Error("DNS failed"); } })).error, "request_failed");
});

const v1 = JSON.stringify({ x402Version: 1, error: "payment required", accepts: [{ scheme: "exact", network: "base", payTo: "0x1" }] });
const v2Header = Buffer.from(JSON.stringify({ x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453" }] })).toString("base64");

test("an x402 challenge is a 402 naming a version and a payment option, in the body or the PAYMENT-REQUIRED header", () => {
  assert.equal(isX402Challenge({ success: true, status: 402, body: v1 }), true);
  assert.equal(isX402Challenge({ success: true, status: 402, body: "{}", paymentRequired: v2Header }), true);
  for (const body of ["<html>Payment required</html>", "", "{}", JSON.stringify({ x402Version: 1 }), JSON.stringify({ x402Version: 1, accepts: [] }),
    JSON.stringify({ x402Version: "1", accepts: [{}] }), JSON.stringify({ x402Version: 1, accepts: ["x"] }), JSON.stringify({ x402Version: 1, accepts: [{}] }), JSON.stringify({ x402Version: 1, accepts: [{ scheme: "exact" }] }), JSON.stringify({ code: "DEPLOYMENT_DISABLED" })]) {
    assert.equal(isX402Challenge({ success: true, status: 402, body }), false, body);
  }
  assert.equal(isX402Challenge({ success: true, status: 402, body: "", paymentRequired: "not base64 json" }), false);
  assert.equal(isX402Challenge({ success: true, status: 200, body: v1 }), false);
  assert.equal(isX402Challenge({ success: false, error: "HTTP 402" }), false);
});

test("x402 evidence: an x402 challenge at the root or on a listed resource of the same host", async () => {
  const atRoot = transport([{ status: 402, body: v1, headers: { "content-type": "text/plain" } }]);
  assert.deepEqual(await probeX402Discovery(domain, atRoot.options), { success: true });
  assert.deepEqual(atRoot.calls, [`https://${domain}/`]);
  const header = transport([{ status: 402, body: "", headers: { "payment-required": v2Header } }]);
  assert.deepEqual(await probeX402Discovery(domain, header.options), { success: true });

  const listed = JSON.stringify({ x402Version: 2, resources: [`https://other.io/paid`, `https://${domain}/.well-known/x`, `https://${domain}/api/a`, `https://${domain}/api/b`] });
  const resource = transport([{ status: 404 }, { body: listed }, { status: 400 }, { status: 402, body: v1 }]);
  assert.deepEqual(await probeX402Discovery(domain, resource.options), { success: true });
  assert.deepEqual(resource.calls.slice(2), [`https://${domain}/api/a`, `https://${domain}/api/b`]);

  // A POST-only resource is asked once more with an empty JSON body.
  const post = transport([{ status: 404 }, { body: listed }, { status: 405 }, { status: 402, body: "", headers: { "payment-required": v2Header } }]);
  assert.deepEqual(await probeX402Discovery(domain, post.options), { success: true });
  assert.deepEqual(post.methods, ["GET", "GET", "GET", "POST"]);
});

test("a route the submission names on this host is tried before the discovery document", async () => {
  const get = transport([{ status: 404 }, { status: 402, body: v1 }]);
  assert.deepEqual(await probeX402Discovery(domain, get.options, ["/audit"]), { success: true });
  assert.deepEqual(get.calls, [`https://${domain}/`, `https://${domain}/audit`]);

  const post = transport([{ status: 404 }, { status: 405 }, { status: 402, body: v1 }]);
  assert.deepEqual(await probeX402Discovery(domain, post.options, ["/verify"]), { success: true });
  assert.deepEqual(post.methods, ["GET", "GET", "POST"]);

  // A named route without a challenge proves nothing, and is not asked again when the document lists it too.
  const listed = JSON.stringify({ resources: [`https://${domain}/free`] });
  const free = transport([{ status: 404 }, { body: "{}" }, { body: listed }]);
  assert.deepEqual(await probeX402Discovery(domain, free.options, ["/free"]), { success: false, error: "no_x402_challenge", transient: false });
  assert.equal(free.calls.length, 3);
});

test("a discovery path that answers with the challenge itself is evidence; a bare 402 there is not", async () => {
  assert.deepEqual(await probeX402Discovery(domain, transport([{ status: 404 }, { status: 402, body: v1 }]).options), { success: true });
  assert.deepEqual(await probeX402Discovery(domain, transport([{ status: 404 }, { status: 402, body: "pay" }]).options), { success: false, error: "HTTP 402", transient: false });
});

test("named paths come from this host only, without surrounding prose", () => {
  const text = `Paid: https://${domain}/audit?x=1 - see [docs](https://${domain}/docs), \`https://${domain}/paid\`. Also https://other.io/x, https://${domain}/, https://${domain}/.well-known/x402 and https://${domain}/fourth`;
  assert.deepEqual(pathsOnHost(text, domain), ["/audit", "/docs", "/paid"]);
  assert.deepEqual(pathsOnHost(`https://${domain}.evil.io/a https://evil.io/https://${domain}/b http://${domain}/c`, domain), []);
  assert.deepEqual(pathsOnHost(`https://${domain}/${")".repeat(60_000)}a https://${domain}/ok`, domain), ["/ok"]);
});

test("x402 evidence is refused for bare 402s, documents alone, other hosts and blocked targets", async () => {
  // A host's own 402 page (a disabled deployment, a closed store) is not x402.
  const bare = transport([{ status: 402, body: JSON.stringify({ error: { code: "DEPLOYMENT_DISABLED" } }) }, { status: 404 }]);
  assert.equal((await probeX402Discovery(domain, bare.options)).success, false);
  // A static discovery document with no resource that answers with a challenge is not enough.
  assert.deepEqual(await probeX402Discovery(domain, transport([{ status: 404 }, { body: JSON.stringify({ x402Version: 2 }) }]).options), { success: false, error: "no_listed_resource" });
  const many = JSON.stringify({ resources: [`https://${domain}/a`, `https://${domain}/b`, `https://${domain}/c`, `https://${domain}/d`] });
  const noPaid = transport([{ status: 404 }, { body: many }, { status: 402, body: "<html>pay</html>" }, { status: 404 }, { status: 404 }]);
  assert.deepEqual(await probeX402Discovery(domain, noPaid.options), { success: false, error: "no_x402_challenge", transient: false });
  assert.equal(noPaid.calls.length, 5, "at most three listed resources are tried");
  const slow = transport([{ status: 404 }, { body: many }, { status: 503 }, { status: 404 }, { status: 404 }]);
  assert.deepEqual(await probeX402Discovery(domain, slow.options), { success: false, error: "no_x402_challenge", transient: true });
  assert.deepEqual(await probeX402Discovery(domain, transport([{ status: 404 }, { status: 404 }]).options), { success: false, error: "HTTP 404", transient: false });
  assert.deepEqual(await probeX402Discovery(domain, transport([{ status: 404 }, { status: 502 }]).options), { success: false, error: "HTTP 502", transient: true });
  // Evidence must come from the listed host: a redirect elsewhere does not count, www. aside.
  const away = transport([{ status: 302, headers: { location: "https://payments.other.io/" } }, { status: 404 }]);
  assert.equal((await probeX402Discovery(domain, away.options)).success, false);
  assert.deepEqual(away.calls, [`https://${domain}/`, `https://${domain}/.well-known/x402`]);
  const www = transport([{ status: 301, headers: { location: `https://www.${domain}/` } }, { status: 402, body: v1 }]);
  assert.deepEqual(await probeX402Discovery(domain, www.options), { success: true });
  assert.deepEqual(await probeX402Discovery(domain, transport([{}], ["10.0.0.1"]).options), { success: false, error: "blocked_address", transient: false });
  assert.deepEqual(await probeX402Discovery("localhost", transport([{}]).options), { success: false, error: "blocked", transient: false });

  const large = JSON.stringify({ pad: "x".repeat(200_000), resources: [`https://${domain}/a`] });
  assert.deepEqual(await probeX402Discovery(domain, transport([{ status: 404 }, { body: large }, { status: 402, body: v1 }]).options), { success: true });
  assert.deepEqual(await probeX402Discovery(domain, { ...transport([{ status: 404 }, { body: large }]).options, maxBytes: 100_000 }), { success: false, error: "too_large", transient: false });
});
