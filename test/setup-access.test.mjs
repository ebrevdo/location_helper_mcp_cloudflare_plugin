import assert from "node:assert/strict";
import { test } from "node:test";
import { setupAccess } from "../scripts/setup-access.mjs";

const host = "location-helper.example.test";
const env = { ACCESS_AUDIENCE: "app-aud", LOCATION_HELPER_MCP_URL: `https://${host}/mcp` };
const app = {
  id: "app-id",
  aud: env.ACCESS_AUDIENCE,
  type: "self_hosted",
  destinations: [{ type: "public", uri: host }],
  policies: [{ id: "owner", decision: "allow", precedence: 1 }],
  session_duration: "24h",
  oauth_configuration: {
    enabled: true,
    dynamic_client_registration: { enabled: true, allowed_uris: ["https://example.test/callback"] },
  },
};

test("setup preserves the full application, checks the saved durations and skips repeat writes", () => {
  let saved = app;
  const calls = [];
  function cf(action, ...args) {
    calls.push(action);
    if (action === "list") {
      assert.deepEqual(args, ["--aud", app.aud]);
      return [{ id: app.id, aud: app.aud }];
    }
    if (action === "get") {
      assert.deepEqual(args, [app.id]);
      return structuredClone(saved);
    }
    assert.equal(action, "update");
    assert.deepEqual(args.slice(0, 2), [app.id, "--body"]);
    saved = JSON.parse(args[2]);
  }

  setupAccess(env, cf);
  assert.deepEqual(saved, {
    ...app,
    session_duration: "720h",
    oauth_configuration: {
      ...app.oauth_configuration,
      grant: { session_duration: "876600h", access_token_lifetime: "15m" },
    },
  });
  setupAccess(env, cf);
  assert.deepEqual(calls, ["list", "get", "update", "get", "list", "get"]);
});

test("setup preserves a shorter access token lifetime and detects an ignored update", () => {
  const grant = { session_duration: "43848h", access_token_lifetime: "5m" };
  const existing = { ...app, oauth_configuration: { ...app.oauth_configuration, grant } };
  assert.throws(() => setupAccess(env, (action, id, flag, body) => {
    if (action === "list") return [existing];
    if (action === "get") return existing;
    assert.deepEqual(JSON.parse(body).oauth_configuration.grant, {
      access_token_lifetime: "5m", session_duration: "876600h",
    });
  }), /did not save/);
});

test("setup refuses missing configuration, ambiguous matches and unrelated applications before writing", () => {
  assert.throws(() => setupAccess({}, assert.fail), /ACCESS_AUDIENCE/);
  assert.throws(() => setupAccess({ ...env, LOCATION_HELPER_MCP_URL: `http://${host}/mcp` }, assert.fail), /HTTPS/);
  for (const matches of [[], [app, app], [{ ...app, aud: "wrong" }]]) {
    assert.throws(() => setupAccess(env, () => matches), /exactly one/);
  }
  const other = { type: "public", uri: "other.example.test" };
  for (const overrides of [
    { aud: "wrong" }, { type: "saas" }, { destinations: [other] },
    { destinations: [...app.destinations, other] }, { oauth_configuration: { enabled: false } },
    { oauth_configuration: { enabled: true } },
  ]) {
    assert.throws(() => setupAccess(env, action => {
      if (action === "list") return [app];
      assert.equal(action, "get");
      return { ...app, ...overrides };
    }), /dedicated|Enable Managed OAuth/);
  }
});
