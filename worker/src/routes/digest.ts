import type { Env } from "../types.js";
import { authorizeBearer } from "../lib/auth.js";
import { sendWeeklyDigest, resolveDigestFormat } from "../lib/weekly-digest.js";
import { parseJsonBody } from "../lib/validation.js";

export async function handleWeeklyDigestTestSend(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!authorizeBearer(request, env.ADMIN_BEARER_TOKEN)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  const raw = await request.text();
  const body = raw.trim() ? parseJsonBody(raw) : null;
  const formatOverride =
    body && typeof body.format === "string" ? resolveDigestFormat(env, body.format) : undefined;

  const result = await sendWeeklyDigest(env, Date.now(), { format: formatOverride });
  if (!result.sent) {
    return Response.json(
      { ok: false, reason: result.reason ?? "send_failed" },
      { status: result.reason === "recipient_not_configured" ? 400 : 502 },
    );
  }

  return Response.json({ ok: true, format: result.format });
}
