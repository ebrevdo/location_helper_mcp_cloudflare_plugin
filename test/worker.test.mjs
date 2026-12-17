import assert from "node:assert/strict";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const issuer = "https://location-test.cloudflareaccess.com";
const owner = "owner@example.test";
const audience = "location-test-audience";
const coordinates = { latitude: 40.7484, longitude: -73.9857 };
const searchQuery = "Empire State Building, New York";
const landmark = {
  name: "Empire State Building",
  category: "building",
  display_name: "350 Fifth Avenue, New York",
  address: { house_number: "350", road: "Fifth Avenue", city: "New York" },
};
const nominatimUrl = "https://test-nominatim.example.test";
const publicNominatimUrl = "https://nominatim.openstreetmap.org";
const bindingOverrides = {
  nominatim: {},
  "public-nominatim": {
    NOMINATIM_REVERSE_URL: publicNominatimUrl + "/reverse",
    PUBLIC_CACHE_POINTS: JSON.stringify([coordinates]),
  },
  unconfigured: { NOMINATIM_REVERSE_URL: "" },
  forward: {},
  "search-configured": { NOMINATIM_SEARCH_URL: nominatimUrl + "/geocoding/search" },
};

let worker;
let keyPair;
let token;
let upstreamLookups = 0;
let overrideResponse;
let lastSearchPath;

async function sign(email, options = {}) {
  return new SignJWT({ email })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(options.issuer ?? issuer)
    .setAudience(options.audience ?? audience)
    .setSubject("user-id")
    .setExpirationTime(options.expiry ?? "10m")
    .sign(keyPair.privateKey);
}

before(async () => {
  keyPair = await generateKeyPair("RS256");
  token = await sign(owner);
  const publicKey = { ...await exportJWK(keyPair.publicKey), kid: "test-key", alg: "RS256" };
  const common = {
    modules: true,
    scriptPath: path.resolve(".cloudflare/output/v1/workers/default/bundle/index.js"),
    compatibilityDate: "2026-12-16",
    outboundService: async request => {
      const url = new URL(request.url);
      if (url.href === issuer + "/cdn-cgi/access/certs") return Response.json({ keys: [publicKey] });
      if (url.origin !== nominatimUrl && url.origin !== publicNominatimUrl) {
        return new Response("Unexpected destination", { status: 500 });
      }

      upstreamLookups++;
      assert.equal(url.searchParams.get("format"), "jsonv2");
      assert.equal(request.headers.get("User-Agent"), "Location Helper/0.1");
      assert.equal(request.headers.get("Authorization"), null);
      if (url.pathname === "/search" || url.pathname === "/geocoding/search") {
        lastSearchPath = url.pathname;
        assert.equal(url.searchParams.get("limit"), "5");
        const query = url.searchParams.get("q");
        if (query === "Unmatched place") return Response.json([]);
        assert.equal(query, searchQuery);
        return Response.json([
          { ...landmark, lat: String(coordinates.latitude), lon: String(coordinates.longitude) },
          { display_name: "New York, United States", address: { city: "New York" }, lat: "40.7128", lon: "-74.0060" },
          { display_name: "Invalid result", lat: "", lon: "0" },
        ]);
      }
      assert.equal(url.pathname, "/reverse");
      assert.equal(url.searchParams.get("lat"), String(coordinates.latitude));
      assert.equal(url.searchParams.get("lon"), String(coordinates.longitude));
      return Response.json(overrideResponse ?? landmark);
    },
    bindings: {
      ACCESS_ISSUER: issuer,
      ACCESS_AUDIENCE: audience,
      ACCESS_OWNER_EMAIL: owner,
      NOMINATIM_REVERSE_URL: nominatimUrl + "/reverse",
      NOMINATIM_SEARCH_URL: "",
      PUBLIC_CACHE_POINTS: "[]",
    },
  };

  worker = new Miniflare(convertV4MiniflareOptions({
    workers: Object.entries(bindingOverrides).map(([name, overrides]) => ({
      ...common,
      name,
      bindings: { ...common.bindings, ...overrides },
    })),
  }));
  await worker.ready;
});

after(async () => worker?.dispose());

async function connect(testContext, name = "nominatim") {
  const client = new Client({ name: "location-helper-tests", version: "1.0.0" });
  const fetcher = await worker.getWorker(name);
  const transport = new StreamableHTTPClientTransport(new URL("https://worker.test/mcp"), {
    requestInit: { headers: { "Cf-Access-Jwt-Assertion": token } },
    fetch: async (url, init) => {
      const response = await fetcher.fetch(new Request(url, init));
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      return response;
    },
  });
  testContext.after(() => client.close());
  await client.connect(transport);
  return client;
}

