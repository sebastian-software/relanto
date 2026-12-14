/* eslint-disable @typescript-eslint/only-throw-error -- React Router uses thrown responses for HTTP control flow. */
import { removeSuppression } from "@relanto/backend";

import { requireSuppressionOrigin } from "../lib/server/suppression-access.server";
import { methodNotAllowedHandler, requireSystemAdminApi, withDomainErrorJson } from "./api._shared";
import { requireMethod } from "./require-method";

export const loader = methodNotAllowedHandler("DELETE");

export async function action({
  params,
  request,
}: {
  params: { suppressionId?: string };
  request: Request;
}): Promise<Response> {
  return withDomainErrorJson(request, async () => {
    requireMethod(request, "DELETE");
    await requireSystemAdminApi(request);
    requireSuppressionOrigin(request);
    if (params.suppressionId === undefined || params.suppressionId === "") {
      throw new Response("Missing suppression ID", { status: 400 });
    }
    removeSuppression(params.suppressionId);
    return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  });
}
