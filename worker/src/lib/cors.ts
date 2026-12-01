import type { Env } from "../types.js";

function originMatches(pattern: string, origin: string): boolean {
  if (pattern === origin) return true;
  if (pattern.endsWith(":*")) {
    const prefix = pattern.slice(0, -1);
    return origin.startsWith(prefix) && /^\d+$/.test(origin.slice(prefix.length));
  }
  return false;
}

function configuredOrigins(configuredOrigin: string | undefined): string[] {
  return (configuredOrigin ?? "*")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function allowedOrigin(configuredOrigin: string, requestOrigin: string | null): string {
  const origins = configuredOrigins(configuredOrigin);

  if (origins.includes("*")) {
    return requestOrigin ?? "*";
  }

  if (requestOrigin && origins.some((origin) => originMatches(origin, requestOrigin))) {
    return requestOrigin;
  }

  return origins[0] ?? "*";
}

export function shouldEnforceOrigin(env: Env): boolean {
  const raw = env.ENFORCE_ORIGIN?.trim().toLowerCase();
  return raw === "true" || raw === "1";
}

export function isOriginAllowed(env: Env, request: Request): boolean {
  const reqOrigin = request.headers.get("Origin");
  if (!reqOrigin) return false;

  const origins = configuredOrigins(env.CORS_ORIGIN);
  if (origins.includes("*")) return true;
  return origins.some((origin) => originMatches(origin, reqOrigin));
}

export function corsHeaders(env: Env, request: Request): HeadersInit {
  const origin = env.CORS_ORIGIN ?? "*";
  const reqOrigin = request.headers.get("Origin");
  const allow = allowedOrigin(origin, reqOrigin);
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, CF-Connecting-IP",
    "Access-Control-Max-Age": "86400",
  };
}

export function withCors(env: Env, request: Request, res: Response): Response {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(corsHeaders(env, request))) h.set(k, v);
  return new Response(res.body, { status: res.status, headers: h });
}
