import { dispatchWebhooks } from "../../../packages/core/notifications/webhooks.js";
import { pool } from "../../../packages/core/infrastructure/db.js";
import { requireConfig } from "../../../packages/core/infrastructure/config.js";
import { startWorkerHeartbeat } from "../../../packages/core/infrastructure/worker-health.js";
import { startWorkerMetrics } from "../../../packages/core/infrastructure/worker-metrics.js";
requireConfig();
const health = await startWorkerHeartbeat("webhooks");
const metrics = await startWorkerMetrics("webhooks");
let stopping = false;
const stop = () => {
  stopping = true;
  void health
    .stop()
    .catch(() =>
      console.error("Webhook worker stop signal could not be saved."),
    );
  void metrics?.stop();
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
console.log("Webhook worker listening");
while (!stopping) {
  try {
    await dispatchWebhooks();
    if (!stopping) await health.beat();
  } catch {
    console.error("Webhook dispatch or progress update will retry.");
  }
  if (!stopping) await new Promise((resolve) => setTimeout(resolve, 500));
}
await health
  .stop()
  .catch(() => console.error("Webhook worker stop signal could not be saved."));
await metrics?.stop();
await pool.end();
process.removeListener("SIGTERM", stop);
process.removeListener("SIGINT", stop);
