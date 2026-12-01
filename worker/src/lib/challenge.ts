import type { Env } from "../types.js";
import { bufferToHex, randomTokenHex } from "./crypto.js";

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_FUTURE_TTL_MS = 10 * 60 * 1000;
const MAX_DIFFICULTY = 22;
const SALT_RE = /^[a-f0-9]{16,64}$/;
const NONCE_RE = /^\d{1,16}$/;

export type ChallengePayload =
  | { required: false }
  | {
      required: true;
      salt: string;
      difficulty: number;
      expires_at: number;
      signature: string;
    };

export interface ChallengeSolution {
  salt: string;
  difficulty: number;
  expires_at: number;
  signature: string;
  nonce: number | string;
}

export function parseChallengeDifficulty(env: Env): number {
  const raw = env.CHALLENGE_DIFFICULTY?.trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(parsed, MAX_DIFFICULTY);
}

export function hasLeadingZeroBits(bytes: Uint8Array, bits: number): boolean {
  if (bits <= 0) return true;
  let remaining = bits;
  for (let i = 0; i < bytes.length && remaining > 0; i++) {
    if (remaining >= 8) {
      if (bytes[i] !== 0) return false;
      remaining -= 8;
    } else {
      return (bytes[i] >> (8 - remaining)) === 0;
    }
  }
  return remaining <= 0;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function signingKey(env: Env): Promise<CryptoKey | null> {
  const rawSecret = env.CHALLENGE_SECRET?.trim() || env.ADMIN_BEARER_TOKEN?.trim();
  if (!rawSecret) return null;
  // Derive a domain-separated key so ADMIN_BEARER_TOKEN is never used directly as an HMAC key.
  const keyMaterial = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`newsletter-pow-v1:${rawSecret}`),
  );
  return crypto.subtle.importKey(
    "raw",
    keyMaterial,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function signChallenge(
  key: CryptoKey,
  salt: string,
  difficulty: number,
  expiresAt: number,
): Promise<string> {
  const message = new TextEncoder().encode(`v1|${salt}|${difficulty}|${expiresAt}`);
  const sig = await crypto.subtle.sign("HMAC", key, message);
  return bufferToHex(sig);
}

export async function createChallenge(
  env: Env,
  now: number = Date.now(),
): Promise<ChallengePayload> {
  const difficulty = parseChallengeDifficulty(env);
  if (difficulty <= 0) {
    return { required: false };
  }

  const key = await signingKey(env);
  if (!key) {
    throw new Error("Missing CHALLENGE_SECRET or ADMIN_BEARER_TOKEN for subscribe challenge");
  }

  const salt = randomTokenHex(16);
  const expiresAt = now + CHALLENGE_TTL_MS;
  const signature = await signChallenge(key, salt, difficulty, expiresAt);
  return {
    required: true,
    salt,
    difficulty,
    expires_at: expiresAt,
    signature,
  };
}

function parseSolution(raw: unknown): {
  salt: string;
  difficulty: number;
  expiresAt: number;
  signature: string;
  nonce: string;
} | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const salt = typeof obj.salt === "string" ? obj.salt : "";
  const difficulty = typeof obj.difficulty === "number" ? obj.difficulty : NaN;
  const expiresAt = typeof obj.expires_at === "number" ? obj.expires_at : NaN;
  const signature = typeof obj.signature === "string" ? obj.signature : "";
  const nonce =
    typeof obj.nonce === "number" && Number.isSafeInteger(obj.nonce) && obj.nonce >= 0
      ? String(obj.nonce)
      : typeof obj.nonce === "string"
        ? obj.nonce.trim()
        : "";

  if (!SALT_RE.test(salt)) return null;
  if (!Number.isInteger(difficulty) || difficulty < 1 || difficulty > MAX_DIFFICULTY) return null;
  if (!Number.isFinite(expiresAt)) return null;
  if (!signature || signature.length !== 64) return null;
  if (!NONCE_RE.test(nonce)) return null;

  return { salt, difficulty, expiresAt, signature, nonce };
}

export async function verifyChallenge(
  env: Env,
  db: D1Database,
  raw: unknown,
  now: number = Date.now(),
): Promise<boolean> {
  const requiredDifficulty = parseChallengeDifficulty(env);
  if (requiredDifficulty <= 0) return true;

  const parsed = parseSolution(raw);
  if (!parsed) return false;
  if (parsed.difficulty < requiredDifficulty) return false;
  if (parsed.expiresAt <= now || parsed.expiresAt > now + MAX_FUTURE_TTL_MS) return false;

  const key = await signingKey(env);
  if (!key) return false;

  const expectedSig = await signChallenge(key, parsed.salt, parsed.difficulty, parsed.expiresAt);
  if (!timingSafeEqual(parsed.signature, expectedSig)) return false;

  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${parsed.salt}:${parsed.nonce}`),
  );
  if (!hasLeadingZeroBits(new Uint8Array(digest), parsed.difficulty)) {
    return false;
  }

  // Record the solved salt so each challenge can only be redeemed once.
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (bucket_key, hit_count, expires_at)
       VALUES (?, 1, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET hit_count = hit_count + 1
       RETURNING hit_count`,
    )
    .bind(`pow:${parsed.salt}`, parsed.expiresAt + 60_000)
    .first<{ hit_count: number }>();

  return (row?.hit_count ?? 0) === 1;
}

export async function solveChallenge(salt: string, difficulty: number): Promise<number> {
  const encoder = new TextEncoder();
  const batchSize = 64;
  for (let base = 0; ; base += batchSize) {
    const digests = await Promise.all(
      Array.from({ length: batchSize }, (_, offset) =>
        crypto.subtle.digest("SHA-256", encoder.encode(`${salt}:${base + offset}`)),
      ),
    );
    for (let offset = 0; offset < batchSize; offset++) {
      if (hasLeadingZeroBits(new Uint8Array(digests[offset]), difficulty)) {
        return base + offset;
      }
    }
  }
}
