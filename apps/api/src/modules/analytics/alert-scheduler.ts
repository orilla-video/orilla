import { evaluateDataAlertRules } from "./alert-evaluator.js";
import { evaluateDataAnomalies } from "./alert-anomalies.js";

/** Independent timer: slow/failing alert evaluation never blocks upload/export reconciliation. */
export function startDataAlertScheduler(
  options: {
    thresholds?: (now: number) => Promise<unknown>;
    anomalies?: (now: number) => Promise<unknown>;
    log?: (message: string) => void;
  } = {},
) {
  const thresholds = options.thresholds ?? evaluateDataAlertRules;
  const anomalies = options.anomalies ?? evaluateDataAnomalies;
  const log = options.log ?? console.error;
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  const tick = () => {
    if (stopped || inFlight !== null) return;
    const now = Date.now();
    inFlight = Promise.allSettled([
      Promise.resolve().then(() => thresholds(now)),
      Promise.resolve().then(() => anomalies(now)),
    ])
      .then((results) => {
        for (let index = 0; index < results.length; index++)
          if (results[index].status === "rejected")
            log(
              index === 0
                ? "Threshold alert evaluation will retry."
                : "Anomaly evaluation will retry.",
            );
      })
      .finally(() => {
        inFlight = null;
      });
  };
  const timer = setInterval(tick, 5000);
  timer.unref();
  tick();
  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await inFlight;
    },
  };
}
