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
      if (overrideResponse) return Response.json(overrideResponse);
      return Response.json(landmark);
    },
    bindings: {
      ACCESS_ISSUER: issuer,
      ACCESS_AUDIENCE: audience,
      ACCESS_OWNER_EMAIL: owner,
      NOMINATIM_REVERSE_URL: nominatimUrl + "/reverse",
      PUBLIC_CACHE_POINTS: "[]",
    },
  };

  worker = new Miniflare(convertV4MiniflareOptions({
    workers: ["nominatim", "public-nominatim", "unconfigured", "forward", "search-configured"].map(name => ({
      ...common,
      name,
      bindings: {
        ...common.bindings,
        NOMINATIM_REVERSE_URL: name === "public-nominatim" ? publicNominatimUrl + "/reverse"
          : name === "unconfigured" ? "" : common.bindings.NOMINATIM_REVERSE_URL,
        NOMINATIM_SEARCH_URL: name === "search-configured" ? nominatimUrl + "/geocoding/search" : "",
        PUBLIC_CACHE_POINTS: name === "public-nominatim" ? JSON.stringify([coordinates]) : "[]",
      },
    })),
  }));
  await worker.ready;
});

after(async () => worker?.dispose());

async function connect(name = "nominatim") {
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
  await client.connect(transport);
  return client;
}

test("rejects missing, forged, expired, wrong-issuer, wrong-audience and wrong-owner assertions", async () => {
  const request = await worker.getWorker("nominatim");
  for (const assertion of [undefined, "not-a-jwt", await sign(owner, { expiry: "-1s" }),
    await sign(owner, { issuer: "https://another.cloudflareaccess.com" }),
    await sign(owner, { audience: "another-app" }), await sign("other@example.test")]) {
    const headers = assertion ? { "Cf-Access-Jwt-Assertion": assertion } : {};
    const response = await request.fetch("https://worker.test/mcp", { method: "POST", headers });
    assert.equal(response.status, 403);
  }
  const response = await request.fetch("https://worker.test/mcp", { headers: {
    "Cf-Access-Jwt-Assertion": token,
    Origin: "https://untrusted.example.test",
  } });
  assert.equal(response.status, 403);
  assert.equal(upstreamLookups, 0);
});

test("lists the read-only tools and rejects invalid inputs before any upstream lookup", async () => {
  const client = await connect();
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), ["forward_geocode", "reverse_geocode"]);
    assert.ok(tools.every(tool => tool.annotations.readOnlyHint));
    const invalid = await client.callTool({
      name: "reverse_geocode", arguments: { ...coordinates, latitude: 91 },
    });
    assert.equal(invalid.isError, true);
    for (const query of ["  ", "x".repeat(257)]) {
      const invalidQuery = await client.callTool({ name: "forward_geocode", arguments: { query } });
      assert.equal(invalidQuery.isError, true);
    }
    assert.equal(upstreamLookups, 0);
  } finally {
    await client.close();
  }
});

const callTool = client => client.callTool({ name: "reverse_geocode", arguments: coordinates });
const callForward = (client, query = searchQuery) => client.callTool({ name: "forward_geocode", arguments: { query } });

test("returns structured landmark data", async () => {
  const client = await connect();
  const count = upstreamLookups;
  try {
    const success = await callTool(client);
    assert.ok(!success.isError, JSON.stringify(success));
    assert.equal(success.structuredContent.fullAddress, "350 Fifth Avenue, New York");
    assert.equal(success.structuredContent.houseNumber, "350");
    assert.equal(success.structuredContent.landmark, "Empire State Building");
    assert.equal(success.structuredContent.postalCode, undefined);
    assert.equal(success.structuredContent.attribution[0].name, "© OpenStreetMap contributors");
    assert.match(success.structuredContent.mapUrl, /mlat=40\.7484&mlon=-73\.9857/);

    overrideResponse = { display_name: "New York, United States", address: { city: "New York" } };
    const missingStreet = await callTool(client);
    assert.equal(missingStreet.isError, true);
    assert.match(missingStreet.content[0].text, /No street address/);
    assert.equal(upstreamLookups, count + 2);
  } finally {
    overrideResponse = undefined;
    await client.close();
  }
});

test("reports an unconfigured backend without sending a lookup", async () => {
  const client = await connect("unconfigured");
  const count = upstreamLookups;
  try {
    const result = await callTool(client);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Configure a Nominatim HTTPS reverse endpoint/);
    assert.equal(upstreamLookups, count);
  } finally {
    await client.close();
  }
});

test("returns ordered forward matches, including places with no street, and skips invalid coordinates", async () => {
  const client = await connect("forward");
  try {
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
  } finally {
    await client.close();
  }
});

test("uses the configured search endpoint and reports no matches", async () => {
  const client = await connect("search-configured");
  try {
    const result = await callForward(client, "Unmatched place");
    assert.equal(lastSearchPath, "/geocoding/search");
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /No places matched/);
  } finally {
    await client.close();
  }
});

test("uses the public instance without credentials, reuses allowed cached points", async () => {
  const client = await connect("public-nominatim");
  const count = upstreamLookups;
  try {
    const { tools } = await client.listTools();
    const reverse = tools.find(tool => tool.name === "reverse_geocode");
    const forward = tools.find(tool => tool.name === "forward_geocode");
    const result = await callTool(client);
    assert.ok(!result.isError, JSON.stringify(result));
    assert.equal(result.structuredContent.street, "Fifth Avenue");
    await setTimeout(50);
    assert.equal((await callTool(client)).structuredContent.street, "Fifth Avenue");
  } finally {
    await client.close();
  }
});
