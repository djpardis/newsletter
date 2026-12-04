import type { Env } from "../types.js";
import { listUnsubscribeHeaders } from "./list-unsubscribe.js";

export interface SendEmailInput {
  to: string;
  subject: string;
  html?: string;
  text: string;
  /** Used for List-Unsubscribe on marketing mail; omit or ignored when transactional */
  unsubscribeUrl?: string;
  /** Opt-in / transactional: omit List-Unsubscribe headers */
  transactional?: boolean;
}

export type SendEmailResult =
  | { ok: true; id: string }
  | { ok: false; error: string };

function isLocalBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    return ["localhost", "127.0.0.1"].includes(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

export function formatSubject(subject: string, prefix?: string): string {
  const cleanPrefix = prefix?.trim();
  if (!cleanPrefix) return subject;
  const cleanSubject = subject.trim();
  if (
    cleanSubject.toLowerCase().startsWith(cleanPrefix.toLowerCase()) &&
    (cleanSubject.length === cleanPrefix.length || /^\s/.test(cleanSubject.slice(cleanPrefix.length)))
  ) {
    return cleanSubject;
  }
  return `${cleanPrefix} ${cleanSubject}`;
}

export async function sendEmail(
  env: Env,
  input: SendEmailInput,
): Promise<SendEmailResult> {
  const subject = formatSubject(input.subject, env.SUBJECT_PREFIX);
  const payload: Record<string, unknown> = {
    from: env.FROM_EMAIL,
    to: [input.to],
    subject,
    text: input.text,
  };
  if (input.html) payload.html = input.html;
  if (!input.transactional && env.REPLY_TO?.includes("@")) {
    payload.reply_to = env.REPLY_TO;
  }
  if (!input.transactional && input.unsubscribeUrl) {
    payload.headers = listUnsubscribeHeaders(env, input.unsubscribeUrl);
  }

  if (!env.RESEND_API_KEY) {
    if (isLocalBaseUrl(env.BASE_URL)) {
      console.log("Email not sent because RESEND_API_KEY is not set. Local preview:", {
        to: input.to,
        subject,
        text: input.text,
      });
      return { ok: true, id: "local-preview" };
    }
    console.error("Email not sent because RESEND_API_KEY is not set");
    return { ok: false, error: "resend_not_configured" };
  }

  let res: Response;
  try {
    res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.RESEND_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "network_error" };
  }
  const json = (await res.json().catch(() => ({}))) as {
    id?: string;
    message?: string;
    error?: string;
  };
  if (!res.ok) {
    const err = json.message ?? json.error ?? res.statusText;
    return { ok: false, error: String(err) };
  }
  if (!json.id) return { ok: false, error: "missing_id" };
  return { ok: true, id: json.id };
}
