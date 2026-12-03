export const RECOMMENDATION_REGENERATION_POLL_INTERVAL_MS = 5_000;
export const RECOMMENDATION_REGENERATION_TIMEOUT_MS = 300_000;

// The server accepts a regeneration asynchronously (202) and generates in the
// background. Poll the cached recommendation until its generatedAt changes,
// swallowing transient read errors, and give up after the timeout.
export async function RecommendationAwaitRegeneration(
  readGeneratedAt: () => Promise<string | null | undefined>,
  previousGeneratedAt: string | null,
  options: {
    intervalMs?: number;
    timeoutMs?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<boolean> {
  const intervalMs = Math.max(
    1,
    Math.trunc(options.intervalMs ?? RECOMMENDATION_REGENERATION_POLL_INTERVAL_MS),
  );
  const timeoutMs = Math.max(
    0,
    Math.trunc(options.timeoutMs ?? RECOMMENDATION_REGENERATION_TIMEOUT_MS),
  );
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let waitedMs = 0;
  while (waitedMs < timeoutMs) {
    await sleep(intervalMs);
    waitedMs += intervalMs;
    let generatedAt: string | null | undefined;
    try {
      generatedAt = await readGeneratedAt();
    } catch {
      continue;
    }
    if (
      typeof generatedAt === "string" &&
      generatedAt.length > 0 &&
      generatedAt !== previousGeneratedAt
    ) {
      return true;
    }
  }
  return false;
}
