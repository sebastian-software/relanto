/* eslint-disable @typescript-eslint/only-throw-error -- React Router route handlers intentionally throw Response objects for HTTP control flow. */
import {
  mailerApi,
  methodNotAllowedHandler,
  requireAdminOrScope,
  withDomainErrorJson,
} from "./api._shared";
import { requireMethod } from "./require-method";

export const loader = methodNotAllowedHandler("POST");

export async function action({
  params,
  request,
}: {
  params: { jobId: string };
  request: Request;
}): Promise<Response> {
  return withDomainErrorJson(request, async () => {
    requireMethod(request, "POST");
    const auth = await requireAdminOrScope(request, "send");

    if (auth.kind !== "token") {
      throw new Response("System admin session cannot cancel scheduled mail via API", {
        status: 403,
      });
    }

    mailerApi.cancelScheduledJob(auth.token, params.jobId);

    return Response.json({ ok: true });
  });
}
