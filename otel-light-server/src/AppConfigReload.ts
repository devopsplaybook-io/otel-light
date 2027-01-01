import { AuthSessionPolicyLog } from "@devopsplaybook.io/common-utils";
import { Config } from "./Config";
import { ScheduledJobSetOverlapWaitMinutes } from "./ScheduledJobs";

// Runtime settings that must be applied both at startup and after every
// successful config reload (the session policy is reloadable and must be
// logged again so operators see the effective values).
export function AppConfigApplyRuntimeSettings(
  config: Config,
  logger: (message: string) => void,
): void {
  ScheduledJobSetOverlapWaitMinutes(config.SCHEDULED_JOB_OVERLAP_WAIT_MINUTES);
  AuthSessionPolicyLog(config, { app: "otel-light", logger });
}
