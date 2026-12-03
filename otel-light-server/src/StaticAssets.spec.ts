// L5 regression: static SPA responses carry nosniff and a CSP.

import { FastifyReply } from "fastify";
import {
  STATIC_CONTENT_SECURITY_POLICY,
  StaticAssetsSetHeaders,
} from "./StaticAssets";

describe("StaticAssetsSetHeaders (L5)", () => {
  it("sets X-Content-Type-Options and the Content-Security-Policy", () => {
    const header = jest.fn();
    StaticAssetsSetHeaders({ header } as unknown as FastifyReply);

    expect(header).toHaveBeenCalledWith("X-Content-Type-Options", "nosniff");
    expect(header).toHaveBeenCalledWith(
      "Content-Security-Policy",
      STATIC_CONTENT_SECURITY_POLICY,
    );
  });

  it("keeps a conservative policy that forbids framing", () => {
    expect(STATIC_CONTENT_SECURITY_POLICY).toContain("default-src 'self'");
    expect(STATIC_CONTENT_SECURITY_POLICY).toContain("object-src 'none'");
    expect(STATIC_CONTENT_SECURITY_POLICY).toContain("frame-ancestors 'none'");
  });
});
