// The stop alert: check that everything still works, and email if not.
//   npm run monitor     one check (the server runs it every 15 minutes: deploy/shipments-monitor.timer)
// Emails go to ALERT_EMAIL_TO (and ALERT_INFRA_EMAIL_TO for server problems) through SendGrid,
// whatever EMAIL_MODE says: EMAIL_MODE is only about customer emails. Without ALERT_EMAIL_TO
// the problems are only printed.
import { hostname } from "node:os";
import { config, requireSetting } from "../config.js";
import { describeDatabase, openDb } from "../db/index.js";
import { createSendGridClient } from "../email/sendgrid.js";
import { findProblems } from "./checks.js";
import { alertEmail, alertRecipients, decideAlert, nextState, readState, writeState } from "./alerts.js";

const now = Date.now();
let problems;
let db = null;
try {
  db = await openDb(config.databaseUrl, { max: 2 });
  problems = await findProblems(db, {
    workerEveryMinutes: config.worker.everyMinutes,
    trackMinIntervalMinutes: config.tracking.minIntervalMinutes,
    emailMode: config.email.mode,
    noImportHours: config.alerts.noImportHours,
    backupHours: config.alerts.backupHours,
  }, { now, diskPaths: [config.importDir, config.backup.dir] });
} catch (err) {
  problems = [db
    ? {
      key: "monitor", kind: "app", title: "The health checks themselves failed",
      detail: `${err.message}. Problems may go unreported until this is fixed.`,
    }
    : {
      key: "database", kind: "infra", title: "The database can't be reached",
      detail: `${describeDatabase(config.databaseUrl)}: ${err.message}. Nothing can be imported, checked or sent. `
        + "Check PostgreSQL: sudo systemctl status postgresql",
    }];
} finally {
  await db?.close().catch(() => {});
}

const state = readState(config.alerts.stateFile);
const decision = decideAlert(problems, state, { now, repeatHours: config.alerts.repeatHours });
const recipients = alertRecipients(decision, config.alerts);

if (problems.length === 0 && !decision.send) console.log("All checks pass.");
for (const p of problems) console.log(`PROBLEM ${p.key}: ${p.title}. ${p.detail}`);
for (const p of decision.fixed) console.log(`fixed   ${p.key}: ${p.title}`);

let sent = false;
if (decision.send && recipients.length === 0) {
  console.log("No alert email sent: ALERT_EMAIL_TO is empty.");
  sent = true; // logged is all that can be done; don't repeat it as "not sent yet"
} else if (decision.send) {
  try {
    const mailer = createSendGridClient({ apiKey: requireSetting(config.email.sendgridApiKey, "SENDGRID_API_KEY") });
    const from = { email: requireSetting(config.email.from, "EMAIL_FROM"), name: "Shipment notifications (alert)" };
    const { subject, text, html } = alertEmail(decision, { host: hostname(), now });
    await mailer.send({ to: recipients, from, subject, text, html, categories: ["shipment-alert"] });
    console.log(`Alert emailed to ${recipients.join(", ")}: ${subject}`);
    sent = true;
  } catch (err) {
    console.error(`Couldn't send the alert email: ${err.message}. Trying again at the next check.`);
    process.exitCode = 1;
  }
}

if (decision.send || Object.keys(state.problems ?? {}).length || problems.length) {
  try {
    writeState(config.alerts.stateFile, nextState(problems, state, { now, sent }));
  } catch (err) {
    console.error(`Couldn't save ${config.alerts.stateFile}: ${err.message}`);
    process.exitCode = 1;
  }
}
