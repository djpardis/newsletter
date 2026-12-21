import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../types.js";
import { sqliteD1 } from "../test/sqlite-d1.js";
import {
  collectWeeklyDigest,
  computeWeeklyDigest,
  renderWeeklyDigestHtml,
  renderWeeklyDigestSubject,
  renderWeeklyDigestText,
  sendWeeklyDigest,
  shouldSendWeeklyDigest,
} from "./weekly-digest.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

function makeEnv(d1: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    BASE_URL: "https://newsletter.example.com",
    DB: d1,
    FROM_EMAIL: "Newsletter <newsletter@example.com>",
    RESEND_API_KEY: "resend",
    SITE_NAME: "Example Newsletter",
    ...overrides,
  } as Env;
}

function insertSubscriber(
  db: ReturnType<typeof sqliteD1>["db"],
  opts: {
    id: string;
    email: string;
    status: string;
    createdAt: number;
    confirmedAt?: number | null;
    source?: string | null;
  },
): void {
  db.prepare(
    `INSERT INTO subscribers
       (id, email, status, created_at, confirmed_at, source)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.id,
    opts.email,
    opts.status,
    opts.createdAt,
    opts.confirmedAt ?? null,
    opts.source ?? null,
  );
}

function insertAudit(
  db: ReturnType<typeof sqliteD1>["db"],
  opts: {
    id: string;
    subscriberId: string | null;
    eventType: string;
    createdAt: number;
  },
): void {
  db.prepare(
    `INSERT INTO events_audit (id, subscriber_id, event_type, payload_json, created_at)
     VALUES (?, ?, ?, NULL, ?)`,
  ).run(opts.id, opts.subscriberId, opts.eventType, opts.createdAt);
}

function insertCampaign(
  db: ReturnType<typeof sqliteD1>["db"],
  opts: {
    id: string;
    slug: string;
    subject: string;
    sentAt: number;
  },
): void {
  db.prepare(
    `INSERT INTO campaigns
       (id, slug, subject, kind, html_body, text_body, created_at, sent_at)
     VALUES (?, ?, ?, 'manual', '<p>Hi</p>', 'Hi', ?, ?)`,
  ).run(opts.id, opts.slug, opts.subject, opts.sentAt, opts.sentAt);
}

function insertDelivery(
  db: ReturnType<typeof sqliteD1>["db"],
  opts: {
    id: string;
    campaignId: string;
    subscriberId: string;
    status: string;
    sentAt: number;
  },
): void {
  db.prepare(
    `INSERT INTO deliveries
       (id, campaign_id, subscriber_id, status, sent_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(opts.id, opts.campaignId, opts.subscriberId, opts.status, opts.sentAt);
}

describe("weekly digest", () => {
  const monday = Date.UTC(2026, 4, 11, 12);
  const tuesday = Date.UTC(2026, 4, 12, 12);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("only gates scheduled sends to Mondays in UTC", () => {
    expect(shouldSendWeeklyDigest(monday)).toBe(true);
    expect(shouldSendWeeklyDigest(tuesday)).toBe(false);
  });

  it("sends a 2-line heartbeat on completely quiet weeks", async () => {
    const { d1, db } = sqliteD1();
    insertSubscriber(db, {
      id: "sub-old",
      email: "existing@example.com",
      status: "active",
      createdAt: monday - 40 * DAY_MS,
      confirmedAt: monday - 20 * DAY_MS,
      source: "homepage",
    });
    insertAudit(db, {
      id: "aud-old-confirm",
      subscriberId: "sub-old",
      eventType: "subscriber_confirmed",
      createdAt: monday - 20 * DAY_MS,
    });
    insertCampaign(db, {
      id: "camp-old",
      slug: "previous-issue",
      subject: "Previous issue",
      sentAt: monday - 14 * DAY_MS,
    });
    insertDelivery(db, {
      id: "del-old",
      campaignId: "camp-old",
      subscriberId: "sub-old",
      status: "sent",
      sentAt: monday - 14 * DAY_MS,
    });

    const env = makeEnv(d1);
    const summary = await collectWeeklyDigest(env, monday);
    const stats = computeWeeklyDigest(summary);
    const subject = renderWeeklyDigestSubject(env, summary);
    const text = renderWeeklyDigestText(env, summary);
    const html = renderWeeklyDigestHtml(env, summary);

    expect(stats.isQuiet).toBe(true);
    expect(subject).toBe("Example Newsletter weekly: quiet week, 1 active (May 4 - May 11)");
    expect(text.split("\n")).toHaveLength(2);
    expect(text).toContain("No list activity, campaigns, or issues for Example Newsletter");
    expect(text).toContain('Active: 1 (30d +1). Last issue: "Previous issue" (Apr 27, 2026, 1 sent).');
    expect(html).toContain("No list activity, campaigns, or issues for Example Newsletter");
    expect(html).toContain("Previous issue");
  });

  it("separates confirmed signups from pending and computes net active change accurately", async () => {
    const { d1, db } = sqliteD1();

    // New confirmed subscriber
    insertSubscriber(db, {
      id: "sub-new",
      email: "new@example.com",
      status: "active",
      createdAt: monday - 3 * DAY_MS,
      confirmedAt: monday - 3 * DAY_MS + HOUR_MS,
      source: "homepage",
    });
    insertAudit(db, {
      id: "aud-new-confirm",
      subscriberId: "sub-new",
      eventType: "subscriber_confirmed",
      createdAt: monday - 3 * DAY_MS + HOUR_MS,
    });

    // Duplicate canonical Gmail addresses confirmed this week
    insertSubscriber(db, {
      id: "sub-gm1",
      email: "sample.user+test@gmail.com",
      status: "active",
      createdAt: monday - 2 * DAY_MS,
      confirmedAt: monday - 2 * DAY_MS,
      source: "homepage",
    });
    insertAudit(db, {
      id: "aud-gm1",
      subscriberId: "sub-gm1",
      eventType: "subscriber_confirmed",
      createdAt: monday - 2 * DAY_MS,
    });
    insertSubscriber(db, {
      id: "sub-gm2",
      email: "sampleuser@gmail.com",
      status: "active",
      createdAt: monday - 4 * DAY_MS,
      confirmedAt: monday - 4 * DAY_MS,
      source: "homepage",
    });
    insertAudit(db, {
      id: "aud-gm2",
      subscriberId: "sub-gm2",
      eventType: "subscriber_confirmed",
      createdAt: monday - 4 * DAY_MS,
    });

    // Reactivated subscriber who confirmed this week
    insertSubscriber(db, {
      id: "sub-react",
      email: "returning@example.com",
      status: "active",
      createdAt: monday - 60 * DAY_MS,
      confirmedAt: monday - 1 * DAY_MS,
      source: "footer",
    });
    insertAudit(db, {
      id: "aud-react-req",
      subscriberId: "sub-react",
      eventType: "subscribe_reactivated",
      createdAt: monday - 1 * DAY_MS - HOUR_MS,
    });
    insertAudit(db, {
      id: "aud-react-confirm",
      subscriberId: "sub-react",
      eventType: "subscriber_confirmed",
      createdAt: monday - 1 * DAY_MS,
    });

    // Pending under 48h (must NOT count in net active change)
    insertSubscriber(db, {
      id: "sub-pend-recent",
      email: "recent-pending@example.com",
      status: "pending",
      createdAt: monday - 10 * HOUR_MS,
      source: "article",
    });

    // Pending over 48h (goes into Needs attention, NOT net active change)
    insertSubscriber(db, {
      id: "sub-pend-old",
      email: "stale-pending@example.com",
      status: "pending",
      createdAt: monday - 3 * DAY_MS,
      source: "homepage",
    });

    // Unsubscribed this week
    insertSubscriber(db, {
      id: "sub-unsub",
      email: "left@example.com",
      status: "unsubscribed",
      createdAt: monday - 45 * DAY_MS,
      source: "homepage",
    });
    insertAudit(db, {
      id: "aud-unsub",
      subscriberId: "sub-unsub",
      eventType: "subscriber_unsubscribed",
      createdAt: monday - 5 * DAY_MS,
    });

    // Bounced this week
    insertSubscriber(db, {
      id: "sub-bounce",
      email: "bounce@example.com",
      status: "bounced",
      createdAt: monday - 45 * DAY_MS,
    });
    insertAudit(db, {
      id: "aud-bounce",
      subscriberId: "sub-bounce",
      eventType: "webhook_bounced",
      createdAt: monday - 6 * DAY_MS,
    });

    // Confirmed 15 days ago (counts in 30d delta, not 7d)
    insertSubscriber(db, {
      id: "sub-30d",
      email: "earlier@example.com",
      status: "active",
      createdAt: monday - 15 * DAY_MS,
      confirmedAt: monday - 15 * DAY_MS,
      source: "homepage",
    });
    insertAudit(db, {
      id: "aud-30d",
      subscriberId: "sub-30d",
      eventType: "subscriber_confirmed",
      createdAt: monday - 15 * DAY_MS,
    });

    // Campaign sent this week
    insertCampaign(db, {
      id: "camp-1",
      slug: "weekly-update",
      subject: "Weekly update",
      sentAt: monday - 2 * DAY_MS,
    });
    insertDelivery(db, {
      id: "del-1",
      campaignId: "camp-1",
      subscriberId: "sub-new",
      status: "sent",
      sentAt: monday - 2 * DAY_MS,
    });
    insertDelivery(db, {
      id: "del-2",
      campaignId: "camp-1",
      subscriberId: "sub-bounce",
      status: "failed",
      sentAt: monday - 2 * DAY_MS,
    });

    const env = makeEnv(d1);
    const summary = await collectWeeklyDigest(env, monday);
    const stats = computeWeeklyDigest(summary);
    const subject = renderWeeklyDigestSubject(env, summary);
    const text = renderWeeklyDigestText(env, summary);

    // 2 unique new confirmed + 1 reactivated confirmed - 1 unsub - 1 bounce = +1 net
    expect(stats.netActiveChange).toBe(1);
    // 30d: 5 confirmed - 2 removed = +3
    expect(summary.thirtyDayDelta).toBe(3);
    expect(stats.isQuiet).toBe(false);
    expect(subject).toBe("Example Newsletter weekly: +1 net, 5 active, 2 to review (May 4 - May 11)");

    const attentionIdx = text.indexOf("Needs attention");
    const confirmedIdx = text.indexOf("Confirmed this week");
    const pendingIdx = text.indexOf("Pending confirmations (under 48 hours)");
    expect(attentionIdx).toBeGreaterThan(-1);
    expect(attentionIdx).toBeLessThan(confirmedIdx);
    expect(confirmedIdx).toBeLessThan(pendingIdx);

    expect(text).toContain("Active: 5 (+1 this week, +3 in 30d)");
    expect(text).toContain("This week: 2 confirmed, 1 reactivated, 1 unsubscribed, 1 bounced, 2 pending.");
    expect(text).toContain('Last issue: "Weekly update" (May 9, 2026, 1 sent, 1 failed).');
    expect(text).toContain("stale-pending@example.com (homepage, 3d)");
    expect(text).toContain("recent-pending@example.com (article, 10h)");
    expect(text).toContain("new@example.com (new, homepage");
    expect(text).toContain("sampleuser@gmail.com (new, homepage");
    expect(text).not.toContain("sample.user+test@gmail.com");
    expect(text).toContain("returning@example.com (reactivated, footer");
    expect(text).toContain("left@example.com");
    expect(text).toContain("bounce@example.com");
    expect(text).toContain("Weekly update (weekly-update) - 1 sent, 1 failed");
    expect(text).not.toContain("Complaints");
    expect(text).not.toContain("- None");
  });

  it("hides empty sections and keeps plain text as the default format", async () => {
    const { d1, db } = sqliteD1();
    insertSubscriber(db, {
      id: "sub-only-pending",
      email: "wait@example.com",
      status: "pending",
      createdAt: monday - 4 * HOUR_MS,
      source: "footer",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ id: "email-1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const env = makeEnv(d1, {
      DIGEST_EMAIL: "digest@example.com",
      NOTIFY_EMAIL: "notify@example.com",
    });
    const result = await sendWeeklyDigest(env, monday);

    expect(result).toEqual({ sent: true, format: "text" });
    const payload = JSON.parse(
      (fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body as string,
    );
    expect(payload.to).toEqual(["digest@example.com"]);
    expect(payload.html).toBeUndefined();
    expect(payload.text).toContain("Pending confirmations (under 48 hours)");
    expect(payload.text).toContain("wait@example.com (footer, 4h)");
    expect(payload.text).not.toContain("Needs attention");
    expect(payload.text).not.toContain("Confirmed this week");
    expect(payload.text).not.toContain("Unsubscribes");
    expect(payload.text).not.toContain("Campaigns this week");
  });

  it("sends the optional HTML template with escaped values when DIGEST_FORMAT is html", async () => {
    const { d1, db } = sqliteD1();
    insertSubscriber(db, {
      id: "sub-1",
      email: "reader@example.com",
      status: "active",
      createdAt: monday - DAY_MS,
      confirmedAt: monday - DAY_MS,
      source: "<script>alert(1)</script>",
    });
    insertAudit(db, {
      id: "aud-1",
      subscriberId: "sub-1",
      eventType: "subscriber_confirmed",
      createdAt: monday - DAY_MS,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ id: "email-2" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const env = makeEnv(d1, {
      DIGEST_EMAIL: "digest@example.com",
      DIGEST_FORMAT: "html",
      SITE_NAME: "A & B <News>",
    });
    const result = await sendWeeklyDigest(env, monday);

    expect(result).toEqual({ sent: true, format: "html" });
    const payload = JSON.parse(
      (fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body as string,
    );
    expect(payload.html).toContain("A &amp; B &lt;News&gt;");
    expect(payload.html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(payload.html).not.toContain("<script>alert(1)</script>");
    expect(payload.html).toContain("reader@example.com");
    expect(payload.text).toContain("reader@example.com");
  });

  it("does not send when no digest recipient is configured", async () => {
    const { d1 } = sqliteD1();
    vi.stubGlobal("fetch", vi.fn());
    const result = await sendWeeklyDigest(makeEnv(d1), monday);

    expect(result).toEqual({
      sent: false,
      reason: "recipient_not_configured",
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});
