import { spawnSync } from "node:child_process";

const applicationDuration = "720h"; // Cloudflare's one-month application session.
const grantDuration = "876600h"; // About 100 years. Managed OAuth rejects "forever".

function applications(action, ...args) {
  const result = spawnSync(process.execPath, ["scripts/access-cli.mjs"], {
    input: JSON.stringify([action, ...args]), encoding: "utf8", stdio: ["pipe", "pipe", "inherit"],
  });
  if (result.status !== 0) {
    throw new Error(`Cloudflare Access ${action} failed. Check your cf login and Access application permissions.`);
  }
  if (action !== "update") return JSON.parse(result.stdout);
}

export function setupAccess(env = process.env, cf = applications) {
  const audience = env.ACCESS_AUDIENCE;
  const endpoint = URL.parse(env.LOCATION_HELPER_MCP_URL ?? "");
  if (!audience || endpoint?.protocol !== "https:" || endpoint.href !== `${endpoint.origin}/mcp`) {
    throw new Error("Set ACCESS_AUDIENCE and LOCATION_HELPER_MCP_URL to the Access AUD tag and HTTPS /mcp URL.");
  }

  const matches = cf("list", "--aud", audience);
  if (matches.length !== 1 || matches[0].aud !== audience || !matches[0].id) {
    throw new Error("Expected exactly one Cloudflare Access application matching ACCESS_AUDIENCE.");
  }
  const { id } = matches[0];
  const read = () => {
    const app = cf("get", id);
    const [destination, ...others] = app.destinations ?? [];
    if (app.id !== id || app.aud !== audience || app.type !== "self_hosted" ||
        destination?.type !== "public" || destination.uri !== endpoint.host || others.length) {
      throw new Error("Expected a self-hosted Access application dedicated to the configured MCP hostname.");
    }
    if (!app.oauth_configuration?.enabled || !app.oauth_configuration.dynamic_client_registration?.enabled) {
      throw new Error("Enable Managed OAuth and dynamic client registration on the Access application first.");
    }
    return app;
  };

  const app = read();
  const oauth = app.oauth_configuration;
  const grant = { access_token_lifetime: "15m", ...oauth.grant, session_duration: grantDuration };
  const matchesDurations = current => current.session_duration === applicationDuration &&
    current.oauth_configuration.grant?.session_duration === grantDuration &&
    current.oauth_configuration.grant.access_token_lifetime === grant.access_token_lifetime;

  if (!matchesDurations(app)) {
    // Cloudflare replaces the entire application on PUT. Keep the policies and redirect URIs.
    cf("update", id, "--body", JSON.stringify({
      ...app,
      session_duration: applicationDuration,
      oauth_configuration: { ...oauth, grant },
    }));
    if (!matchesDurations(read())) throw new Error("Cloudflare did not save the requested session durations.");
  }
  return `Verified Access application session ${applicationDuration}, OAuth grant ${grantDuration}, access token ${grant.access_token_lifetime}.`;
}

if (import.meta.main) {
  try {
    console.log(setupAccess());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
