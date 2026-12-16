// Manage admin console users from the command line (on the server, over SSH).
//   npm run admin:user -- list
//   npm run admin:user -- add <username>       creates the user and prints a random password once
//   npm run admin:user -- reset <username>     new random password, signs the user out everywhere
//   npm run admin:user -- disable <username>   blocks sign-in and signs the user out
//   npm run admin:user -- enable <username>
// Users can change their own password in the console (top right → their name).
import { config } from "../config.js";
import { openDb } from "../db/index.js";
import * as auth from "./auth.js";

const [command, username] = process.argv.slice(2);
const db = await openDb(config.databaseUrl);
const actor = { username: "(command line)" };

try {
  switch (command) {
    case "list": {
      const users = await auth.listUsers(db);
      if (!users.length) console.log("No admin users yet.");
      for (const u of users) {
        console.log(`${u.username.padEnd(24)} ${u.active ? "active  " : "disabled"}  last sign-in: ${u.last_login_at ?? "never"}`);
      }
      break;
    }
    case "add": {
      const password = auth.generatePassword();
      await auth.createUser(db, username, password);
      await auth.logAction(db, actor, "Added admin user", auth.normalizeUsername(username));
      printPassword(username, password);
      break;
    }
    case "reset": {
      const user = (await auth.findUser(db, username)) ?? fail(`No user "${username}".`);
      const password = auth.generatePassword();
      await auth.setPassword(db, user.id, password);
      await auth.logAction(db, actor, "Reset admin password", user.username);
      printPassword(user.username, password);
      break;
    }
    case "disable":
    case "enable": {
      const user = (await auth.findUser(db, username)) ?? fail(`No user "${username}".`);
      await auth.setUserActive(db, user.id, command === "enable");
      await auth.logAction(db, actor, command === "enable" ? "Enabled admin user" : "Disabled admin user", user.username);
      console.log(`${user.username} is now ${command === "enable" ? "active" : "disabled"}.`);
      break;
    }
    default:
      fail("Usage: npm run admin:user -- list | add <username> | reset <username> | disable <username> | enable <username>");
  }
} catch (err) {
  fail(err.message);
} finally {
  await db.close();
}

function printPassword(name, password) {
  console.log(`User: ${name}\nPassword: ${password}\n`
    + "Shown only once. Give it to the user privately (not by email); they can change it after signing in.");
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
