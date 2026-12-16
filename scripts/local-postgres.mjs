// npm run db:local: a PostgreSQL 16 for trying the app on this computer, without installing
// PostgreSQL (uses the embedded-postgres dev package). Only this computer can connect to it.
// Its data stays in data/postgres between runs; Ctrl+C stops it. Not for the server: there,
// PostgreSQL is installed from Ubuntu's packages.
//
// Put this in .env while it runs:
//   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/shipments
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import EmbeddedPostgres from "embedded-postgres";

const PORT = 5433; // not 5432, so it doesn't clash with an installed PostgreSQL
const dataDir = resolve("data/postgres");
const server = new EmbeddedPostgres({
  databaseDir: dataDir, port: PORT, user: "postgres", password: "postgres", persistent: true,
  initdbFlags: ["--encoding=UTF8", "--locale=C"], // UTF-8, as on the server (Windows would pick WIN1252)
  onLog: () => {},
});

if (!existsSync(resolve(dataDir, "PG_VERSION"))) {
  console.log(`Creating a new local database in ${dataDir} ...`);
  await server.initialise();
}
await server.start();
try {
  await server.createDatabase("shipments");
} catch {
  // already there
}
console.log(`Local PostgreSQL 16 is running on 127.0.0.1:${PORT}. Ctrl+C to stop.`);
console.log(`In .env: DATABASE_URL=postgres://postgres:postgres@127.0.0.1:${PORT}/shipments`);

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    await server.stop();
    console.log("Stopped.");
  });
}
