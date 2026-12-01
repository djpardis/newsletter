import type { Env, SendMessage } from "./types.js";
import { handleSendQueue } from "./routes/queue-consumer.js";
import { withCors } from "./lib/cors.js";
import { runCleanup } from "./lib/cleanup.js";
import { handleAdminDelete } from "./routes/admin.js";
import { handleChallenge } from "./routes/challenge.js";
import { handleSubscribe } from "./routes/subscribe.js";
import { handleConfirm } from "./routes/confirm.js";
import { handleUnsubscribe } from "./routes/unsubscribe.js";
import { handleCampaignSend, handleCampaignTestSend } from "./routes/campaigns.js";
import { handleApprovePage, handleApproveSend, handleRequestApproval } from "./routes/approval.js";
import { handleResendWebhook } from "./routes/webhooks.js";
import { health } from "./routes/health.js";
import { sendWeeklyDigest, shouldSendWeeklyDigest } from "./lib/weekly-digest.js";
import { handleWeeklyDigestTestSend } from "./routes/digest.js";

const REQUIRED_CONFIG = ["BASE_URL", "FROM_EMAIL"] as const;

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (request.method === "GET" && path === "/" && env.SITE_URL) {
        return Response.redirect(env.SITE_URL.replace(/\/$/, "") + "/", 301);
      }

      if (request.method === "GET" && path === "/health") {
        return health(env);
      }

      const missing = REQUIRED_CONFIG.filter((name) => !env[name]);
      if (missing.length > 0) {
        console.error("Missing required configuration:", missing.join(", "));
        return Response.json({ error: "missing_config", missing }, { status: 500 });
      }

      if (path === "/api/challenge") {
        if (request.method === "OPTIONS") {
          return withCors(env, request, new Response(null, { status: 204 }));
        }
        if (request.method === "GET") {
          const res = await handleChallenge(request, env);
          return withCors(env, request, res);
        }
        return withCors(
          env,
          request,
          new Response("Method Not Allowed", { status: 405 }),
        );
      }

      if (path === "/api/subscribe") {
        if (request.method === "OPTIONS") {
          return withCors(env, request, new Response(null, { status: 204 }));
        }
        if (request.method === "POST") {
          const res = await handleSubscribe(request, env, ctx);
          return withCors(env, request, res);
        }
        return withCors(
          env,
          request,
          new Response("Method Not Allowed", { status: 405 }),
        );
      }

      if (request.method === "GET" && path === "/api/confirm") {
        return handleConfirm(request, env, ctx);
      }

      if (path === "/api/unsubscribe") {
        if (request.method === "GET" || request.method === "POST") {
          return handleUnsubscribe(request, env);
        }
        return new Response("Method Not Allowed", { status: 405 });
      }

      if (request.method === "POST" && path === "/api/campaigns/send") {
        return handleCampaignSend(request, env);
      }

      if (request.method === "POST" && path === "/api/campaigns/test-send") {
        return handleCampaignTestSend(request, env);
      }

      if (request.method === "POST" && path === "/api/campaigns/request-approval") {
        return handleRequestApproval(request, env);
      }

      if (path === "/api/campaigns/approve") {
        if (request.method === "GET") return handleApprovePage(request, env);
        if (request.method === "POST") return handleApproveSend(request, env);
        return new Response("Method Not Allowed", { status: 405 });
      }

      if (request.method === "POST" && path === "/api/webhooks/resend") {
        return handleResendWebhook(request, env);
      }

      if (request.method === "POST" && path === "/api/admin/delete") {
        return handleAdminDelete(request, env);
      }

      if (request.method === "POST" && path === "/api/admin/weekly-digest/test-send") {
        return handleWeeklyDigestTestSend(request, env);
      }

      return new Response("Not Found", { status: 404 });
    } catch (e) {
      console.error(e);
      return Response.json({ error: "internal_error" }, { status: 500 });
    }
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      runCleanup(env).then(
        (s) => console.log("cleanup:", JSON.stringify(s)),
        (e) => console.error("cleanup_failed:", e),
      ),
    );

    if (shouldSendWeeklyDigest(event.scheduledTime)) {
      ctx.waitUntil(
        sendWeeklyDigest(env, event.scheduledTime).then(
          (s) => console.log("weekly_digest:", JSON.stringify(s)),
          (e) => console.error("weekly_digest_failed:", e),
        ),
      );
    }
  },

  async queue(batch: MessageBatch<SendMessage>, env: Env): Promise<void> {
    await handleSendQueue(batch, env);
  },
};
