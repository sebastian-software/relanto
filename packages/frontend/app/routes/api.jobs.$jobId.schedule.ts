/* eslint-disable @typescript-eslint/no-unsafe-type-assertion, @typescript-eslint/only-throw-error -- Route action payloads are asserted into backend input shapes for validation; Response throws are React Router control flow. */
import type { RescheduleJobInput } from "@relanto/backend";

import {
  mailerApi,
  methodNotAllowedHandler,
  readJsonBody,
  requireAdminOrScope,
  withDomainErrorJson,
} from "./api._shared";
import { requireMethod } from "./require-method";

export const loader = methodNotAllowedHandler("PATCH");

export async function action({
  params,
  request,
}: {
  params: { jobId: string };
  request: Request;
}): Promise<Response> {
  return withDomainErrorJson(request, async () => {
    requireMethod(request, "PATCH");
    const auth = await requireAdminOrScope(request, "send");

    if (auth.kind !== "token") {
      throw new Response("System admin session cannot reschedule mail via API", { status: 403 });
    }

    const payload = await readJsonBody(request);
    const { jobId, scheduledAt } = mailerApi.rescheduleJob(
      auth.token,
      params.jobId,
      payload as RescheduleJobInput,
    );

    return Response.json({ jobId, ok: true, scheduledAt });
  });
}
