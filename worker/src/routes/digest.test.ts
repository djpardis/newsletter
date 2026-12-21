import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../types.js";
import { sqliteD1 } from "../test/sqlite-d1.js";
import { handleWeeklyDigestTestSend } from "./digest.js";

function env(d1: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    ADMIN_BEARER_TOKEN: "secret",
    BASE_URL: "https://newsletter.example.com",
    DB: d1,
    DIGEST_EMAIL: "digest@example.com",
    FROM_EMAIL: "Newsletter <newsletter@example.com>",
    RESEND_API_KEY: "resend",
    SITE_NAME: "Example Newsletter",
    ...overrides,
  } as Env;
}

function request(token = "secret", body?: string): Request {
  return new Request("https://newsletter.example.com/api/admin/weekly-digest/test-send", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body,
  });
}

describe("handleWeeklyDigestTestSend", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ id: "email-1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rejects unauthorized requests", async () => {
    const { d1 } = sqliteD1();
    const res = await handleWeeklyDigestTestSend(request("wrong"), env(d1));

    expect(res.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends the plain-text digest by default", async () => {
    const { d1 } = sqliteD1();
    const res = await handleWeeklyDigestTestSend(request(), env(d1));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, format: "text" });
    expect(fetch).toHaveBeenCalledOnce();
    const payload = JSON.parse(
      (fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body as string,
    );
    expect(payload.to).toEqual(["digest@example.com"]);
    expect(payload.subject).toMatch(/^Example Newsletter weekly: /);
    expect(payload.html).toBeUndefined();
  });

  it("allows an optional format override to preview the HTML template", async () => {
    const { d1 } = sqliteD1();
    const res = await handleWeeklyDigestTestSend(
      request("secret", JSON.stringify({ format: "html" })),
      env(d1),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, format: "html" });
    const payload = JSON.parse(
      (fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body as string,
    );
    expect(payload.html).toContain("<!DOCTYPE html>");
    expect(payload.text).toBeTruthy();
  });

  it("returns a clear error when no recipient is configured", async () => {
    const { d1 } = sqliteD1();
    const res = await handleWeeklyDigestTestSend(
      request(),
      env(d1, { DIGEST_EMAIL: undefined, NOTIFY_EMAIL: undefined }),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      ok: false,
      reason: "recipient_not_configured",
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});
