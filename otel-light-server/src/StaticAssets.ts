import { FastifyReply } from "fastify";

// The Nuxt/PWA shell injects inline scripts and styles and all requests are
// same-origin (SERVER_URL = "/api"), so a conservative self-only policy with
// 'unsafe-inline' keeps the pre-rendered app working.
export const STATIC_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

// @fastify/static passes the FastifyReply to setHeaders; apply the hardening to
// every static response, including the SPA index.html fallback.
export function StaticAssetsSetHeaders(reply: FastifyReply): void {
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("Content-Security-Policy", STATIC_CONTENT_SECURITY_POLICY);
}
