import type { Env } from "../types.js";
import { sha256Hex } from "./crypto.js";

const WINDOW_MS = 60_000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_SUBSCRIBE_PER_WINDOW = 8;
const DEFAULT_CONFIRM_RESEND_COOLDOWN_SEC = 600;

export function parseConfirmResendCooldownSec(env: Env): number {
  const raw = env.CONFIRM_RESEND_COOLDOWN_SEC?.trim();
  if (raw === undefined || raw === "") return DEFAULT_CONFIRM_RESEND_COOLDOWN_SEC;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return parsed;
}

export async function isConfirmOnCooldown(
  db: D1Database,
  email: string,
  cooldownSec: number,
  now: number = Date.now(),
): Promise<boolean> {
  if (cooldownSec <= 0) return false;
  const key = `confirm_cd:${await sha256Hex(`v1|email|${email}`)}`;
  const row = await db
    .prepare(`SELECT expires_at FROM rate_limits WHERE bucket_key = ? AND expires_at > ?`)
    .bind(key, now)
    .first<{ expires_at: number }>();
  return row !== null;
}

export async function recordConfirmCooldown(
  db: D1Database,
  email: string,
  cooldownSec: number,
  now: number = Date.now(),
): Promise<void> {
  if (cooldownSec <= 0) return;
  const key = `confirm_cd:${await sha256Hex(`v1|email|${email}`)}`;
  const expiresAt = now + cooldownSec * 1000;
  await db
    .prepare(
      `INSERT INTO rate_limits (bucket_key, hit_count, expires_at)
       VALUES (?, 1, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET hit_count = hit_count + 1, expires_at = excluded.expires_at`,
    )
    .bind(key, expiresAt)
    .run();
}

export function parseMaxPendingPerHour(env: Env): number {
  const raw = env.MAX_PENDING_SIGNUPS_PER_HOUR?.trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return parsed;
}

/**
 * Global hourly cap on new pending signups, reactivations, and confirmation
 * resends across all IPs. Protects outbound email reputation against
 * proxy-rotated signup floods.
 */
export async function checkGlobalPendingLimit(
  db: D1Database,
  maxPerHour: number,
  now: number = Date.now(),
): Promise<{ ok: true } | { ok: false; retryAfterSec: number }> {
  if (maxPerHour <= 0) return { ok: true };

  const windowStart = Math.floor(now / HOUR_MS) * HOUR_MS;
  const key = `global_pending:${windowStart}`;
  const expires = windowStart + HOUR_MS * 2;

  const row = await db
    .prepare(
      `INSERT INTO rate_limits (bucket_key, hit_count, expires_at)
       VALUES (?, 1, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET hit_count = hit_count + 1
       RETURNING hit_count`,
    )
    .bind(key, expires)
    .first<{ hit_count: number }>();

  const count = row?.hit_count ?? 0;
  if (count > maxPerHour) {
    const retryAfterSec = Math.ceil((windowStart + HOUR_MS - now) / 1000);
    return { ok: false, retryAfterSec: Math.max(1, retryAfterSec) };
  }
  return { ok: true };
}

/**
 * Check the subscribe rate limit for a given bucket key.
 *
 * Prefers the native Cloudflare Rate Limiting binding (SUBSCRIBE_RATE_LIMITER)
 * when available. Falls back to a D1-backed sliding window for local dev or
 * deployments that have not yet added the binding.
 */
export async function checkSubscribeRateLimit(
  rateLimiter: RateLimit | undefined,
  db: D1Database,
  bucketKey: string,
  now: number = Date.now(),
): Promise<{ ok: true } | { ok: false; retryAfterSec: number }> {
  if (rateLimiter) {
    const { success } = await rateLimiter.limit({ key: bucketKey });
    if (!success) return { ok: false, retryAfterSec: 60 };
    return { ok: true };
  }

  // D1 fallback: used in local dev or before the binding is configured.
  const windowStart = Math.floor(now / WINDOW_MS) * WINDOW_MS;
  const key = `${bucketKey}:${windowStart}`;
  const expires = windowStart + WINDOW_MS * 2;

  const row = await db
    .prepare(
      `INSERT INTO rate_limits (bucket_key, hit_count, expires_at)
       VALUES (?, 1, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET hit_count = hit_count + 1
       RETURNING hit_count`,
    )
    .bind(key, expires)
    .first<{ hit_count: number }>();

  const count = row?.hit_count ?? 0;
  if (count > MAX_SUBSCRIBE_PER_WINDOW) {
    const retryAfterSec = Math.ceil((windowStart + WINDOW_MS - now) / 1000);
    return { ok: false, retryAfterSec: Math.max(1, retryAfterSec) };
  }
  return { ok: true };
}