test("rejects missing, forged, expired, wrong-issuer, wrong-audience and wrong-owner assertions", async () => {
  const fetcher = await worker.getWorker("nominatim");
  const assertions = [
    undefined,
    "not-a-jwt",
    await sign(owner, { expiry: "-1s" }),
    await sign(owner, { issuer: "https://another.cloudflareaccess.com" }),
    await sign(owner, { audience: "another-app" }),
    await sign("other@example.test"),
  ];
  for (const assertion of assertions) {
    const headers = assertion ? { "Cf-Access-Jwt-Assertion": assertion } : {};
    const response = await fetcher.fetch("https://worker.test/mcp", { method: "POST", headers });
    assert.equal(response.status, 403);
  }
  const response = await fetcher.fetch("https://worker.test/mcp", { headers: {
    "Cf-Access-Jwt-Assertion": token,
    Origin: "https://untrusted.example.test",
  } });
  assert.equal(response.status, 403);
  assert.equal(upstreamLookups, 0);
});

const callReverse = (client, point = coordinates) => client.callTool({ name: "reverse_geocode", arguments: point });
const callForward = (client, query) => client.callTool({ name: "forward_geocode", arguments: { query } });

test("lists the read-only tools and rejects invalid inputs before any upstream lookup", async t => {
  const client = await connect(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["forward_geocode", "reverse_geocode"]);
  assert.ok(tools.every(tool => tool.annotations.readOnlyHint));

  const invalidCoordinates = await callReverse(client, { ...coordinates, latitude: 91 });
  assert.equal(invalidCoordinates.isError, true);
  for (const query of ["  ", "x".repeat(257)]) {
    const invalidQuery = await callForward(client, query);
    assert.equal(invalidQuery.isError, true);
  }
  assert.equal(upstreamLookups, 0);
});

test("returns structured landmark data", async t => {
  const client = await connect(t);
  const lookupsBefore = upstreamLookups;
  const result = await callReverse(client);
  assert.ok(!result.isError, JSON.stringify(result));
  const address = result.structuredContent;
  assert.equal(address.fullAddress, "350 Fifth Avenue, New York");
  assert.equal(address.houseNumber, "350");
  assert.equal(address.landmark, "Empire State Building");
  assert.equal(address.postalCode, undefined);
  assert.equal(address.attribution[0].name, "© OpenStreetMap contributors");
  assert.match(address.mapUrl, /mlat=40\.7484&mlon=-73\.9857/);

  t.after(() => {
    overrideResponse = undefined;
  });
  overrideResponse = { display_name: "New York, United States", address: { city: "New York" } };
  const missingStreet = await callReverse(client);
  assert.equal(missingStreet.isError, true);
  assert.match(missingStreet.content[0].text, /No street address/);
  assert.equal(upstreamLookups, lookupsBefore + 2);
});

test("reports an unconfigured backend without sending a lookup", async t => {
  const client = await connect(t, "unconfigured");
  const lookupsBefore = upstreamLookups;
  const result = await callReverse(client);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Configure a Nominatim HTTPS reverse endpoint/);
  assert.equal(upstreamLookups, lookupsBefore);
});

test("returns ordered forward matches, including places with no street, and skips invalid coordinates", async t => {
  const client = await connect(t, "forward");
  const result = await callForward(client, `  ${searchQuery}  `);
  assert.ok(!result.isError, JSON.stringify(result));
  assert.equal(lastSearchPath, "/search");
  const { matches, attribution } = result.structuredContent;
  assert.equal(matches.length, 2);
  assert.equal(matches[0].landmark, "Empire State Building");
  assert.equal(matches[0].latitude, coordinates.latitude);
  assert.equal(matches[0].longitude, coordinates.longitude);
  assert.match(matches[0].mapUrl, /mlat=40\.7484&mlon=-73\.9857/);
  assert.equal(matches[1].city, "New York");
  assert.equal(matches[1].street, undefined);
  assert.equal(attribution[0].name, "© OpenStreetMap contributors");
});

test("uses the configured search endpoint and reports no matches", async t => {
  const client = await connect(t, "search-configured");
  const result = await callForward(client, "Unmatched place");
  assert.equal(lastSearchPath, "/geocoding/search");
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /No places matched/);
});

test("uses the public instance without credentials and reuses allowed cached points", async t => {
  const client = await connect(t, "public-nominatim");
  const lookupsBefore = upstreamLookups;
  const result = await callReverse(client);
  assert.ok(!result.isError, JSON.stringify(result));
  assert.equal(result.structuredContent.street, "Fifth Avenue");

  // The cache write runs in waitUntil and can finish after the response.
  await setTimeout(50);
  const cached = await callReverse(client);
  assert.equal(cached.structuredContent.street, "Fifth Avenue");
  assert.equal(upstreamLookups, lookupsBefore + 1);
});
