import type { Config } from "@react-router/dev/config";

export default {
  // The former future.v8_* flags are the default behavior in React Router v8;
  // only splitRouteModules remains configurable (now a top-level option).
  splitRouteModules: true,
  // Must stay an array: serverStartup.mjs adds the public host of
  // POCKET_ID_REDIRECT_URI at runtime, so form actions keep working behind a
  // TLS-terminating reverse proxy.
  allowedActionOrigins: [],
  ssr: true,
} satisfies Config;
