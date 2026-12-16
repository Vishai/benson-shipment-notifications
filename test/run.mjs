// npm test: start a throwaway PostgreSQL 16 (the embedded-postgres dev package, nothing installed
// on the machine), run the tests against it, then stop it and delete its files.
//   npm test                                   every test file
//   npm test -- test/import.test.js            some files (other node --test options pass through)
// With TEST_DATABASE_URL set, that PostgreSQL is used instead (each test makes and drops its own
// schema there, so a shared development database is left as it was).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
if (!args.some(a => a.endsWith(".js"))) args.push("test/**/*.test.js");

let server = null, dataDir = null;
let url = process.env.TEST_DATABASE_URL;
if (!url) {
  const { default: EmbeddedPostgres } = await import("embedded-postgres");
  const port = await freePort();
  const password = randomBytes(12).toString("hex");
  dataDir = mkdtempSync(join(tmpdir(), "shipments-test-pg-"));
  server = new EmbeddedPostgres({
    databaseDir: join(dataDir, "data"), port, user: "postgres", password, persistent: false,
    initdbFlags: ["--encoding=UTF8", "--locale=C"], // as the server: UTF-8 (Windows would pick WIN1252)
    postgresFlags: ["-c", "max_connections=300", "-c", "fsync=off"], // throwaway: speed over durability
    onLog: () => {},
  });
  const started = Date.now();
  await server.initialise();
  await server.start();
  await server.createDatabase("shipments_test");
  url = `postgres://postgres:${password}@127.0.0.1:${port}/shipments_test`;
  console.log(`# test PostgreSQL 16 on port ${port} (started in ${Date.now() - started} ms)`);
}

const child = spawn(process.execPath, ["--test", ...args], {
  stdio: "inherit", env: { ...process.env, TEST_DATABASE_URL: url },
});
const stopChild = () => child.kill("SIGINT");
process.on("SIGINT", stopChild);
process.on("SIGTERM", stopChild);
const code = await new Promise(resolve => child.on("exit", (c, signal) => resolve(c ?? (signal ? 1 : 0))));

if (server) {
  await server.stop().catch(err => console.error(`Could not stop the test PostgreSQL: ${err.message}`));
  rmSync(dataDir, { recursive: true, force: true });
}
process.exitCode = code;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}
