// Create the database or bring it up to date: npm run db:migrate
import { config } from "../config.js";
import { openDb, migrate } from "./index.js";

const db = openDb(config.databaseFile, { migrate: false });
const ran = migrate(db);
console.log(`Database: ${config.databaseFile}`);
console.log(ran.length ? `Applied: ${ran.join(", ")}` : "Already up to date.");
db.close();
