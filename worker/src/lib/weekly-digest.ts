import type { Env, SubscriberStatus } from "../types.js";
import { sendEmail } from "./resend.js";
import { escapeHtml } from "./templates.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const MONTH_MS = 30 * DAY_MS;
const OLD_PENDING_MS = 48 * 60 * 60 * 1000;
const MAX_LIST_ITEMS = 25;

export type DigestFormat = "text" | "html";

export interface DigestSubscriberEvent {
  email: string;
  created_at: number;
  source?: string | null;
  status?: string | null;
  reactivated?: number | boolean;
}

type StatusTotal = {
  status: SubscriberStatus;
  count: number;
};

export interface DigestCampaignSummary {
  id: string;
  slug: string;
  subject: string;
  sent_at: number;
  sent: number;
  failed: number;
}

export interface DigestSourceSummary {
  source: string;
  confirmed: number;
  pending: number;
}

export interface WeeklyDigestSummary {
  start: number;
  end: number;
  confirmedSubscribers: DigestSubscriberEvent[];
  recentPendingSubscribers: DigestSubscriberEvent[];
  oldPendingSubscribers: DigestSubscriberEvent[];
  unsubscribes: DigestSubscriberEvent[];
  bounces: DigestSubscriberEvent[];
  complaints: DigestSubscriberEvent[];
  statusTotals: StatusTotal[];
  thirtyDayDelta: number;
  campaigns: DigestCampaignSummary[];
  lastCampaign: DigestCampaignSummary | null;
  sources: DigestSourceSummary[];
}

export interface WeeklyDigestComputed {
  isQuiet: boolean;
  activeTotal: number;
  pendingTotal: number;
  unsubscribedTotal: number;
  bouncedTotal: number;
  complainedTotal: number;
  newConfirmed: DigestSubscriberEvent[];
  reactivatedConfirmed: DigestSubscriberEvent[];
  unsubscribes: DigestSubscriberEvent[];
  bounces: DigestSubscriberEvent[];
  complaints: DigestSubscriberEvent[];
  recentPending: DigestSubscriberEvent[];
  oldPending: DigestSubscriberEvent[];
  netActiveChange: number;
  attentionItems: string[];
  attentionCount: number;
}

function digestRecipient(env: Env): string | null {
  return env.DIGEST_EMAIL ?? env.NOTIFY_EMAIL ?? null;
}

export function resolveDigestFormat(env: Env, override?: string): DigestFormat {
  const raw = (override ?? env.DIGEST_FORMAT ?? "text").trim().toLowerCase();
  return raw === "html" ? "html" : "text";
}

export function shouldSendWeeklyDigest(now: number = Date.now()): boolean {
  return new Date(now).getUTCDay() === 1;
}

function formatDate(ts: number): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(ts));
}

function formatShortDate(ts: number): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(ts));
}

function formatDateTime(ts: number): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
    timeZoneName: "short",
  }).format(new Date(ts));
}

function formatAge(createdAt: number, now: number): string {
  const elapsedMs = Math.max(0, now - createdAt);
  const hours = Math.floor(elapsedMs / (60 * 60 * 1000));
  if (hours < 1) return "<1h";
  if (hours < 48) return `${hours}h`;
  const days = Math.floor(elapsedMs / DAY_MS);
  return `${days}d`;
}

function formatSigned(n: number): string {
  if (n > 0) return `+${n}`;
  return String(n);
}

