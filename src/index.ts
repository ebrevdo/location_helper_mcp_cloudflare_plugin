import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import {
  addressSchema,
  coordinatesSchema,
  forwardGeocode,
  GeocodingError,
  isPublicNominatim,
  nominatimEndpoint,
  nominatimSearchEndpoint,
  reverseGeocode,
  searchQuerySchema,
  searchResultSchema,
} from "./geocoder.ts";
import type { Address, Coordinates } from "./geocoder.ts";
import type { LookupRateLimiter } from "./rate-limiter.ts";
export { LookupRateLimiter } from "./rate-limiter.ts";

interface Env {
  ACCESS_ISSUER: string;
  ACCESS_AUDIENCE: string;
  ACCESS_OWNER_EMAIL: string;
  NOMINATIM_REVERSE_URL: string;
  NOMINATIM_SEARCH_URL?: string;
  PUBLIC_CACHE_POINTS: string;
  LOOKUP_RATE_LIMITER: DurableObjectNamespace<LookupRateLimiter>;
}

async function isOwner(request: Request, env: Env): Promise<boolean> {
  const assertion = request.headers.get("Cf-Access-Jwt-Assertion");
  const issuer = env.ACCESS_ISSUER;
  if (!assertion || !env.ACCESS_AUDIENCE || !env.ACCESS_OWNER_EMAIL ||
      !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer)) {
    return false;
  }

  try {
    const jwks = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer), { timeoutDuration: 3000 });
    const { payload } = await jwtVerify(assertion, jwks, {
      algorithms: ["RS256"],
      issuer,
      audience: env.ACCESS_AUDIENCE,
      requiredClaims: ["exp", "sub", "email"],
    });
    return typeof payload.email === "string" && payload.email.toLowerCase() === env.ACCESS_OWNER_EMAIL.toLowerCase();
  } catch {
    return false;
  }
}

const publicPointsSchema = z.array(coordinatesSchema).max(50);

async function publicCacheKey(
  requestUrl: string,
  env: Env,
  endpoint: URL,
  coordinates: Coordinates,
): Promise<Request | undefined> {
  let points: Coordinates[];
  try {
    points = publicPointsSchema.parse(JSON.parse(env.PUBLIC_CACHE_POINTS));
  } catch {
    return undefined;
  }
  if (!points.some(point => point.latitude === coordinates.latitude && point.longitude === coordinates.longitude)) {
    return undefined;
  }

  const fingerprint = JSON.stringify(["nominatim", endpoint.href, coordinates]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(fingerprint));
  const key = new URL("/__public_lookup/v1/" + new Uint8Array(digest).toHex(), requestUrl);
  return new Request(key);
}

// async function takeLookup(env: Env, endpoint: URL): Promise<void> {
//   const retryAfter = await env.LOOKUP_RATE_LIMITER.getByName("global").take(isPublicNominatim(endpoint));
//   if (retryAfter > 0) {
//     throw new GeocodingError(`The lookup limit was reached. Try again in ${retryAfter} ${retryAfter === 1 ? "second" : "seconds"}.`);
//   }
// }

async function reverseLookup(requestUrl: string, env: Env, ctx: ExecutionContext, coordinates: Coordinates): Promise<Address> {
  const endpoint = nominatimEndpoint(env.NOMINATIM_REVERSE_URL);
  const cacheKey = await publicCacheKey(requestUrl, env, endpoint, coordinates);
  if (cacheKey) {
    const saved = await caches.default.match(cacheKey).catch(() => undefined);
    const result = addressSchema.safeParse(saved && await saved.json().catch(() => undefined));
    if (result.success) return result.data;
  }

  // await takeLookup(env, endpoint);
  const address = await reverseGeocode(endpoint, coordinates);
  if (cacheKey) {
    const entry = Response.json(address, { headers: { "Cache-Control": "public, max-age=300" } });
    ctx.waitUntil(caches.default.put(cacheKey, entry).catch(() => {}));
  }
  return address;
}

async function toolResult(lookup: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
  try {
    const result = await lookup();
    return { structuredContent: result, content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) {
    const message = error instanceof GeocodingError ? error.message : "The address lookup could not be completed.";
    return { isError: true, content: [{ type: "text", text: message }] };
  }
}

function createServer(requestUrl: string, env: Env, ctx: ExecutionContext): McpServer {
  const server = new McpServer({ name: "Location Helper", version: "0.1.0" });
  const endpoint = URL.parse(env.NOMINATIM_REVERSE_URL);
  const searchEndpoint = URL.parse(env.NOMINATIM_SEARCH_URL || env.NOMINATIM_REVERSE_URL);
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  server.registerTool("reverse_geocode", {
    title: "Reverse geocode",
    description: "Find a nearby street address for provided coordinates. The mapped address may differ from the location provided. Include the returned attribution when displaying results.",
    inputSchema: coordinatesSchema,
    outputSchema: addressSchema,
    annotations,
  }, coordinates => toolResult(() => reverseLookup(requestUrl, env, ctx, coordinates)));

  server.registerTool("forward_geocode", {
    title: "Forward geocode",
    description: "Find coordinates for the provided place name or address. Returns up to five matches in the provider's order.",
    inputSchema: searchQuerySchema,
    outputSchema: searchResultSchema,
    annotations,
  }, ({ query }) => toolResult(async () => {
    const endpoint = nominatimSearchEndpoint(env.NOMINATIM_SEARCH_URL, env.NOMINATIM_REVERSE_URL);
    // await takeLookup(env, endpoint);
    return forwardGeocode(endpoint, query);
  }));
  return server;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });

    const responseHeaders = { "Cache-Control": "no-store" };
    const origin = request.headers.get("Origin");
    if ((origin && origin !== url.origin && origin !== "https://chatgpt.com") || !await isOwner(request, env)) {
      return new Response("Forbidden", { status: 403, headers: responseHeaders });
    }
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405, headers: { ...responseHeaders, Allow: "POST" } });
    }

    const server = createServer(request.url, env, ctx);
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    try {
      const response = await transport.handleRequest(request);
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "no-store");
      return new Response(response.body, { status: response.status, headers });
    } finally {
      await server.close();
    }
  },
} satisfies ExportedHandler<Env>;
