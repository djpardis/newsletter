import type { Env } from "../types.js";
import { createChallenge } from "../lib/challenge.js";
import { isOriginAllowed, shouldEnforceOrigin } from "../lib/cors.js";

export async function handleChallenge(
  request: Request,
  env: Env,
): Promise<Response> {
  if (shouldEnforceOrigin(env) && !isOriginAllowed(env, request)) {
    return Response.json(
      { error: "origin_not_allowed" },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
  }

  const challenge = await createChallenge(env);
  return Response.json(challenge, {
    status: 200,
    headers: { "Cache-Control": "no-store" },
  });
}
