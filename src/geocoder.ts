import { z } from "zod";

export const coordinatesSchema = z.strictObject({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});
export type Coordinates = z.infer<typeof coordinatesSchema>;

const attributionSchema = z.object({ name: z.string(), url: z.url().optional() });
const mappedAddressSchema = z.object({
  fullAddress: z.string(),
  houseNumber: z.string().optional(),
  street: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  postalCode: z.string().optional(),
  country: z.string().optional(),
  landmark: z.string().optional(),
  mapUrl: z.url(),
});
export const addressSchema = mappedAddressSchema.extend({
  street: z.string(),
  attribution: z.array(attributionSchema),
  matchNote: z.string(),
});
export type Address = z.infer<typeof addressSchema>;

const searchLimit = 5;
export const searchQuerySchema = z.strictObject({
  query: z.string().trim().min(1).max(256).describe("A complete place name or address to look up."),
});
export const searchResultSchema = z.object({
  matches: z.array(mappedAddressSchema.extend(coordinatesSchema.shape)).min(1).max(searchLimit),
  attribution: z.array(attributionSchema),
});

export class GeocodingError extends Error {}

const attribution = [{ name: "© OpenStreetMap contributors", url: "https://www.openstreetmap.org/copyright" }];
const text = z.string().trim().min(1).nullish().catch(undefined);
const nominatimResponse = z.object({
  error: text,
  display_name: text,
  category: text,
  class: text,
  name: text,
  namedetails: z.object({ name: text }).nullish().catch(undefined),
  address: z.object({
    house_number: text,
    road: text,
    pedestrian: text,
    footway: text,
    residential: text,
    living_street: text,
    city: text,
    town: text,
    village: text,
    municipality: text,
    state: text,
    postcode: text,
    country: text,
  }).optional(),
});
const nominatimCoordinate = z.string().trim().min(1).transform(Number);
const nominatimSearchPlace = nominatimResponse.extend({
  display_name: z.string().trim().min(1),
  lat: nominatimCoordinate.pipe(coordinatesSchema.shape.latitude),
  lon: nominatimCoordinate.pipe(coordinatesSchema.shape.longitude),
});

const noAddress = "No street address was found for those coordinates.";
const noMatches = "No places matched that name or address.";

export function nominatimEndpoint(value: string, operation: "reverse" | "search" = "reverse"): URL {
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password) {
    throw new GeocodingError(`Configure a Nominatim HTTPS ${operation} endpoint.`);
  }
  return url;
}

export function nominatimSearchEndpoint(searchUrl: string | undefined, reverseUrl: string): URL {
  if (searchUrl) return nominatimEndpoint(searchUrl, "search");
  const endpoint = nominatimEndpoint(reverseUrl);
  if (!/\/reverse\/?$/.test(endpoint.pathname)) {
    throw new GeocodingError("Configure a Nominatim HTTPS search endpoint.");
  }
  endpoint.pathname = endpoint.pathname.replace(/\/reverse\/?$/, "/search");
  return endpoint;
}

export function isPublicNominatim(url: URL): boolean {
  return url.hostname.replace(/\.$/, "") === "nominatim.openstreetmap.org";
}

async function fetchNominatim(url: URL, noResult: string): Promise<unknown> {
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("addressdetails", "1");
  url.searchParams.set("namedetails", "1");
  const headers = new Headers({ Accept: "application/json", "User-Agent": "Location Helper/0.1" });

  try {
    const response = await fetch(url, {
      headers,
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    if (response.status === 404) throw new GeocodingError(noResult);
    if (response.status === 429) throw new GeocodingError("The geocoding provider is rate limiting requests.");
    if (!response.ok) throw new GeocodingError("The geocoding provider returned an error.");
    return await response.json();
  } catch (error) {
    if (error instanceof GeocodingError) throw error;
    throw new GeocodingError("The geocoding provider did not return a usable response.");
  }
}

function mappedAddress(
  fullAddress: string,
  result: z.infer<typeof nominatimResponse>,
  { latitude, longitude }: Coordinates,
): z.infer<typeof mappedAddressSchema> {
  const { address } = result;
  const category = result.category ?? result.class;
  const namedPlace = category && ["amenity", "building", "historic", "leisure", "office", "shop", "tourism"].includes(category);
  return {
    fullAddress,
    houseNumber: address?.house_number ?? undefined,
    street: address?.road ?? address?.pedestrian ?? address?.living_street ?? address?.residential ?? address?.footway ?? undefined,
    city: address?.city ?? address?.town ?? address?.village ?? address?.municipality ?? undefined,
    state: address?.state ?? undefined,
    postalCode: address?.postcode ?? undefined,
    country: address?.country ?? undefined,
    landmark: namedPlace ? result.name ?? result.namedetails?.name ?? undefined : undefined,
    mapUrl: `https://www.openstreetmap.org/?mlat=${latitude}&mlon=${longitude}#map=18/${latitude}/${longitude}`,
  };
}

export async function reverseGeocode(url: URL, coordinates: Coordinates): Promise<Address> {
  url.searchParams.set("lat", String(coordinates.latitude));
  url.searchParams.set("lon", String(coordinates.longitude));
  url.searchParams.set("zoom", "18");
  const parsed = nominatimResponse.safeParse(await fetchNominatim(url, noAddress));
  if (!parsed.success) throw new GeocodingError("The geocoding provider returned an unexpected response.");
  const result = parsed.data;
  if (result.error || !result.display_name) throw new GeocodingError(noAddress);
  const address = mappedAddress(result.display_name, result, coordinates);
  if (!address.street) throw new GeocodingError(noAddress);
  return {
    ...address,
    street: address.street,
    attribution,
    matchNote: "This is a nearby mapped address. The map pin marks the coordinates you supplied.",
  };
}

export async function forwardGeocode(url: URL, query: string): Promise<z.infer<typeof searchResultSchema>> {
  url.searchParams.set("q", query);
  url.searchParams.set("limit", String(searchLimit));
  const payload = await fetchNominatim(url, noMatches);
  if (!Array.isArray(payload)) throw new GeocodingError("The geocoding provider returned an unexpected response.");
  if (payload.length === 0) throw new GeocodingError(noMatches);

  const matches = payload.slice(0, searchLimit).flatMap(place => {
    const parsed = nominatimSearchPlace.safeParse(place);
    if (!parsed.success || parsed.data.error) return [];
    const result = parsed.data;
    const coordinates = { latitude: result.lat, longitude: result.lon };
    return [{ ...mappedAddress(result.display_name, result, coordinates), ...coordinates }];
  });
  if (matches.length === 0) throw new GeocodingError("The geocoding provider returned no usable matches.");
  return { matches, attribution };
}
