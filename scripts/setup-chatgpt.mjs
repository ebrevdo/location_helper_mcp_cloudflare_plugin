import { setupAccess } from "./setup-access.mjs";

const pluginsUrl = "https://chatgpt.com/plugins";
const timeoutMs = 10_000;

function parseHttpsUrl(value, label) {
  const url = URL.parse(value ?? "");
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error(`${label} must be an HTTPS URL.`);
  }
  return url;
}

function request(url, init = {}) {
  return fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
}

async function getMetadata(url) {
  const response = await request(url, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`OAuth metadata at ${url} returned HTTP ${response.status}.`);
  return response.json();
}

async function verifyConnection(endpoint) {
  const response = await request(endpoint, {
    method: "POST",
    headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "location-helper-setup", version: "1.0.0" },
      },
    }),
  });
  const challenge = response.headers.get("WWW-Authenticate");
  await response.body?.cancel();
  const metadataUrl = challenge?.match(/\bresource_metadata="([^"]+)"/i)?.[1];
  if (response.status !== 401 || !/^Bearer\s/i.test(challenge ?? "") || !metadataUrl) {
    throw new Error(`Expected an OAuth 401 challenge at ${endpoint}. Received HTTP ${response.status}.`);
  }

  const resourceUrl = parseHttpsUrl(metadataUrl, "Protected resource metadata URL");
  if (resourceUrl.origin !== endpoint.origin) {
    throw new Error("The protected resource metadata should be hosted on the Worker's origin.");
  }
  const resourceMetadata = await getMetadata(resourceUrl);
  if (resourceMetadata.resource !== endpoint.href) {
    throw new Error("The OAuth resource does not match the MCP endpoint.");
  }
  const issuer = parseHttpsUrl(resourceMetadata.authorization_servers?.[0], "OAuth issuer");
  const configuredIssuer = process.env.ACCESS_ISSUER;
  if (configuredIssuer && issuer.href !== parseHttpsUrl(configuredIssuer, "ACCESS_ISSUER").href) {
    throw new Error("The live OAuth issuer does not match ACCESS_ISSUER.");
  }

  const issuerPath = issuer.pathname === "/" ? "" : issuer.pathname;
  const metadata = await getMetadata(new URL(`/.well-known/oauth-authorization-server${issuerPath}`, issuer));
  if (parseHttpsUrl(metadata.issuer, "Authorization server metadata issuer").href !== issuer.href) {
    throw new Error("The authorization server metadata identifies a different issuer.");
  }
  if (!metadata.code_challenge_methods_supported?.includes("S256")) {
    throw new Error("ChatGPT requires OAuth PKCE with S256.");
  }
  parseHttpsUrl(metadata.authorization_endpoint, "Authorization endpoint");
  parseHttpsUrl(metadata.token_endpoint, "Token endpoint");
  parseHttpsUrl(metadata.registration_endpoint, "Dynamic client registration endpoint");
}

const [input, ...extra] = process.argv.slice(2);
const usage = `Usage: npm run setup:chatgpt [-- https://your-worker.workers.dev/mcp]
With no URL, configure Cloudflare Access sessions after discovery. An explicit URL checks discovery only.`;
if (input === "--help") {
  console.log(usage);
} else {
  try {
    const value = input ?? process.env.LOCATION_HELPER_MCP_URL;
    if (!value || extra.length > 0) throw new Error(usage);
    const endpoint = parseHttpsUrl(value, "MCP endpoint");
    await verifyConnection(endpoint);
    console.log(input ? "Discovery only. Cloudflare Access settings are unchanged." : setupAccess());

    console.log(`Verified OAuth discovery. The server advertises PKCE S256 and dynamic client registration.

Open ${pluginsUrl} in your personal ChatGPT account.
Choose + → Add custom MCP server.
  Name              Location Helper
  Server URL        ${endpoint.href}
  Authentication    OAuth with dynamic client registration
Review the notice, choose Create as a plugin, install it under Personal plugins, and complete Cloudflare Access sign-in.
Test in a new Work chat with @Location Helper and coordinates 40.7484, -73.9857.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
