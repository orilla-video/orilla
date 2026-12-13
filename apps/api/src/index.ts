import { expireTestAssets } from "./modules/assets/test-assets.js";
import { buildApp } from "./app.js";
import {
  config,
  requireConfig,
} from "../../../packages/core/infrastructure/config.js";
import {
  startQueue,
  boss,
} from "../../../packages/core/infrastructure/queue.js";
import { pool, transaction } from "../../../packages/core/infrastructure/db.js";
import { pruneWebhookHistory } from "../../../packages/core/notifications/webhook-retention.js";
import { pruneMediaHistory } from "../../../packages/core/assets/media-history.js";
import { dispatchOutbox, reconcileUploads } from "./modules/uploads/outbox.js";
import { reconcileCleanupJobs } from "./modules/uploads/cleanup-recovery.js";
import { reconcileDirectUploads } from "./modules/compatibility/uploads.js";
import { maintainData } from "./modules/analytics/maintenance.js";
import { reconcileDataViewExports } from "./modules/analytics/export-jobs.js";
import { startDataAlertScheduler } from "./modules/analytics/alert-scheduler.js";
import { stopDeliveryReceipts } from "../../../packages/core/usage/usage.js";
import { reconcileUsageStorage } from "./modules/usage/usage-jobs.js";
import { startPasswordRecoveryMailer } from "./modules/identity/password-recovery-mailer.js";
import { maintainMfa } from "../../../packages/core/identity/mfa.js";
import { startIncidentNotificationDispatcher } from "../../../packages/core/notifications/incident-notifications.js";
requireConfig();
await startQueue();
const app = await buildApp();
let ticking = false,
  ticks = 0;
const tick = async () => {
  if (ticking) return;
  ticking = true;
  try {
    if (ticks++ % 15 === 0) {
      try {
        const deleted = await transaction((db) => pruneWebhookHistory(db));
        if (deleted.attempts || deleted.deliveries || deleted.events)
          console.log("Webhook history maintenance", deleted);
      } catch {
        console.error("Webhook history maintenance will retry.");
      }
      try {
        const deleted = await transaction((db) => pruneMediaHistory(db));
        if (Object.values(deleted).some((count) => count > 0))
          console.log("Media history maintenance", deleted);
      } catch {
        console.error("Media history maintenance will retry.");
      }
      await expireTestAssets();
      try {
        const recovered = await reconcileCleanupJobs();
        if (Object.values(recovered).some((count) => count > 0))
          console.log("Cleanup queue recovery", recovered);
      } catch {
        console.error("Cleanup queue recovery will retry.");
      }
      await maintainMfa();
      await reconcileUploads();
      await reconcileDirectUploads();
      await maintainData();
      await reconcileDataViewExports();
      await reconcileUsageStorage();
    }
    await dispatchOutbox();
  } catch {
    console.error("Reconciliation will retry.");
  } finally {
    ticking = false;
  }
};
const timer = setInterval(tick, 2000);
timer.unref();
await app.listen({ port: config.port, host: config.host });
const alertScheduler = startDataAlertScheduler();
const recoveryMailer = startPasswordRecoveryMailer();
const notificationDispatcher = startIncidentNotificationDispatcher();
await tick();
console.log(`Video API ready at ${config.publicUrl}; OpenAPI at /docs`);
async function stop() {
  clearInterval(timer);
  await alertScheduler.stop();
  await recoveryMailer.stop();
  await notificationDispatcher.stop();
  await app.close();
  await stopDeliveryReceipts();
  await boss.stop();
  await pool.end();
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
