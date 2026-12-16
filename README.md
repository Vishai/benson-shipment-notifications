# Benson Shipment Notifications

Reads shipment exports from ePace, checks each FedEx tracking number, and notifies the
recipient (and each account's static contacts) when the package is in transit, out for
delivery, delivered, or delayed. Rules are set per account: Main (email) and Bilt (email and
SMS) to start, more can be added.

## Setup

Requires Node.js 22 or later and PostgreSQL 16 or later (database in UTF8).

```
npm install
cp .env.example .env      # then fill in DATABASE_URL and the FedEx keys
npm run db:local          # this computer only: a PostgreSQL in data/postgres (leave it running)
npm run db:migrate        # creates the tables
npm test                  # starts its own throwaway PostgreSQL, nothing to set up
```

For the server, see [Running on the server](#running-on-the-server).

## Running on the server

Ubuntu 24.04 with PostgreSQL 16 and Node.js 24 LTS. The app lives in `/opt/shipments` (owned by
root, so the app can't change its own code) and runs as the system user `shipments`. systemd
runs it: the worker and the admin console as services that restart if they stop, the health
check every 15 minutes and the backup every night as timers. The unit files are in `deploy/`.

**Quick install.** On the PC, put the server settings in `.env.server` (git-ignored; see the
table below, with `DATABASE_URL=postgres://shipments:__DB_PASSWORD__@127.0.0.1:5432/shipments`)
and run `bash scripts/build-release.sh`. Copy the package to the server, then:

```
tar -xzf shipments-<version>.tar.gz
sudo bash shipments-<version>/deploy/install.sh
rm -rf shipments-<version> shipments-<version>.tar.gz    # the package holds the keys
```

`deploy/install.sh` does every step of this section, including the Pace SFTP login below:
- Node.js 24, PostgreSQL, the app user and folders;
- the database, with a generated password written into `.env`;
- migrations;
- services and timers;
- a first backup and an admin user.

It ends with checks (services running, admin console answering, FedEx login) and prints the new
passwords once. Run with a newer package, it backs up the database, replaces the code, keeps
`.env` and the data, migrates and restarts.

The manual steps:

```
# User, folders, settings (.env readable by the app user only)
sudo useradd --system --home-dir /opt/shipments --no-create-home --shell /usr/sbin/nologin shipments
sudo install -d -o shipments -g shipments -m 750 /opt/shipments/data
sudo install -d -o shipments -g shipments -m 700 /var/backups/shipments
sudo chown root:shipments /opt/shipments/.env && sudo chmod 640 /opt/shipments/.env

# PostgreSQL (pg_dump and pg_restore come with it), the database, and the empty restore-check database
sudo apt install postgresql
sudo -u postgres createuser --pwprompt shipments
sudo -u postgres createdb --owner=shipments --encoding=UTF8 --template=template0 shipments
sudo -u postgres createdb --owner=shipments --encoding=UTF8 --template=template0 shipments_restore_check
cd /opt/shipments && sudo -u shipments node --env-file=.env src/db/migrate.js

# Services and timers
sudo cp deploy/*.service deploy/*.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now shipments-worker shipments-admin shipments-monitor.timer shipments-backup.timer
```

The app's dependencies (`node_modules`) are built off the server with the same Node version
(`npm ci --omit=dev`) and copied with the code. The unit files expect Node at `/usr/bin/node`
(check with `command -v node`).

Server `.env` (start from `.env.example`; anything not listed keeps its default):

| Setting | On the server |
|---|---|
| `DATABASE_URL` | `postgres://shipments:<password>@127.0.0.1:5432/shipments` |
| `IMPORT_DIR` | `/srv/pace/inbox` (see "Pace upload login" below) |
| `FEDEX_BASE_URL`, `FEDEX_API_KEY`, `FEDEX_SECRET_KEY` | `https://apis.fedex.com` and the production key |
| `SENDGRID_API_KEY` | a key with the Mail Send permission only |
| `EMAIL_FROM` | `no-reply@yourbenson.com` |
| `EMAIL_REPLY_TO` | empty: replies go to no-reply@, which bounces them (Benson's Microsoft 365 rule) |
| `EMAIL_MODE`, `EMAIL_REDIRECT_TO` | testing with real shipments: `live` and the tester's address (every email goes there); go-live: `live` and empty. `off` sends nothing |
| `TRACK_MIN_INTERVAL_MINUTES` | `15` |
| `ALERT_EMAIL_TO`, `ALERT_INFRA_EMAIL_TO` | who gets every alert; who also gets the server ones (database, disk, backups) |
| `ALERT_NO_IMPORT_HOURS` | longer than the longest normal gap between Pace exports (e.g. `72` if none come at weekends) |
| `BACKUP_DIR` | `/var/backups/shipments` |
| `EMAIL_LOGO_URL` | the logo's public https address, once it has one |

If `BACKUP_DIR` moves (e.g. to a share), add it to `ReadWritePaths` in `shipments-backup.service`.
Settings are read at start: after changing `.env`, run
`sudo systemctl restart shipments-worker shipments-admin`.

After the first start:
- Create the admin users: `cd /opt/shipments && sudo -u shipments node --env-file=.env src/admin/users.js add <username>`
  (prints a random password once).
- The admin console listens on 127.0.0.1:8080 only. Until HTTPS is in front of it, open it through
  an SSH tunnel: `ssh -L 8080:127.0.0.1:8080 <user>@<server>`, then http://localhost:8080.
- In the admin console, link Bilt's Pace customer codes to the Bilt account (the dashboard lists
  codes not linked to any account). Unlinked codes follow the default account (Main).

### Pace upload login (SFTP)

Pace uploads its exports over SFTP with a login of its own that sees nothing but its folder.
The files land in `/srv/pace/inbox` (`IMPORT_DIR`); the worker imports them and moves them to
`processed/` or `failed/` there. Keep your own SSH session open until the checks pass.

```
# The login (no shell) and its folder. /srv/pace must stay owned by root (required for the
# lock-in); the inbox is writable by Pace and by the app (group shipments).
sudo useradd --system --home-dir /srv/pace --no-create-home --shell /usr/sbin/nologin pace
sudo passwd pace       # a long random password, e.g. from: openssl rand -base64 18
sudo install -d -o root -g root -m 755 /srv/pace
sudo install -d -o pace -g shipments -m 2770 /srv/pace/inbox

# SFTP only, locked in /srv/pace, starting in /inbox; uploaded files readable by the app (0640)
sudo tee /etc/ssh/sshd_config.d/60-pace-sftp.conf > /dev/null <<'EOF'
Match User pace
    ChrootDirectory /srv/pace
    ForceCommand internal-sftp -d /inbox -m 0640
    PasswordAuthentication yes
    AllowTcpForwarding no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTunnel no
EOF

# Check, then reload: the first command must print nothing, the second the two Pace lines,
# the third "chrootdirectory none" and "forcecommand none" (your own login is unchanged)
sudo sshd -t
sudo sshd -T -C user=pace,host=localhost,addr=127.0.0.1 | grep -E '^(chrootdirectory|forcecommand)'
sudo sshd -T -C user=$USER,host=localhost,addr=127.0.0.1 | grep -E '^(chrootdirectory|forcecommand)'
sudo systemctl reload-or-restart ssh
```

If your own login shows Pace's lines, or `sshd -t` complains about a directive in a Match block,
delete the file and put the same `Match` block at the end of `/etc/ssh/sshd_config` instead.

Test it on the server: `printf '<import></import>' > /tmp/pace-test.xml`, then
`sftp pace@localhost`, `put /tmp/pace-test.xml`, `ls -l` (shows `-rw-r-----`), `bye`. With the
worker running, the file is in `/srv/pace/inbox/processed/` within a few minutes.
`ssh pace@localhost` must not give a shell. If the login is refused, check `/etc/ssh/sshd_config`
for `AllowUsers` or `AllowGroups` and add `pace`. Pace needs the server's address, port 22, user
`pace` and folder `/inbox` (the password separately). If Pace connects from outside the office
network, port 22 must be open to Pace's address only.

### Day to day

| What | Command |
|---|---|
| Is it running? | `systemctl status shipments-worker` (and `shipments-admin`); `systemctl list-timers 'shipments-*'` |
| What did it do? | `journalctl -u shipments-worker -f` (also `-u shipments-monitor`, `-u shipments-backup`) |
| Back up now | `sudo systemctl start shipments-backup` |
| Check now | `cd /opt/shipments && sudo -u shipments node --env-file=.env src/monitor/cli.js` |
| Restore a backup | stop the worker and admin, then `pg_restore --clean --if-exists --no-owner --dbname=shipments <file>.dump` as the `shipments` user |

## Scripts

| Command | What it does |
|---|---|
| `npm run db:local` | Runs a PostgreSQL on this computer (port 5433, data in `data/postgres`) for trying the app; Ctrl+C stops it |
| `npm run db:migrate` | Creates the tables or applies new migrations (`src/db/migrations/`) |
| `npm run import` | Imports every .xml in the inbox folder (`data/inbox`), moving each to `processed/` or `failed/` (incomplete or invalid XML). A file changed in the last `IMPORT_SETTLE_SECONDS` may still be being written and is left for the next run |
| `npm run import -- <file.xml>` | Imports one file and leaves it where it is |
| `npm run track` | Checks FedEx for every package that is due (not delivered, not checked within `TRACK_MIN_INTERVAL_MINUTES`) and queues the notifications the status changes call for |
| `npm run track -- --every 60` | Keeps running, one check every 60 minutes |
| `npm run send` | Sends the queued emails through SendGrid (only with `EMAIL_MODE=live`; with `off` it says how many are waiting). Each email is checked again just before it goes out |
| `npm run send -- --dry-run` | Shows what would be sent and to whom; sends nothing, changes nothing |
| `npm run send -- --sandbox --limit 1` | Sends through SendGrid's sandbox to check the API key and sender; delivers nothing, changes nothing |
| `npm run send -- --every 5` | Keeps sending, one run every 5 minutes |
| `npm run email:preview` | Writes every email, filled with sample data, to `data/email-previews/` (open `index.html`) |
| `npm run worker` | Runs import, FedEx check and sending one after another, every `WORKER_EVERY_MINUTES` (5), until stopped. Sends only with `EMAIL_MODE=live`. Every run is recorded (`job_runs`). Only one worker runs per database; a second one waits. This is what runs on the server |
| `npm run monitor` | One health check: emails `ALERT_EMAIL_TO` (and `ALERT_INFRA_EMAIL_TO` for server problems) when something stops working, when it's fixed, and once a day while it lasts. Checks: worker stopped or stuck, a job failing, no Pace file for `ALERT_NO_IMPORT_HOURS`, files that failed, emails that failed, no good backup for `ALERT_BACKUP_HOURS`, database unreachable, disk under 10% free |
| `npm run backup` | Backs up the database with `pg_dump` into `BACKUP_DIR`, restores the copy into the empty check database `<database>_restore_check` to prove it works (every row there at the start must come back), empties that again, and deletes copies older than `BACKUP_KEEP_DAYS` (the newest 3 always stay). Needs `pg_dump`/`pg_restore` (on the server they come with PostgreSQL) |
| `npm run admin` | Starts the admin console (`ADMIN_HOST`:`ADMIN_PORT`) |
| `npm run admin:user -- add <username>` | Adds an admin console user (also `list`, `reset`, `disable`, `enable`) |
| `npm test` | Runs the tests against a throwaway PostgreSQL it starts itself (no network). With `TEST_DATABASE_URL` set, uses that PostgreSQL instead; each test works in its own schema and drops it |
| `npm run fedex:test -- <trackingNumber>` | One FedEx token + tracking call using `.env` |

## Layout

```
src/
  config.js          settings from environment variables
  db/                PostgreSQL: connection and transactions (index.js), migrations, data access (repo.js)
  import/            Pace XML import (parser, importer, CLI)
  tracking/          FedEx client, tracking checker, CLI
  notifications/     status → event mapping (events.js), notification planner
  email/             templates (Benson design), SendGrid client, sender, CLI, previews
  admin/             admin console (plain Node web server, sign-in, pages)
  jobs.js            the import, FedEx check and send jobs, shared by the CLIs and the worker
  worker/            the worker: runs the jobs every few minutes and records each run
  monitor/           health checks and alert emails
  backup/            nightly pg_dump with a restore test
deploy/              systemd services and timers for the server
scripts/             one-off tools
test/                tests
data/                inbox, local PostgreSQL, backups, alert state, email previews (not committed)
```

## Data model

- **shipments**: one Pace JobShipment (one delivery to one recipient). Updated in place when Pace re-exports it.
- **packages**: FedEx tracking numbers for a shipment, with the latest status.
- **tracking_events**: each status change seen from FedEx.
- **notifications**: one row per shipment, event, channel and audience (the recipient, or one
  static contact). The unique constraint guarantees nobody receives the same message twice.
  Skipped notifications (no address, status too old) are kept with the reason. A sender claims a
  row while sending it (`claimed_at`), and records where it actually went (`sent_to`).
- **accounts**: notification rules: whether the shipment recipient gets email and/or SMS, and for
  which events, and where replies to its emails go (`reply_to`). One account is the default (Main).
- **account_customer_codes**: which Pace customer codes belong to which account. Unmapped codes
  use the default account.
- **static_contacts**: people who get notifications for every shipment of their account.
- **import_files**: processed export files, by content hash, so a file is never imported twice.
  A file that couldn't be imported is recorded too, with its error and no hash.
- **job_runs**: every run of the worker's jobs and of the backup (when, whether it worked, a
  summary or the error). The health check reads it. Kept 30 days.

The latest Pace export decides which tracking numbers a shipment has: a voided or replaced
label stops being tracked. If the numbers left are all delivered, the shipment's "delivered"
message goes out then (the same happens when a number is dropped for not being delivered within
`TRACK_MAX_AGE_DAYS`). A Job or ShipVia missing from a later export keeps the stored customer
code and carrier. A FedEx status that is already old when first seen (first import, catching
up after downtime) is recorded but not announced. FedEx "shipment cancelled" sends nothing (a
voided label shows as cancelled).

**Sending emails.** Emails follow the design of Benson's existing order emails (green header,
progress tracker, order number, standard footer), in plain HTML with a plain-text version.
Just before sending, each queued email is checked again: it is skipped if the shipment was
deleted, its tracking number was voided or replaced, the account or static contact no longer
gets that email, a later update (such as "delivered") is already queued or sent, or it has waited
longer than `EMAIL_MAX_QUEUED_HOURS`. The current address from Pace is used (several addresses in
one field all receive it). If SendGrid is busy or down, the email is retried on the next run (up to
`EMAIL_MAX_ATTEMPTS`); a bad API key stops the run without using up any attempts. For testing with
real shipments, `EMAIL_REDIRECT_TO` sends everything to one address instead.
Replies go to the account's reply address (admin console, account page), else to
`EMAIL_REPLY_TO`, else to the from address. Benson wants every reply to bounce, so none is set:
replies go to no-reply@yourbenson.com, which a Microsoft 365 rule rejects. A dry run
(`npm run send -- --dry-run`) shows where each email's replies would go.
