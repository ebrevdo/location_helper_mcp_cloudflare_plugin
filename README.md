# Location Helper

Location Helper is a private, read-only MCP plugin for ChatGPT and Codex. Cloudflare hosts the Worker and handles OAuth through Cloudflare Access. ChatGPT keeps the plugin in your personal Plugins directory.

- `reverse_geocode(latitude, longitude)` looks up a nearby street address. The map link marks the input coordinates.
- `forward_geocode(query)` finds up to five matches for a place name or address. Each match includes coordinates, available address fields, and an OpenStreetMap link. [Nominatim Search API](https://nominatim.org/release-docs/latest/api/Search/)

Both tools return OpenStreetMap attribution. A nearby mapped address can differ from the location of the pin.

## Build and test

Use Node.js 24.22 or a newer 24.x release.

```sh
npm ci
npm run check
npm test
```

The tests run the packaged Worker in Miniflare. They check tool discovery, signed Access assertions, input validation, address lookup, place search, the shared rate limit, and opt-in caching. They use a public landmark fixture and simulated responses.

## Cloudflare setup

1. In Zero Trust, create a self-hosted Access application for the specific `location-helper.<account>.workers.dev` hostname. Add an Allow policy for your exact email address. Cloudflare Access email one-time PIN works as the identity provider.
2. Enable Managed OAuth and dynamic client registration. Allow the redirect URI shown by ChatGPT. The stable URI is `https://chatgpt.com/connector_platform_oauth_redirect`. ChatGPT may instead assign a URI under `https://chatgpt.com/connector/oauth/`. The application can allow the `https://chatgpt.com/connector/oauth/*` path during setup and restrict it to the exact callback afterwards. [Cloudflare Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)
3. Copy `.env.example` to `.env` and set the Access team issuer URL, application AUD tag, and owner email. You can find the AUD tag in the application's settings. [Cloudflare Access JWT verification](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
4. Sign in with `npm exec cf -- auth login` and run `npm run deploy`. Use the Cloudflare account that owns the Access app. The deployment creates one SQLite Durable Object and disables preview URLs.

## Nominatim

Set `NOMINATIM_REVERSE_URL` to the HTTPS reverse endpoint. Place search uses the sibling `/search` endpoint when the reverse URL ends in `/reverse`. Set `NOMINATIM_SEARCH_URL` if your provider uses a different search path. To switch providers, edit the Worker variables in Cloudflare under **Workers & Pages → location-helper → Settings → Variables and Secrets** and update your local `.env` for future deployments.

On OpenStreetMap, **Show My Location** uses browser geolocation to center the map. To look up an address, right-click a point and choose **Show Address**, or enter its latitude and longitude in the search box. OpenStreetMap uses Nominatim for that address lookup. [Location control](https://github.com/openstreetmap/openstreetmap-website/blob/master/app/assets/javascripts/leaflet.locate.js) · [Show Address](https://github.com/openstreetmap/openstreetmap-website/blob/master/app/assets/javascripts/index/contextmenu.js#L67-L72) · [Coordinate search](https://github.com/openstreetmap/openstreetmap-website/blob/master/app/controllers/searches_controller.rb#L13-L23)

The Worker sends the lookup input and its User-Agent.

Caching defaults to off. To cache specific public landmarks for five minutes, set `PUBLIC_CACHE_POINTS` to a JSON array of exact coordinate objects.

## Private ChatGPT installation

Run `npm run setup:chatgpt` to verify the deployed endpoint and print the ChatGPT connection settings. Set `LOCATION_HELPER_MCP_URL` in `.env` or pass the endpoint as an argument after `--`. Open ChatGPT to create the plugin and complete OAuth sign-in.

From ChatGPT on the web, go to **Plugins → + → Add custom MCP server**. Name it **Location Helper**, enter `https://location-helper.<account>.workers.dev/mcp`, choose OAuth with dynamic client registration, and create it in your personal plugins. Install it from your personal Plugins directory. Sign in to Cloudflare Access using the allowlisted email when prompted. [OpenAI custom MCP setup](https://developers.openai.com/plugins/deploy/connect-chatgpt)

In a new Work conversation, select `@Location Helper` and ask for the nearest street address to `40.7484, -73.9857` or the coordinates of Brandenburg Gate, Berlin. After deploying changes to tool definitions, select **Refresh tools** in the plugin's settings and start a new conversation. [OpenAI refresh guide](https://developers.openai.com/plugins/deploy/connect-chatgpt#refresh-metadata)
