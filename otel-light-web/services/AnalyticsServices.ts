import { analyticsGet } from "~~/services/AnalyticsQueue";
import { AuthService } from "~~/services/AuthService";
import { SERVER_URL } from "~~/services/Config";

export interface AnalyticsServices {
  services: string[];
  serviceVersions: Array<{
    serviceName: string;
    serviceVersion: string | null;
  }>;
}

export async function FetchAnalyticsServices(
  options: { timeout?: number } = {},
): Promise<AnalyticsServices> {
  const authHeader = await AuthService.getAuthHeader();
  const config: Record<string, unknown> = { ...authHeader };
  if (options.timeout !== undefined) {
    config.timeout = options.timeout;
  }
  const response = await analyticsGet(
    `${SERVER_URL}/analytics/services`,
    config,
  );
  const data = response?.data ?? {};
  return {
    services: Array.isArray(data.services) ? data.services : [],
    serviceVersions: Array.isArray(data.serviceVersions)
      ? data.serviceVersions
      : [],
  };
}
