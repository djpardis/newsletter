export interface Env {
  DB: D1Database;
  RESEND_API_KEY: string;
  FROM_EMAIL: string;
  /** Reply-To on campaign mail (Resend `reply_to`). Omit on transactional sends. */
  REPLY_TO?: string;
  BASE_URL: string;
  ADMIN_BEARER_TOKEN: string;
  TURNSTILE_SECRET_KEY?: string;
  /** Resend webhook signing secret (Svix). Begins with whsec_. */
  RESEND_WEBHOOK_SECRET?: string;
  /** Physical/postal line for CAN-SPAM-style footer */
  COMPANY_ADDRESS?: string;
  /** Display name in confirmation subject (default: Newsletter) */
  SITE_NAME?: string;
  /** Confirmation email subject (default: "Confirm your subscription to <SITE_NAME>") */
  CONFIRM_EMAIL_SUBJECT?: string;
  /** Optional prefix prepended to every outbound email subject (e.g. "[Brand]"). */
  SUBJECT_PREFIX?: string;
  /** Title and heading of the page shown after confirming (default: "Confirmed") */
  CONFIRMED_PAGE_HEADING?: string;
  /**
   * Slug of a campaign to send to each subscriber when they confirm. Unset
   * disables the welcome email. Create the campaign with create-campaign.ts.
   */
  WELCOME_CAMPAIGN_SLUG?: string;
  /**
   * Address that receives review emails from /api/campaigns/request-approval.
   * Falls back to REPLY_TO.
   */
  REVIEW_EMAIL?: string;
  /** Optional mailto for List-Unsubscribe (e.g. list-unsubscribe@yourdomain.com) */
  UNSUBSCRIBE_MAILTO?: string;
  /** Allowed origin for CORS (default: mirror request Origin or *) */
  CORS_ORIGIN?: string;
  /**
   * When "true" or "1", reject /api/challenge and /api/subscribe requests whose
   * Origin header is missing or does not match CORS_ORIGIN.
   */
  ENFORCE_ORIGIN?: string;
  /**
   * Leading zero bits required for the invisible SHA-256 proof-of-work
   * challenge served by GET /api/challenge. Unset or "0" disables the challenge.
   */
  CHALLENGE_DIFFICULTY?: string;
  /**
   * Optional HMAC signing secret for /api/challenge. Falls back to a
   * domain-separated key derived from ADMIN_BEARER_TOKEN when unset.
   */
  CHALLENGE_SECRET?: string;
  /**
   * Optional minimum elapsed milliseconds between /api/challenge issuance and
   * /api/subscribe redemption. When set above "0", /api/challenge signs
   * `issued_at` and clients should fetch the challenge on load or focus.
   */
  CHALLENGE_MIN_AGE_MS?: string;
  /**
   * Optional global hourly cap on new pending signups, reactivations, and
   * pending confirmation resends across all IPs. Unset or "0" disables the cap.
   */
  MAX_PENDING_SIGNUPS_PER_HOUR?: string;
  /**
   * Minimum seconds between confirmation emails sent to the same pending
   * address (default: 600). Set to "0" to disable the resend cooldown.
   */
  CONFIRM_RESEND_COOLDOWN_SEC?: string;
  /**
   * Public website URL (no trailing slash). Distinct from `BASE_URL`, which
   * must point at the Worker for confirm/unsubscribe links to resolve.
   * When set, `GET /` on the Worker redirects (301) here, and email footers
   * link here instead of the Worker hostname. Falls back to `BASE_URL`.
   */
  SITE_URL?: string;
  /** Short tagline shown after the sender signature in emails (e.g. "Boring on purpose."). */
  SITE_TAGLINE?: string;
  /** Optional recipient for weekly operator digest. Falls back to NOTIFY_EMAIL when unset. */
  DIGEST_EMAIL?: string;
  /** Optional weekly digest format: "text" (default) or "html" (sends HTML template with text fallback). */
  DIGEST_FORMAT?: string;
  /** Operator email for subscriber notifications and digest fallback. */
  NOTIFY_EMAIL?: string;
  /** Git SHA injected at deploy time via --var DEPLOY_SHA:$(git rev-parse --short HEAD) */
  DEPLOY_SHA?: string;
  /** Cloudflare Rate Limiting binding for /api/subscribe */
  SUBSCRIBE_RATE_LIMITER?: { limit(opts: { key: string }): Promise<{ success: boolean }> };
  /** Cloudflare Queue for async campaign sends */
  SEND_QUEUE?: Queue<SendMessage>;
}

export interface SendMessage {
  campaign_id: string;
  subscriber_id: string;
}

export type SubscriberStatus =
  | "pending"
  | "active"
  | "unsubscribed"
  | "bounced"
  | "complained";

export type CampaignKind = "new_post" | "new_show" | "manual";
