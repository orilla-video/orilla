export function capacityDatabaseUrl(value: string): URL {
  try {
    const url = new URL(value);
    if (
      ["postgres:", "postgresql:"].includes(url.protocol) &&
      url.hostname === "127.0.0.1" &&
      !url.search &&
      !url.hash
    )
      return url;
  } catch {
    // Keep malformed connection strings and credentials out of errors.
  }
  throw new Error("Loopback fixtures only.");
}

export function capacityProfile(args: string[]): {
  selection: string;
  media: boolean;
  sustained: boolean;
} {
  const selection = args[0]?.replace(/^--profile=/, "") ?? "all";
  if (
    args.length > 1 ||
    (args.length === 1 && !args[0].startsWith("--profile=")) ||
    !["all", "large", "concurrent", "four", "media", "sustained"].includes(
      selection,
    )
  )
    throw new Error(
      "Use only --profile=all|large|concurrent|four|media|sustained; remote targets are not accepted.",
    );
  return {
    selection,
    media: selection === "media" || selection === "sustained",
    sustained: selection === "sustained",
  };
}

export function capacityOperationSignal(
  sustained: boolean,
  stop: AbortSignal,
  deadline?: AbortSignal,
): AbortSignal {
  return sustained
    ? AbortSignal.any([stop, deadline ?? AbortSignal.timeout(3_900_000)])
    : stop;
}

export async function runMediaCohorts(options: {
  sustained: boolean;
  signal: AbortSignal;
  cohort: (index: number) => Promise<void>;
  now?: () => number;
}): Promise<{
  cohorts_completed: number;
  elapsed_ms: number;
  minimum_duration_ms: number;
}> {
  const now = options.now ?? (() => performance.now());
  const started = now(),
    minimum = options.sustained ? 1_800_000 : 0;
  for (let index = 1; index <= (options.sustained ? 12 : 1); index++) {
    options.signal.throwIfAborted();
    await options.cohort(index);
    options.signal.throwIfAborted();
    const elapsed = now() - started;
    if (elapsed > 3_600_000)
      throw new Error("Media workload exceeded its one-hour deadline.");
    if (elapsed >= minimum)
      return {
        cohorts_completed: index,
        elapsed_ms: Math.round(elapsed),
        minimum_duration_ms: minimum,
      };
  }
  throw new Error(
    "Sustained media minimum duration was not reached within 12 cohorts.",
  );
}
