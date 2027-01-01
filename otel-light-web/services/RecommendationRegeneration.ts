export const RECOMMENDATION_REGENERATION_POLL_INTERVAL_MS = 5_000;
export const RECOMMENDATION_REGENERATION_TIMEOUT_MS = 300_000;

// The server accepts a regeneration asynchronously (202) and generates in the
// background. Poll the cached recommendation until its generatedAt changes,
// swallowing transient read errors, and give up after the timeout.
function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined && signal.reason !== null) {
    return signal.reason;
  }
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function RecommendationAwaitRegeneration(
  readGeneratedAt: () => Promise<string | null | undefined>,
  previousGeneratedAt: string | null,
  options: {
    intervalMs?: number;
    timeoutMs?: number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    signal?: AbortSignal;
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
  const sleep = options.sleep ?? abortableSleep;
  const signal = options.signal;

  const aborted = () => signal?.aborted === true;
  if (aborted()) return false;

  let waitedMs = 0;
  while (waitedMs < timeoutMs) {
    try {
      await sleep(intervalMs, signal);
    } catch (error) {
      if (aborted()) return false;
      throw error;
    }
    if (aborted()) return false;
    waitedMs += intervalMs;
    let generatedAt: string | null | undefined;
    try {
      generatedAt = await readGeneratedAt();
    } catch {
      if (aborted()) return false;
      continue;
    }
    if (aborted()) return false;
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
