// Create the tables or bring them up to date: npm run db:migrate
// (Every command also does this when it starts.)
import { config } from "../config.js";
import { describeDatabase, migrate, openDb } from "./index.js";

const db = await openDb(config.databaseUrl, { migrate: false });
try {
  const ran = await migrate(db);
  console.log(`Database: ${describeDatabase(config.databaseUrl)}`);
  console.log(ran.length ? `Applied: ${ran.join(", ")}` : "Already up to date.");
} finally {
  await db.close();
}
