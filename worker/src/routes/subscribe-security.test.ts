import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../types.js";
import { solveChallenge } from "../lib/challenge.js";
import { sqliteD1 } from "../test/sqlite-d1.js";
import worker from "../index.js";

const ORIGIN = "https://site.example.com";
const NOOP_CTX = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

function makeTestEnv(overrides: Partial<Env> = {}) {
  const { d1, db } = sqliteD1();
  const d1WithBatch = Object.assign(d1, {
    async batch(statements: Array<{ run(): Promise<D1Result> }>) {
      return Promise.all(statements.map((s) => s.run()));
    },
  }) as unknown as D1Database;

  const env: Env = {
    ADMIN_BEARER_TOKEN: "test-admin-secret",
    BASE_URL: "https://newsletter.example.com",
    CHALLENGE_DIFFICULTY: "8",
    CONFIRM_RESEND_COOLDOWN_SEC: "600",
    CORS_ORIGIN: `${ORIGIN},http://localhost:*`,
    DB: d1WithBatch,
    ENFORCE_ORIGIN: "true",
    FROM_EMAIL: "Newsletter <newsletter@example.com>",
    MAX_PENDING_SIGNUPS_PER_HOUR: "3",
    RESEND_API_KEY: "test-resend-key",
    SITE_NAME: "Test List",
    SITE_URL: ORIGIN,
    ...overrides,
  };

  return { env, db };
}

async function fetchAndSolve(env: Env, origin: string = ORIGIN) {
  const chalRes = await worker.fetch(
    new Request("https://newsletter.example.com/api/challenge", {
      method: "GET",
      headers: { Origin: origin },
    }),
    env,
    NOOP_CTX,
  );
  expect(chalRes.status).toBe(200);
  const chal = (await chalRes.json()) as {
    required: boolean;
    salt: string;
    difficulty: number;
    expires_at: number;
    signature: string;
  };
  expect(chal.required).toBe(true);
  const nonce = await solveChallenge(chal.salt, chal.difficulty);
  return {
    salt: chal.salt,
    difficulty: chal.difficulty,
    expires_at: chal.expires_at,
    signature: chal.signature,
    nonce,
  };
}

