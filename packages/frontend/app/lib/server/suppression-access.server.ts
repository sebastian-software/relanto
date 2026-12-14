/* eslint-disable @typescript-eslint/only-throw-error -- React Router uses thrown responses for HTTP control flow. */
/** Restricts cookie-authenticated mutations to the configured dashboard origin. */
export function requireSuppressionOrigin(request: Request): void {
  const origin = new URL(process.env.POCKET_ID_REDIRECT_URI ?? request.url).origin;
  if (request.headers.get("Origin") !== origin) {
    throw new Response("Forbidden", { status: 403 });
  }
}
