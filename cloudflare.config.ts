import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "location-helper",
    compatibilityDate: "2026-12-16",
    entrypoint,
    workersDev: true,
    previewUrls: false,
    observability: {
      enabled: true,
      redactQueryString: true,
      logs: { enabled: true, invocationLogs: false },
      traces: { enabled: false },
    },
    exports: {
      LookupRateLimiter: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      ACCESS_ISSUER: bindings.text(process.env.ACCESS_ISSUER ?? ""),
      ACCESS_AUDIENCE: bindings.text(process.env.ACCESS_AUDIENCE ?? ""),
      ACCESS_OWNER_EMAIL: bindings.text(process.env.ACCESS_OWNER_EMAIL ?? ""),
      NOMINATIM_REVERSE_URL: bindings.text(process.env.NOMINATIM_REVERSE_URL ?? ""),
      NOMINATIM_SEARCH_URL: bindings.text(process.env.NOMINATIM_SEARCH_URL ?? ""),
      PUBLIC_CACHE_POINTS: bindings.text(process.env.PUBLIC_CACHE_POINTS ?? "[]"),
      LOOKUP_RATE_LIMITER: bindings.durableObject({ worker: "location-helper", exportName: "LookupRateLimiter" }),
    },
  },
});
