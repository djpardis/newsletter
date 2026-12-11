/**
 * Minimal client for POST /api/subscribe.
 *
 * Automatically solves the optional invisible SHA-256 proof-of-work challenge
 * from GET /api/challenge when enabled on the Worker.
 *
 * Drop into any framework. Returns a discriminated union you can render against:
 *   { ok: true, state: "pending" | "active" }
 *   { ok: false, kind: "invalid_email" | "rate_limited" | "challenge_failed" | "turnstile_failed" | "server_error", retryAfterSec?: number }
 *
 * @example
 *   const result = await subscribe(
 *     { email: "user@example.com", source: "homepage", turnstileToken },
 *     "https://your-worker.example.workers.dev",
 *   );
 *   if (result.ok) { showThanks(result.state); } else { showError(result.kind); }
 */
function hasLeadingZeroBits(bytes, bits) {
  let rem = bits;
  for (let i = 0; i < bytes.length && rem > 0; i++) {
    if (rem >= 8) {
      if (bytes[i] !== 0) return false;
      rem -= 8;
    } else {
      return (bytes[i] >> (8 - rem)) === 0;
    }
  }
  return rem <= 0;
}

async function solvePowChallenge(apiUrl) {
  const res = await fetch(`${apiUrl}/api/challenge`, {
    method: "GET",
    headers: { accept: "application/json" },
    credentials: "omit",
    mode: "cors",
  });
  if (!res.ok) return null;
  const chal = await res.json().catch(() => null);
  if (!chal || !chal.required) return null;

  const enc = new TextEncoder();
  const batch = 64;
  for (let base = 0; ; base += batch) {
    const digests = await Promise.all(
      Array.from({ length: batch }, (_, i) =>
        crypto.subtle.digest("SHA-256", enc.encode(`${chal.salt}:${base + i}`)),
      ),
    );
    for (let i = 0; i < batch; i++) {
      if (hasLeadingZeroBits(new Uint8Array(digests[i]), chal.difficulty)) {
        const sol = {
          salt: chal.salt,
          difficulty: chal.difficulty,
          expires_at: chal.expires_at,
          signature: chal.signature,
          nonce: base + i,
        };
        if (typeof chal.issued_at === "number") sol.issued_at = chal.issued_at;
        return sol;
      }
    }
  }
}

export async function subscribe(input, apiUrl) {
  let challenge = null;
  try {
    challenge = await solvePowChallenge(apiUrl);
  } catch {
    return { ok: false, kind: "server_error" };
  }

  const payload = {
    email: input.email,
    ...(input.source ? { source: input.source } : {}),
    ...(input.metadata ? { metadata: input.metadata } : {}),
    ...(input.turnstileToken ? { turnstile_token: input.turnstileToken } : {}),
    ...(challenge ? { challenge } : {}),
  };

  let res;
  try {
    res = await fetch(`${apiUrl}/api/subscribe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    return { ok: false, kind: "server_error" };
  }

  const body = await res.json().catch(() => ({}));

  if (res.ok) {
    return { ok: true, state: body.state ?? "pending" };
  }
  if (res.status === 400 && body.error === "invalid_email") {
    return { ok: false, kind: "invalid_email" };
  }
  if (res.status === 400 && body.error === "challenge_failed") {
    return { ok: false, kind: "challenge_failed" };
  }
  if (res.status === 400 && body.error === "turnstile_failed") {
    return { ok: false, kind: "turnstile_failed" };
  }
  if (res.status === 429) {
    return {
      ok: false,
      kind: "rate_limited",
      retryAfterSec: Number(body.retry_after_sec) || 60,
    };
  }
  return { ok: false, kind: "server_error" };
}
