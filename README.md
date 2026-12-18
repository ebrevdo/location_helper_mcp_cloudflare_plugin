# Location Helper

Location Helper is a private, read-only MCP plugin for ChatGPT and Codex. It runs on Cloudflare Workers and uses Cloudflare Access for OAuth.

- `reverse_geocode(latitude, longitude)` looks up a nearby street address. The map link marks the input coordinates.
- `forward_geocode(query)` finds up to five matches for a place name or address. Each match includes coordinates, available address fields, and an OpenStreetMap link. [Nominatim Search API](https://nominatim.org/release-docs/latest/api/Search/)

Both tools return OpenStreetMap attribution. A nearby mapped address can differ from the location of the pin.

## Local development

Install `just` and use Node.js 24.22 or a newer 24.x release. From the repository root, install the locked dependencies and run the type checks and integration tests.

```sh
just install
just verify
```

| Command | What it does |
| --- | --- |
| `just` | Lists recipes. |
| `just dev` | Runs the Worker locally. |
| `just build` | Builds the Worker. |
| `just check` | Checks TypeScript. |
| `just test` | Builds the Worker and tests Access setup and the Worker with simulated Cloudflare and Nominatim responses. |

## Deploy to Cloudflare

1. In Cloudflare Zero Trust, create a self-hosted Access application for the exact `location-helper.<your-subdomain>.workers.dev` hostname. Add an Allow policy for your email address. You can use an email one-time PIN to sign in.
2. Enable Managed OAuth and dynamic client registration. Allow the redirect URI ChatGPT provides. It may be `https://chatgpt.com/connector_platform_oauth_redirect` or a URL under `https://chatgpt.com/connector/oauth/`. If you allow `https://chatgpt.com/connector/oauth/*` during setup, replace it with the exact callback afterward. [Cloudflare Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)
3. Copy `.env.example` to `.env` and set the values below.

| Setting | Value |
| --- | --- |
| `ACCESS_ISSUER` | Your Access team URL, such as `https://your-team.cloudflareaccess.com`. |
| `ACCESS_AUDIENCE` | The application's AUD tag from its Access settings. [Find the AUD tag](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/#get-your-aud-tag) |
| `ACCESS_OWNER_EMAIL` | The email address in the Allow policy. |
| `NOMINATIM_REVERSE_URL` | Your Nominatim HTTPS reverse endpoint. |
| `NOMINATIM_SEARCH_URL` | The HTTPS search endpoint. Leave it blank to derive `/search` from a reverse URL that ends in `/reverse`. |
| `PUBLIC_CACHE_POINTS` | Optional JSON array of exact coordinates for public landmarks. These reverse lookups are eligible for five-minute caching. The default is `[]`. |
| `LOCATION_HELPER_MCP_URL` | The deployed HTTPS endpoint ending in `/mcp`, used by `just setup-access` and `just setup-chatgpt`. |

The Worker sends lookup inputs and its User-Agent to Nominatim. To switch providers, update the Nominatim URLs in `.env` and run `just deploy` again.

Sign in to the Cloudflare account that owns the Access application, then deploy. `just deploy` runs `just verify` before publishing the Worker.

```sh
just cf-login
just deploy
```

## Connect ChatGPT

Run `just setup-chatgpt` to verify OAuth discovery, configure Cloudflare Access sessions, and print the settings to enter in ChatGPT. Your Cloudflare login needs permission to read and update the Access application.

```sh
just setup-chatgpt
```

Setup matches the application's AUD tag and requires the MCP hostname to be its only destination. It sets the [application session](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/#application-session-duration) to 30 days and the [Managed OAuth grant](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/#managed-oauth-settings) to about 100 years (876,600 hours). Cloudflare rejects `forever` for this grant. Setup keeps the existing access token lifetime or uses 15 minutes by default.

The grant lets the client renew access tokens without prompting you to sign in. Cloudflare checks the Access policy on each renewal. A stolen refresh token could also retain access for a long time. If you connected before changing the grant, you may need to sign in once more.

Run `just setup-access` to apply and verify the same durations without deploying or connecting ChatGPT. Both recipes skip the update when the settings already match. To check discovery without changing Cloudflare, pass an explicit URL to `just setup-chatgpt`, for example `just setup-chatgpt https://location-helper.your-subdomain.workers.dev/mcp`.

1. Open **Plugins → + → Add custom MCP server** in your personal ChatGPT account. [ChatGPT Plugins](https://chatgpt.com/plugins)
2. Enter **Location Helper** as the name and describe it as a read-only address and coordinate lookup. Under **Connection**, enter the HTTPS `/mcp` URL printed by `just setup-chatgpt`. Choose **OAuth with dynamic client registration**. [OpenAI custom MCP setup](https://developers.openai.com/plugins/deploy/connect-chatgpt)
3. Create the plugin, install it from **Personal plugins**, and sign in to Cloudflare Access with the email in the Allow policy.
4. In a new Work chat, select `@Location Helper` and ask for the nearest street address to `40.7484, -73.9857` or the coordinates of Brandenburg Gate, Berlin.

After deploying changes to tool definitions, open **Location Helper** in ChatGPT Plugins, select **Refresh**, and start a new chat. [OpenAI refresh guide](https://developers.openai.com/plugins/deploy/connect-chatgpt#refresh-metadata)

If Location Helper is installed in Codex, run `just test-codex` to check a live reverse lookup for the Empire State Building.
