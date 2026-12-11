import {
  createChallenge as stampCreateChallenge,
  verifyChallenge as stampVerifyChallenge,
  parseDifficulty,
  hasLeadingZeroBits,
  type ChallengePayload,
  type ChallengeSolution,
} from "@djpardis/stamp/server";
import { solveChallenge } from "@djpardis/stamp/client";
import type { Env } from "../types.js";

export type { ChallengePayload, ChallengeSolution };
export { hasLeadingZeroBits, solveChallenge };

const CHALLENGE_DOMAIN = "newsletter-pow-v1";
const TIMED_CHALLENGE_TTL_MS = 15 * 60 * 1000;

export function parseChallengeDifficulty(env: Env): number {
  return parseDifficulty(env.CHALLENGE_DIFFICULTY);
}

export function parseChallengeMinAgeMs(env: Env): number {
  const raw = env.CHALLENGE_MIN_AGE_MS?.trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return parsed;
}

function resolveSecret(env: Env): string {
  return env.CHALLENGE_SECRET?.trim() || env.ADMIN_BEARER_TOKEN?.trim() || "";
}

export async function createChallenge(
  env: Env,
  now: number = Date.now(),
): Promise<ChallengePayload> {
  const difficulty = parseChallengeDifficulty(env);
  if (difficulty <= 0) {
    return { required: false };
  }

  const secret = resolveSecret(env);
  if (!secret) {
    throw new Error("Missing CHALLENGE_SECRET or ADMIN_BEARER_TOKEN for subscribe challenge");
  }

  const minAgeMs = parseChallengeMinAgeMs(env);
  return stampCreateChallenge({
    secret,
    difficulty,
    domain: CHALLENGE_DOMAIN,
    now,
    ...(minAgeMs > 0 ? { ttlMs: TIMED_CHALLENGE_TTL_MS, includeIssuedAt: true } : {}),
  });
}

export async function verifyChallenge(
  env: Env,
  db: D1Database,
  raw: unknown,
  now: number = Date.now(),
): Promise<boolean> {
  const requiredDifficulty = parseChallengeDifficulty(env);
  if (requiredDifficulty <= 0) return true;

  const secret = resolveSecret(env);
  if (!secret) return false;

  const minAgeMs = parseChallengeMinAgeMs(env);
  return stampVerifyChallenge({
    secret,
    requiredDifficulty,
    solution: raw,
    domain: CHALLENGE_DOMAIN,
    now,
    ...(minAgeMs > 0
      ? { minAgeMs, maxFutureTtlMs: TIMED_CHALLENGE_TTL_MS + 60_000 }
      : {}),
    consumeSalt: async (salt, expiresAt) => {
      // Record the solved salt so each challenge can only be redeemed once.
      const row = await db
        .prepare(
          `INSERT INTO rate_limits (bucket_key, hit_count, expires_at)
           VALUES (?, 1, ?)
           ON CONFLICT(bucket_key) DO UPDATE SET hit_count = hit_count + 1
           RETURNING hit_count`,
        )
        .bind(`pow:${salt}`, expiresAt + 60_000)
        .first<{ hit_count: number }>();

      return (row?.hit_count ?? 0) === 1;
    },
  });
}
