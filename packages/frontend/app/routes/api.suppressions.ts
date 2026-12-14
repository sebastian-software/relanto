import {
  addSuppression,
  listSuppressions,
  suppressionCursorSchema,
  suppressionInputSchema,
} from "@relanto/backend";

import { requireSuppressionOrigin } from "../lib/server/suppression-access.server";
import { readJsonBody, requireSystemAdminApi, withDomainErrorJson } from "./api._shared";
import { requireMethod } from "./require-method";

export async function loader({ request }: { request: Request }): Promise<Response> {
  return withDomainErrorJson(request, async () => {
    await requireSystemAdminApi(request);
    const before = new URL(request.url).searchParams.get("before");
    const page = listSuppressions(
      before === null ? undefined : suppressionCursorSchema.parse(before),
    );
    return Response.json({ ok: true, ...page }, { headers: { "Cache-Control": "no-store" } });
  });
}

export async function action({ request }: { request: Request }): Promise<Response> {
  return withDomainErrorJson(request, async () => {
    requireMethod(request, "POST");
    await requireSystemAdminApi(request);
    requireSuppressionOrigin(request);
    const body = await readJsonBody(request);
    const entry = addSuppression(suppressionInputSchema.parse(body));
    return Response.json({ entry, ok: true }, { headers: { "Cache-Control": "no-store" } });
  });
}