function stubResendOk() {
  const mockFetch = vi.fn(async () =>
    new Response(JSON.stringify({ id: "email-id" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  vi.stubGlobal("fetch", mockFetch);
  return mockFetch;
}

describe("adversarial subscribe security suite", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("blocks direct bot POSTs without Origin, with wrong Origin, or with wildcard-port bypass", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mockFetch = stubResendOk();
    const { env, db } = makeTestEnv();

    for (const badOrigin of [undefined, "https://attacker.example.com", "http://localhost:8080.evil.example"]) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (badOrigin) headers.Origin = badOrigin;
      const res = await worker.fetch(
        new Request("https://newsletter.example.com/api/subscribe", {
          method: "POST",
          headers,
          body: JSON.stringify({ email: "victim@example.com" }),
        }),
        env,
        NOOP_CTX,
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "origin_not_allowed" });
    }

    expect(mockFetch).not.toHaveBeenCalled();
    expect(db.prepare("SELECT COUNT(*) AS c FROM subscribers").get()).toEqual({ c: 0 });
  });

  it("rejects missing, wrong-nonce, tampered, downgraded, expired, and replayed challenges", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mockFetch = stubResendOk();
    const { env, db } = makeTestEnv({ MAX_PENDING_SIGNUPS_PER_HOUR: "10" });

    const valid = await fetchAndSolve(env);

    const invalidPayloads = [
      undefined,
      { ...valid, nonce: valid.nonce + 999999999 },
      { ...valid, signature: "a".repeat(64) },
      { ...valid, salt: "deadbeefdeadbeefdeadbeefdeadbeef" },
      { ...valid, difficulty: 1 },
      { ...valid, expires_at: Date.now() - 1000 },
      { ...valid, expires_at: Date.now() + 60 * 60 * 1000 },
    ];

    for (const [idx, badChallenge] of invalidPayloads.entries()) {
      const res = await worker.fetch(
        new Request("https://newsletter.example.com/api/subscribe", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Origin: ORIGIN,
            "CF-Connecting-IP": `198.51.100.${idx + 1}`,
          },
          body: JSON.stringify({
            email: `victim${idx}@example.com`,
            source: "club",
            ...(badChallenge !== undefined ? { challenge: badChallenge } : {}),
          }),
        }),
        env,
        NOOP_CTX,
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "challenge_failed" });
    }

    expect(mockFetch).not.toHaveBeenCalled();
    expect(db.prepare("SELECT COUNT(*) AS c FROM subscribers").get()).toEqual({ c: 0 });

    // First use of valid challenge succeeds; replay fails.
    const first = await worker.fetch(
      new Request("https://newsletter.example.com/api/subscribe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Origin: ORIGIN,
          "CF-Connecting-IP": "198.51.100.50",
        },
        body: JSON.stringify({ email: "first@example.com", source: "club", challenge: valid }),
      }),
      env,
      NOOP_CTX,
    );
    expect(first.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const replay = await worker.fetch(
      new Request("https://newsletter.example.com/api/subscribe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Origin: ORIGIN,
          "CF-Connecting-IP": "198.51.100.51",
        },
        body: JSON.stringify({ email: "second@example.com", source: "club", challenge: valid }),
      }),
      env,
      NOOP_CTX,
    );
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual({ error: "challenge_failed" });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("silently drops honeypot hits without touching D1 or Resend", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mockFetch = stubResendOk();
    const { env, db } = makeTestEnv();

    const res = await worker.fetch(
      new Request("https://newsletter.example.com/api/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({ email: "bot@example.com", website: "https://spam.example.com" }),
      }),
      env,
      NOOP_CTX,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(db.prepare("SELECT COUNT(*) AS c FROM subscribers").get()).toEqual({ c: 0 });
  });

  it("suppresses repeated confirmation emails to the same pending address during cooldown", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T02:00:00Z"));
    const mockFetch = stubResendOk();
    const { env } = makeTestEnv({
      CONFIRM_RESEND_COOLDOWN_SEC: "600",
      MAX_PENDING_SIGNUPS_PER_HOUR: "10",
    });

    const c1 = await fetchAndSolve(env);
    const r1 = await worker.fetch(
      new Request("https://newsletter.example.com/api/subscribe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Origin: ORIGIN,
          "CF-Connecting-IP": "203.0.113.10",
        },
        body: JSON.stringify({ email: "repeat@example.com", source: "club", challenge: c1 }),
      }),
      env,
      NOOP_CTX,
    );
    expect(r1.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Same email 30 seconds later from a different IP with a freshly solved challenge.
    vi.advanceTimersByTime(30_000);
    const c2 = await fetchAndSolve(env);
    const r2 = await worker.fetch(
      new Request("https://newsletter.example.com/api/subscribe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Origin: ORIGIN,
          "CF-Connecting-IP": "203.0.113.11",
        },
        body: JSON.stringify({ email: "repeat@example.com", source: "club", challenge: c2 }),
      }),
      env,
      NOOP_CTX,
    );
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ ok: true, state: "pending" });
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // After the 10-minute cooldown expires, a resend is allowed.
    vi.advanceTimersByTime(601_000);
    const c3 = await fetchAndSolve(env);
    const r3 = await worker.fetch(
      new Request("https://newsletter.example.com/api/subscribe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Origin: ORIGIN,
          "CF-Connecting-IP": "203.0.113.12",
        },
        body: JSON.stringify({ email: "repeat@example.com", source: "club", challenge: c3 }),
      }),
      env,
      NOOP_CTX,
    );
    expect(r3.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("caps proxy-rotated solvers at MAX_PENDING_SIGNUPS_PER_HOUR and stops Resend sends", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mockFetch = stubResendOk();
    const { env, db } = makeTestEnv({ MAX_PENDING_SIGNUPS_PER_HOUR: "2" });

    for (let i = 1; i <= 2; i++) {
      const challenge = await fetchAndSolve(env);
      const res = await worker.fetch(
        new Request("https://newsletter.example.com/api/subscribe", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Origin: ORIGIN,
            "CF-Connecting-IP": `192.0.2.${i}`,
          },
          body: JSON.stringify({ email: `flood${i}@example.com`, source: "club", challenge }),
        }),
        env,
        NOOP_CTX,
      );
      expect(res.status).toBe(200);
    }

    const c3 = await fetchAndSolve(env);
    const capped = await worker.fetch(
      new Request("https://newsletter.example.com/api/subscribe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Origin: ORIGIN,
          "CF-Connecting-IP": "192.0.2.99",
        },
        body: JSON.stringify({ email: "flood3@example.com", source: "club", challenge: c3 }),
      }),
      env,
      NOOP_CTX,
    );
    expect(capped.status).toBe(429);
    expect(capped.headers.get("Retry-After")).toBeTruthy();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(db.prepare("SELECT COUNT(*) AS c FROM subscribers").get()).toEqual({ c: 2 });
  });

  it("allows a full legitimate signup, confirmation, and idempotent re-submit", async () => {
    const mockFetch = stubResendOk();
    const { env, db } = makeTestEnv({ MAX_PENDING_SIGNUPS_PER_HOUR: "1" });

    const preflight = await worker.fetch(
      new Request("https://newsletter.example.com/api/challenge", {
        method: "OPTIONS",
        headers: { Origin: ORIGIN, "Access-Control-Request-Method": "GET" },
      }),
      env,
      NOOP_CTX,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);

    const c1 = await fetchAndSolve(env);
    const subRes = await worker.fetch(
      new Request("https://newsletter.example.com/api/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({ email: "real@example.com", source: "club", website: "", challenge: c1 }),
      }),
      env,
      NOOP_CTX,
    );
    expect(subRes.status).toBe(200);
    expect(await subRes.json()).toEqual({ ok: true, state: "pending" });

    // Extract confirmation link sent to Resend and confirm it.
    const sentBody = JSON.parse((mockFetch.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    const tokenMatch = String(sentBody.text).match(/confirm\?token=([a-f0-9]+)/);
    expect(tokenMatch).toBeTruthy();
    const confirmRes = await worker.fetch(
      new Request(`https://newsletter.example.com/api/confirm?token=${tokenMatch![1]}`),
      env,
      NOOP_CTX,
    );
    expect(confirmRes.status).toBe(200);
    expect(db.prepare("SELECT status FROM subscribers WHERE email = 'real@example.com'").get()).toEqual({
      status: "active",
    });

    // Already-active subscriber returns active without sending email or hitting global pending cap.
    const c2 = await fetchAndSolve(env);
    const againRes = await worker.fetch(
      new Request("https://newsletter.example.com/api/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({ email: "real@example.com", source: "club", website: "", challenge: c2 }),
      }),
      env,
      NOOP_CTX,
    );
    expect(againRes.status).toBe(200);
    expect(await againRes.json()).toEqual({ ok: true, state: "active" });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
