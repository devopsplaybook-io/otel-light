import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~~/services/AnalyticsQueue", () => ({ analyticsGet: vi.fn() }));
vi.mock("~~/services/AuthService", () => ({
  AuthService: { getAuthHeader: vi.fn() },
}));
vi.mock("~~/services/Config", () => ({ SERVER_URL: "http://api.test" }));

import { FetchAnalyticsServices } from "../services/AnalyticsServices";
import { analyticsGet } from "~~/services/AnalyticsQueue";
import { AuthService } from "~~/services/AuthService";

const mockedGet = vi.mocked(analyticsGet);
const mockedAuthHeader = vi.mocked(AuthService.getAuthHeader);

describe("FetchAnalyticsServices", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedAuthHeader.mockReturnValue({
      headers: { Authorization: "Bearer jwt" },
    });
  });

  it("fetches services and service versions with the auth header", async () => {
    const payload = {
      services: ["checkout"],
      serviceVersions: [{ serviceName: "checkout", serviceVersion: "1.2.3" }],
    };
    mockedGet.mockResolvedValue({ data: payload });

    await expect(FetchAnalyticsServices()).resolves.toEqual(payload);
    expect(mockedGet).toHaveBeenCalledWith(
      "http://api.test/analytics/services",
      { headers: { Authorization: "Bearer jwt" } },
    );
  });

  it("forwards the optional request timeout", async () => {
    mockedGet.mockResolvedValue({ data: { services: [], serviceVersions: [] } });

    await FetchAnalyticsServices({ timeout: 1500 });

    expect(mockedGet).toHaveBeenCalledWith(
      "http://api.test/analytics/services",
      { headers: { Authorization: "Bearer jwt" }, timeout: 1500 },
    );
  });

  it("normalizes missing or malformed collections to empty arrays", async () => {
    mockedGet.mockResolvedValue({ data: { services: "nope" } });

    await expect(FetchAnalyticsServices()).resolves.toEqual({
      services: [],
      serviceVersions: [],
    });
  });
});
