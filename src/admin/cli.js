// Start the admin console.
//   npm run admin        → http://127.0.0.1:8080 (ADMIN_HOST / ADMIN_PORT in .env)
// On the server, put HTTPS in front of it (e.g. Caddy or nginx) and keep ADMIN_HOST=127.0.0.1.
import { createServer } from "node:http";
import { config } from "../config.js";
import { describeDatabase, openDb } from "../db/index.js";
import { listUsers } from "./auth.js";
import { createAdminApp } from "./app.js";

const db = await openDb(config.databaseUrl);
const app = createAdminApp({
  db,
  settings: {
    sessionHours: config.admin.sessionHours,
    cookieSecure: config.admin.cookieSecure,
    emailMode: config.email.mode,
    redirectTo: config.email.redirectTo,
    defaults: {
      email: config.notifications.emailEvents, sms: config.notifications.smsEvents,
      replyTo: config.email.replyTo, from: config.email.from, // shown when an account has no reply address
    },
    trackMinIntervalMinutes: config.tracking.minIntervalMinutes,
    monitor: {
      workerEveryMinutes: config.worker.everyMinutes,
      trackMinIntervalMinutes: config.tracking.minIntervalMinutes,
      emailMode: config.email.mode,
      noImportHours: config.alerts.noImportHours,
      backupHours: config.alerts.backupHours,
      diskPaths: [config.importDir, config.backup.dir],
    },
  },
});

const server = createServer(app);
server.headersTimeout = 20_000;
server.requestTimeout = 30_000;
server.listen(config.admin.port, config.admin.host, async () => {
  console.log(`Admin console: http://${config.admin.host}:${config.admin.port}  (database ${describeDatabase(config.databaseUrl)})`);
  if (!(await listUsers(db)).some(u => u.active)) {
    console.log("No admin users yet. Create one with:  npm run admin:user -- add <username>");
  }
});
server.on("error", err => {
  console.error(`Admin console could not start: ${err.message}`);
  process.exit(1);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => db.close().finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