function plural(n: number, singular: string, pluralWord: string = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : pluralWord}`;
}

function canonicalEmail(email: string): string {
  const lower = email.toLowerCase().trim();
  const [local, domain] = lower.split("@");
  if (!local || !domain) return lower;
  if (domain === "gmail.com" || domain === "googlemail.com") {
    return `${local.split("+")[0].replace(/\./g, "")}@${domain}`;
  }
  return lower;
}

function dedupeByCanonicalEmail(rows: DigestSubscriberEvent[]): DigestSubscriberEvent[] {
  const latestByEmail = new Map<string, DigestSubscriberEvent>();
  for (const row of rows) {
    const key = canonicalEmail(row.email);
    const existing = latestByEmail.get(key);
    if (!existing || row.created_at > existing.created_at) {
      latestByEmail.set(key, row);
    }
  }
  return [...latestByEmail.values()].sort((a, b) => b.created_at - a.created_at);
}

function digestEmail(email: string): string {
  return canonicalEmail(email);
}

function countStatus(summary: WeeklyDigestSummary, status: SubscriberStatus): number {
  return summary.statusTotals.find((row) => row.status === status)?.count ?? 0;
}

function normalizeCampaign(row: DigestCampaignSummary): DigestCampaignSummary {
  return {
    ...row,
    sent: row.sent ?? 0,
    failed: row.failed ?? 0,
  };
}

function summarizeLastIssue(campaign: DigestCampaignSummary | null): string {
  if (!campaign) return "Last issue: none sent yet.";
  const delivery =
    campaign.failed > 0
      ? `${campaign.sent} sent, ${campaign.failed} failed`
      : `${campaign.sent} sent`;
  return `Last issue: "${campaign.subject}" (${formatDate(campaign.sent_at)}, ${delivery}).`;
}

function listTextSection<T>(
  title: string,
  rows: T[],
  render: (row: T) => string,
): string[] {
  const lines = [title];
  lines.push(...rows.slice(0, MAX_LIST_ITEMS).map((row) => `- ${render(row)}`));
  if (rows.length > MAX_LIST_ITEMS) {
    lines.push(`- ...and ${rows.length - MAX_LIST_ITEMS} more`);
  }
  return lines;
}

async function all<T>(db: D1Database, sql: string, ...args: unknown[]): Promise<T[]> {
  const result = await db.prepare(sql).bind(...args).all<T>();
  return result.results ?? [];
}

async function first<T>(db: D1Database, sql: string, ...args: unknown[]): Promise<T | null> {
  return db.prepare(sql).bind(...args).first<T>();
}

export async function collectWeeklyDigest(
  env: Env,
  now: number = Date.now(),
): Promise<WeeklyDigestSummary> {
  const end = now;
  const start = now - WEEK_MS;
  const monthStart = now - MONTH_MS;
  const oldPendingCutoff = now - OLD_PENDING_MS;

  const [
    confirmedSubscribers,
    recentPendingSubscribers,
    oldPendingSubscribers,
    unsubscribes,
    bounces,
    complaints,
    statusTotals,
    thirtyDayCounts,
    campaigns,
    lastCampaign,
    sources,
  ] = await Promise.all([
    all<DigestSubscriberEvent>(
      env.DB,
      `SELECT
         s.email,
         e.created_at,
         s.source,
         s.status,
         EXISTS (
           SELECT 1
           FROM events_audit r
           WHERE r.subscriber_id = e.subscriber_id
             AND r.event_type = 'subscribe_reactivated'
             AND r.created_at <= e.created_at
         ) as reactivated
       FROM events_audit e
       JOIN subscribers s ON s.id = e.subscriber_id
       WHERE e.event_type = 'subscriber_confirmed'
         AND e.created_at >= ? AND e.created_at < ?
       ORDER BY e.created_at DESC`,
      start,
      end,
    ),
    all<DigestSubscriberEvent>(
      env.DB,
      `SELECT email, created_at, source, status
       FROM subscribers
       WHERE status = 'pending'
         AND created_at >= ? AND created_at < ?
       ORDER BY created_at DESC`,
      oldPendingCutoff,
      end,
    ),
    all<DigestSubscriberEvent>(
      env.DB,
      `SELECT email, created_at, source, status
       FROM subscribers
       WHERE status = 'pending'
         AND created_at < ?
       ORDER BY created_at ASC`,
      oldPendingCutoff,
    ),
    all<DigestSubscriberEvent>(
      env.DB,
      `SELECT s.email, e.created_at, s.source, s.status
       FROM events_audit e
       JOIN subscribers s ON s.id = e.subscriber_id
       WHERE e.event_type = 'subscriber_unsubscribed'
         AND e.created_at >= ? AND e.created_at < ?
       ORDER BY e.created_at DESC`,
      start,
      end,
    ),
    all<DigestSubscriberEvent>(
      env.DB,
      `SELECT s.email, e.created_at, s.source, s.status
       FROM events_audit e
       JOIN subscribers s ON s.id = e.subscriber_id
       WHERE e.event_type = 'webhook_bounced'
         AND e.created_at >= ? AND e.created_at < ?
       ORDER BY e.created_at DESC`,
      start,
      end,
    ),
    all<DigestSubscriberEvent>(
      env.DB,
      `SELECT s.email, e.created_at, s.source, s.status
       FROM events_audit e
       JOIN subscribers s ON s.id = e.subscriber_id
       WHERE e.event_type = 'webhook_complained'
         AND e.created_at >= ? AND e.created_at < ?
       ORDER BY e.created_at DESC`,
      start,
      end,
    ),
    all<StatusTotal>(
      env.DB,
      `SELECT status, COUNT(*) as count
       FROM subscribers
       GROUP BY status
       ORDER BY status`,
    ),
    first<{ confirmed: number; removed: number }>(
      env.DB,
      `SELECT
         COUNT(DISTINCT CASE WHEN event_type = 'subscriber_confirmed' THEN subscriber_id END) as confirmed,
         COUNT(DISTINCT CASE WHEN event_type IN ('subscriber_unsubscribed', 'webhook_bounced', 'webhook_complained') THEN subscriber_id END) as removed
       FROM events_audit
       WHERE created_at >= ? AND created_at < ?
         AND subscriber_id IS NOT NULL`,
      monthStart,
      end,
    ),
    all<DigestCampaignSummary>(
      env.DB,
      `SELECT
         c.id,
         c.slug,
         c.subject,
         c.sent_at,
         SUM(CASE WHEN d.status = 'sent' THEN 1 ELSE 0 END) as sent,
         SUM(CASE WHEN d.status = 'failed' THEN 1 ELSE 0 END) as failed
       FROM campaigns c
       LEFT JOIN deliveries d ON d.campaign_id = c.id
       WHERE c.sent_at >= ? AND c.sent_at < ?
       GROUP BY c.id, c.slug, c.subject, c.sent_at
       ORDER BY c.sent_at DESC`,
      start,
      end,
    ),
    first<DigestCampaignSummary>(
      env.DB,
      `SELECT
         c.id,
         c.slug,
         c.subject,
         c.sent_at,
         SUM(CASE WHEN d.status = 'sent' THEN 1 ELSE 0 END) as sent,
         SUM(CASE WHEN d.status = 'failed' THEN 1 ELSE 0 END) as failed
       FROM campaigns c
       LEFT JOIN deliveries d ON d.campaign_id = c.id
       WHERE c.sent_at IS NOT NULL
       GROUP BY c.id, c.slug, c.subject, c.sent_at
       ORDER BY c.sent_at DESC
       LIMIT 1`,
    ),
    all<DigestSourceSummary>(
      env.DB,
      `SELECT
         COALESCE(NULLIF(source, ''), 'unknown') as source,
         SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as confirmed,
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending
       FROM subscribers
       WHERE (created_at >= ? AND created_at < ?)
          OR (confirmed_at >= ? AND confirmed_at < ?)
       GROUP BY COALESCE(NULLIF(source, ''), 'unknown')
       HAVING confirmed > 0 OR pending > 0
       ORDER BY (confirmed + pending) DESC, source ASC
       LIMIT 10`,
      start,
      end,
      start,
      end,
    ),
  ]);

  return {
    start,
    end,
    confirmedSubscribers,
    recentPendingSubscribers,
    oldPendingSubscribers,
    unsubscribes,
    bounces,
    complaints,
    statusTotals,
    thirtyDayDelta: (thirtyDayCounts?.confirmed ?? 0) - (thirtyDayCounts?.removed ?? 0),
    campaigns: campaigns.map(normalizeCampaign),
    lastCampaign: lastCampaign ? normalizeCampaign(lastCampaign) : null,
    sources: sources.map((row) => ({
      source: row.source,
      confirmed: row.confirmed ?? 0,
      pending: row.pending ?? 0,
    })),
  };
}

export function computeWeeklyDigest(summary: WeeklyDigestSummary): WeeklyDigestComputed {
  const uniqueConfirmed = dedupeByCanonicalEmail(summary.confirmedSubscribers);
  const newConfirmed = uniqueConfirmed.filter((row) => !row.reactivated);
  const reactivatedConfirmed = uniqueConfirmed.filter((row) => Boolean(row.reactivated));
  const unsubscribes = dedupeByCanonicalEmail(summary.unsubscribes);
  const bounces = dedupeByCanonicalEmail(summary.bounces);
  const complaints = dedupeByCanonicalEmail(summary.complaints);
  const recentPending = [...summary.recentPendingSubscribers].sort(
    (a, b) => b.created_at - a.created_at,
  );
  const oldPending = [...summary.oldPendingSubscribers].sort(
    (a, b) => a.created_at - b.created_at,
  );

  const attentionItems: string[] = [];
  if (oldPending.length > 0) {
    attentionItems.push(
      `${plural(oldPending.length, "pending confirmation")} older than 48 hours`,
    );
  }
  if (bounces.length > 0) {
    attentionItems.push(`${plural(bounces.length, "bounce event")} this week`);
  }
  if (complaints.length > 0) {
    attentionItems.push(`${plural(complaints.length, "complaint event")} this week`);
  }

  const netActiveChange =
    newConfirmed.length +
    reactivatedConfirmed.length -
    unsubscribes.length -
    bounces.length -
    complaints.length;

  const isQuiet =
    newConfirmed.length === 0 &&
    reactivatedConfirmed.length === 0 &&
    unsubscribes.length === 0 &&
    bounces.length === 0 &&
    complaints.length === 0 &&
    recentPending.length === 0 &&
    oldPending.length === 0 &&
    summary.campaigns.length === 0;

  return {
    isQuiet,
    activeTotal: countStatus(summary, "active"),
    pendingTotal: countStatus(summary, "pending"),
    unsubscribedTotal: countStatus(summary, "unsubscribed"),
    bouncedTotal: countStatus(summary, "bounced"),
    complainedTotal: countStatus(summary, "complained"),
    newConfirmed,
    reactivatedConfirmed,
    unsubscribes,
    bounces,
    complaints,
    recentPending,
    oldPending,
    netActiveChange,
    attentionItems,
    attentionCount: oldPending.length + bounces.length + complaints.length,
  };
}

function activitySummaryLine(stats: WeeklyDigestComputed): string {
  const parts: string[] = [];
  if (stats.newConfirmed.length > 0) parts.push(`${stats.newConfirmed.length} confirmed`);
  if (stats.reactivatedConfirmed.length > 0) {
    parts.push(`${stats.reactivatedConfirmed.length} reactivated`);
  }
  if (stats.unsubscribes.length > 0) parts.push(`${stats.unsubscribes.length} unsubscribed`);
  if (stats.bounces.length > 0) parts.push(`${stats.bounces.length} bounced`);
  if (stats.complaints.length > 0) parts.push(`${stats.complaints.length} complained`);
  const pendingCount = stats.recentPending.length + stats.oldPending.length;
  if (pendingCount > 0) parts.push(`${pendingCount} pending`);
  if (parts.length === 0) return "This week: no subscriber changes.";
  return `This week: ${parts.join(", ")}.`;
}

export function renderWeeklyDigestSubject(
  env: Env,
  summary: WeeklyDigestSummary,
): string {
  const brand = env.SITE_NAME ?? "Newsletter";
  const stats = computeWeeklyDigest(summary);
  const range = `${formatShortDate(summary.start)} - ${formatShortDate(summary.end)}`;
  if (stats.isQuiet) {
    return `${brand} weekly: quiet week, ${stats.activeTotal} active (${range})`;
  }
  const bits = [
    `${formatSigned(stats.netActiveChange)} net`,
    `${stats.activeTotal} active`,
  ];
  if (stats.attentionCount > 0) bits.push(`${stats.attentionCount} to review`);
  return `${brand} weekly: ${bits.join(", ")} (${range})`;
}

export function renderWeeklyDigestText(
  env: Env,
  summary: WeeklyDigestSummary,
): string {
  const brand = env.SITE_NAME ?? "Newsletter";
  const stats = computeWeeklyDigest(summary);
  const lastIssueLine = summarizeLastIssue(summary.lastCampaign);

  if (stats.isQuiet) {
    return [
      `No list activity, campaigns, or issues for ${brand} from ${formatDate(summary.start)} to ${formatDate(summary.end)}.`,
      `Active: ${stats.activeTotal} (30d ${formatSigned(summary.thirtyDayDelta)}). ${lastIssueLine}`,
    ].join("\n");
  }

  const lines = [
    `${brand} weekly digest (${formatDate(summary.start)} - ${formatDate(summary.end)})`,
    `Active: ${stats.activeTotal} (${formatSigned(stats.netActiveChange)} this week, ${formatSigned(summary.thirtyDayDelta)} in 30d)`,
    activitySummaryLine(stats),
    lastIssueLine,
  ];

  if (stats.attentionItems.length > 0) {
    const attentionLines: string[] = ["", "Needs attention"];
    if (stats.oldPending.length > 0) {
      attentionLines.push(
        ...listTextSection(
          `Pending older than 48 hours (${stats.oldPending.length})`,
          stats.oldPending,
          (row) =>
            `${digestEmail(row.email)} (${row.source || "unknown"}, ${formatAge(row.created_at, summary.end)})`,
        ),
      );
    }
    if (stats.bounces.length > 0) {
      attentionLines.push(
        ...listTextSection(
          `Bounces (${stats.bounces.length})`,
          stats.bounces,
          (row) => `${digestEmail(row.email)} (${formatDateTime(row.created_at)})`,
        ),
      );
    }
    if (stats.complaints.length > 0) {
      attentionLines.push(
        ...listTextSection(
          `Complaints (${stats.complaints.length})`,
          stats.complaints,
          (row) => `${digestEmail(row.email)} (${formatDateTime(row.created_at)})`,
        ),
      );
    }
    lines.push(...attentionLines);
  }

  if (stats.newConfirmed.length > 0 || stats.reactivatedConfirmed.length > 0) {
    const confirmedAll = [...stats.newConfirmed, ...stats.reactivatedConfirmed].sort(
      (a, b) => b.created_at - a.created_at,
    );
    lines.push(
      "",
      ...listTextSection(
        "Confirmed this week",
        confirmedAll,
        (row) => {
          const tag = row.reactivated ? "reactivated" : "new";
          return `${digestEmail(row.email)} (${tag}, ${row.source || "unknown"}, ${formatDateTime(row.created_at)})`;
        },
      ),
    );
  }

  if (stats.recentPending.length > 0) {
    lines.push(
      "",
      ...listTextSection(
        "Pending confirmations (under 48 hours)",
        stats.recentPending,
        (row) =>
          `${digestEmail(row.email)} (${row.source || "unknown"}, ${formatAge(row.created_at, summary.end)})`,
      ),
    );
  }

  if (stats.unsubscribes.length > 0) {
    lines.push(
      "",
      ...listTextSection(
        "Unsubscribes",
        stats.unsubscribes,
        (row) => `${digestEmail(row.email)} (${formatDateTime(row.created_at)})`,
      ),
    );
  }

  if (summary.campaigns.length > 0) {
    lines.push(
      "",
      ...listTextSection(
        "Campaigns this week",
        summary.campaigns,
        (campaign) =>
          `${campaign.subject} (${campaign.slug}) - ${campaign.sent} sent, ${campaign.failed} failed - ${formatDateTime(campaign.sent_at)}`,
      ),
    );
  }

  if (summary.sources.length > 0) {
    lines.push(
      "",
      "Top sources",
      ...summary.sources.map((row) => {
        const total = row.confirmed + row.pending;
        const parts: string[] = [];
        if (row.confirmed > 0) parts.push(`${row.confirmed} confirmed`);
        if (row.pending > 0) parts.push(`${row.pending} pending`);
        return `- ${row.source}: ${total} (${parts.join(", ")})`;
      }),
    );
  }

  const totalParts = [`Active ${stats.activeTotal}`];
  if (stats.pendingTotal > 0) totalParts.push(`Pending ${stats.pendingTotal}`);
  if (stats.unsubscribedTotal > 0) totalParts.push(`Unsubscribed ${stats.unsubscribedTotal}`);
  if (stats.bouncedTotal > 0) totalParts.push(`Bounced ${stats.bouncedTotal}`);
  if (stats.complainedTotal > 0) totalParts.push(`Complained ${stats.complainedTotal}`);
  lines.push("", `Totals: ${totalParts.join(", ")}`);

  return lines.join("\n");
}

function renderHtmlList<T>(
  title: string,
  rows: T[],
  render: (row: T) => string,
  accent: "default" | "warn" = "default",
): string {
  const items = rows
    .slice(0, MAX_LIST_ITEMS)
    .map(
      (row) =>
        `<li style="padding:6px 0;border-top:1px solid #ece8e1;font-size:14px;line-height:1.45;color:#1f2328;">${render(row)}</li>`,
    );
  if (rows.length > MAX_LIST_ITEMS) {
    items.push(
      `<li style="padding:6px 0;border-top:1px solid #ece8e1;font-size:13px;color:#5f6672;">...and ${rows.length - MAX_LIST_ITEMS} more</li>`,
    );
  }
  const headingColor = accent === "warn" ? "#9a3412" : "#18181b";
  return `<div style="margin:22px 0 0;">
    <h2 style="margin:0 0 8px;font-size:13px;line-height:1.3;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:${headingColor};">${escapeHtml(title)}</h2>
    <ul style="margin:0;padding:0;list-style:none;">${items.join("")}</ul>
  </div>`;
}

export function renderWeeklyDigestHtml(
  env: Env,
  summary: WeeklyDigestSummary,
): string {
  const brand = env.SITE_NAME ?? "Newsletter";
  const stats = computeWeeklyDigest(summary);
  const lastIssueLine = summarizeLastIssue(summary.lastCampaign);
  const dateRange = `${formatDate(summary.start)} to ${formatDate(summary.end)}`;

  if (stats.isQuiet) {
    return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px 16px;background:#f7f5f2;color:#18181b;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e1da;padding:24px;">
    <p style="margin:0 0 8px;font-size:15px;line-height:1.5;color:#18181b;">No list activity, campaigns, or issues for ${escapeHtml(brand)} from ${escapeHtml(dateRange)}.</p>
    <p style="margin:0;font-size:14px;line-height:1.5;color:#52525b;">Active: <strong>${stats.activeTotal}</strong> (30d ${escapeHtml(formatSigned(summary.thirtyDayDelta))}). ${escapeHtml(lastIssueLine)}</p>
  </div>
</body>
</html>`;
  }

  const sections: string[] = [];

  if (stats.attentionItems.length > 0) {
    const blocks: string[] = [];
    if (stats.oldPending.length > 0) {
      blocks.push(
        renderHtmlList(
          `Pending older than 48 hours (${stats.oldPending.length})`,
          stats.oldPending,
          (row) =>
            `<strong>${escapeHtml(digestEmail(row.email))}</strong> <span style="color:#52525b;">${escapeHtml(row.source || "unknown")} · ${escapeHtml(formatAge(row.created_at, summary.end))}</span>`,
          "warn",
        ),
      );
    }
    if (stats.bounces.length > 0) {
      blocks.push(
        renderHtmlList(
          `Bounces (${stats.bounces.length})`,
          stats.bounces,
          (row) =>
            `<strong>${escapeHtml(digestEmail(row.email))}</strong> <span style="color:#52525b;">${escapeHtml(formatDateTime(row.created_at))}</span>`,
          "warn",
        ),
      );
    }
    if (stats.complaints.length > 0) {
      blocks.push(
        renderHtmlList(
          `Complaints (${stats.complaints.length})`,
          stats.complaints,
          (row) =>
            `<strong>${escapeHtml(digestEmail(row.email))}</strong> <span style="color:#52525b;">${escapeHtml(formatDateTime(row.created_at))}</span>`,
          "warn",
        ),
      );
    }
    sections.push(
      `<div style="margin:22px 0 0;padding:16px;background:#fff7ed;border:1px solid #fed7aa;">
        <div style="font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#9a3412;">Needs attention</div>
        ${blocks.join("")}
      </div>`,
    );
  }

  if (stats.newConfirmed.length > 0 || stats.reactivatedConfirmed.length > 0) {
    const confirmedAll = [...stats.newConfirmed, ...stats.reactivatedConfirmed].sort(
      (a, b) => b.created_at - a.created_at,
    );
    sections.push(
      renderHtmlList("Confirmed this week", confirmedAll, (row) => {
        const tag = row.reactivated ? "reactivated" : "new";
        return `<strong>${escapeHtml(digestEmail(row.email))}</strong> <span style="color:#52525b;">${tag} · ${escapeHtml(row.source || "unknown")} · ${escapeHtml(formatDateTime(row.created_at))}</span>`;
      }),
    );
  }

  if (stats.recentPending.length > 0) {
    sections.push(
      renderHtmlList(
        "Pending confirmations (under 48 hours)",
        stats.recentPending,
        (row) =>
          `<strong>${escapeHtml(digestEmail(row.email))}</strong> <span style="color:#52525b;">${escapeHtml(row.source || "unknown")} · ${escapeHtml(formatAge(row.created_at, summary.end))}</span>`,
      ),
    );
  }

  if (stats.unsubscribes.length > 0) {
    sections.push(
      renderHtmlList(
        "Unsubscribes",
        stats.unsubscribes,
        (row) =>
          `<strong>${escapeHtml(digestEmail(row.email))}</strong> <span style="color:#52525b;">${escapeHtml(formatDateTime(row.created_at))}</span>`,
      ),
    );
  }

  if (summary.campaigns.length > 0) {
    sections.push(
      renderHtmlList(
        "Campaigns this week",
        summary.campaigns,
        (campaign) =>
          `<strong>${escapeHtml(campaign.subject)}</strong> <span style="color:#52525b;">(${escapeHtml(campaign.slug)}) · ${campaign.sent} sent, ${campaign.failed} failed · ${escapeHtml(formatDateTime(campaign.sent_at))}</span>`,
      ),
    );
  }

  if (summary.sources.length > 0) {
    sections.push(
      renderHtmlList("Top sources", summary.sources, (row) => {
        const total = row.confirmed + row.pending;
        const parts: string[] = [];
        if (row.confirmed > 0) parts.push(`${row.confirmed} confirmed`);
        if (row.pending > 0) parts.push(`${row.pending} pending`);
        return `<strong>${escapeHtml(row.source)}</strong> <span style="color:#52525b;">${total} (${escapeHtml(parts.join(", "))})</span>`;
      }),
    );
  }

  const totalParts = [`Active ${stats.activeTotal}`];
  if (stats.pendingTotal > 0) totalParts.push(`Pending ${stats.pendingTotal}`);
  if (stats.unsubscribedTotal > 0) totalParts.push(`Unsubscribed ${stats.unsubscribedTotal}`);
  if (stats.bouncedTotal > 0) totalParts.push(`Bounced ${stats.bouncedTotal}`);
  if (stats.complainedTotal > 0) totalParts.push(`Complained ${stats.complainedTotal}`);

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px 16px;background:#f7f5f2;color:#18181b;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e1da;padding:28px 24px;">
    <div style="font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#71717a;">${escapeHtml(brand)} · Weekly digest</div>
    <h1 style="margin:6px 0 16px;font-size:20px;line-height:1.3;font-weight:700;color:#18181b;">${escapeHtml(formatDate(summary.start))} - ${escapeHtml(formatDate(summary.end))}</h1>
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;border-top:1px solid #e5e1da;border-bottom:1px solid #e5e1da;">
      <tr>
        <td style="padding:12px 12px 12px 0;vertical-align:top;">
          <div style="font-size:11px;letter-spacing:0.06em;text-transform:uppercase;color:#71717a;">Active</div>
          <div style="font-size:22px;font-weight:700;color:#18181b;">${stats.activeTotal}</div>
        </td>
        <td style="padding:12px;vertical-align:top;">
          <div style="font-size:11px;letter-spacing:0.06em;text-transform:uppercase;color:#71717a;">7d net</div>
          <div style="font-size:22px;font-weight:700;color:#18181b;">${escapeHtml(formatSigned(stats.netActiveChange))}</div>
        </td>
        <td style="padding:12px 0 12px 12px;vertical-align:top;">
          <div style="font-size:11px;letter-spacing:0.06em;text-transform:uppercase;color:#71717a;">30d net</div>
          <div style="font-size:22px;font-weight:700;color:#18181b;">${escapeHtml(formatSigned(summary.thirtyDayDelta))}</div>
        </td>
      </tr>
    </table>
    <p style="margin:14px 0 4px;font-size:14px;line-height:1.5;color:#27272a;">${escapeHtml(activitySummaryLine(stats))}</p>
    <p style="margin:0;font-size:13px;line-height:1.5;color:#52525b;">${escapeHtml(lastIssueLine)}</p>
    ${sections.join("\n")}
    <p style="margin:24px 0 0;padding-top:14px;border-top:1px solid #e5e1da;font-size:12px;line-height:1.5;color:#71717a;">Totals: ${escapeHtml(totalParts.join(", "))}</p>
  </div>
</body>
</html>`;
}

export async function sendWeeklyDigest(
  env: Env,
  now: number = Date.now(),
  options: { format?: DigestFormat } = {},
): Promise<{ sent: boolean; reason?: string; format?: DigestFormat }> {
  const to = digestRecipient(env);
  if (!to) return { sent: false, reason: "recipient_not_configured" };

  const format = resolveDigestFormat(env, options.format);
  const summary = await collectWeeklyDigest(env, now);
  const text = renderWeeklyDigestText(env, summary);
  const html = format === "html" ? renderWeeklyDigestHtml(env, summary) : undefined;
  const result = await sendEmail(env, {
    to,
    subject: renderWeeklyDigestSubject(env, summary),
    text,
    html,
    transactional: true,
  });

  if (!result.ok) return { sent: false, reason: result.error };
  return { sent: true, format };
}
