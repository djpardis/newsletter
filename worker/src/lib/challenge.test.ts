import { describe, expect, it } from "vitest";
import type { Env } from "../types.js";
import { sqliteD1 } from "../test/sqlite-d1.js";
import {
  createChallenge,
  hasLeadingZeroBits,
  parseChallengeDifficulty,
  solveChallenge,
  verifyChallenge,
} from "./challenge.js";

function envWithChallenge(overrides: Partial<Env> = {}): Env {
  return {
    ADMIN_BEARER_TOKEN: "test-admin-token",
    BASE_URL: "https://newsletter.example.com",
    CHALLENGE_DIFFICULTY: "8",
    DB: {} as D1Database,
    FROM_EMAIL: "Newsletter <newsletter@example.com>",
    RESEND_API_KEY: "test-resend-key",
    ...overrides,
  };
}

describe("proof-of-work challenge", () => {
  it("disables the challenge when CHALLENGE_DIFFICULTY is unset or zero", async () => {
    const { d1 } = sqliteD1();
    const env = envWithChallenge({ CHALLENGE_DIFFICULTY: undefined });
    expect(parseChallengeDifficulty(env)).toBe(0);
    expect(await createChallenge(env)).toEqual({ required: false });
    expect(await verifyChallenge(env, d1, undefined)).toBe(true);

    const zeroEnv = envWithChallenge({ CHALLENGE_DIFFICULTY: "0" });
    expect(await createChallenge(zeroEnv)).toEqual({ required: false });
    expect(await verifyChallenge(zeroEnv, d1, null)).toBe(true);
  });

  it("checks leading zero bits accurately across byte boundaries", () => {
    expect(hasLeadingZeroBits(new Uint8Array([0x00, 0x0f, 0xff]), 12)).toBe(true);
    expect(hasLeadingZeroBits(new Uint8Array([0x00, 0x10, 0x00]), 12)).toBe(false);
    expect(hasLeadingZeroBits(new Uint8Array([0x00, 0x03, 0xff]), 14)).toBe(true);
    expect(hasLeadingZeroBits(new Uint8Array([0x00, 0x04, 0x00]), 14)).toBe(false);
  });

  it("verifies a solved challenge once and rejects replay", async () => {
    const { d1 } = sqliteD1();
    const env = envWithChallenge({ CHALLENGE_DIFFICULTY: "8" });
    const now = 1_800_000_000_000;

    const challenge = await createChallenge(env, now);
    expect(challenge.required).toBe(true);
    if (!challenge.required) return;

    const nonce = await solveChallenge(challenge.salt, challenge.difficulty);
    const payload = {
      salt: challenge.salt,
      difficulty: challenge.difficulty,
      expires_at: challenge.expires_at,
      signature: challenge.signature,
      nonce,
    };

    expect(await verifyChallenge(env, d1, payload, now + 1000)).toBe(true);
    // Replay of the exact same solved challenge must fail.
    expect(await verifyChallenge(env, d1, payload, now + 2000)).toBe(false);
  });

  it("rejects missing, tampered, expired, or lower-difficulty challenges", async () => {
    const { d1 } = sqliteD1();
    const env = envWithChallenge({ CHALLENGE_DIFFICULTY: "8" });
    const now = 1_800_000_000_000;

    const challenge = await createChallenge(env, now);
    if (!challenge.required) throw new Error("expected required challenge");
    const nonce = await solveChallenge(challenge.salt, challenge.difficulty);
    const valid = {
      salt: challenge.salt,
      difficulty: challenge.difficulty,
      expires_at: challenge.expires_at,
      signature: challenge.signature,
      nonce,
    };

    expect(await verifyChallenge(env, d1, undefined, now)).toBe(false);
    expect(
      await verifyChallenge(
        env,
        d1,
        { ...valid, signature: "0".repeat(64) },
        now,
      ),
    ).toBe(false);
    expect(
      await verifyChallenge(env, d1, valid, challenge.expires_at + 1),
    ).toBe(false);
    expect(
      await verifyChallenge(
        envWithChallenge({ CHALLENGE_DIFFICULTY: "10" }),
        d1,
        valid,
        now,
      ),
    ).toBe(false);
  });

  it("enforces CHALLENGE_MIN_AGE_MS when configured", async () => {
    const { d1 } = sqliteD1();
    const env = envWithChallenge({
      CHALLENGE_DIFFICULTY: "8",
      CHALLENGE_MIN_AGE_MS: "1500",
    });
    const now = 1_800_000_000_000;

    const ch1 = await createChallenge(env, now);
    if (!ch1.required) throw new Error("expected required challenge");
    expect(ch1.issued_at).toBe(now);
    const nonce1 = await solveChallenge(ch1.salt, ch1.difficulty);
    expect(await verifyChallenge(env, d1, { ...ch1, nonce: nonce1 }, now + 500)).toBe(false);

    const ch2 = await createChallenge(env, now);
    if (!ch2.required) throw new Error("expected required challenge");
    const nonce2 = await solveChallenge(ch2.salt, ch2.difficulty);
    expect(await verifyChallenge(env, d1, { ...ch2, nonce: nonce2 }, now + 2000)).toBe(true);
  });
});
