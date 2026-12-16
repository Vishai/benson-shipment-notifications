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

On the server, install PostgreSQL from Ubuntu's packages and create the database:

```
sudo -u postgres createuser --pwprompt shipments
sudo -u postgres createdb --owner=shipments --encoding=UTF8 --template=template0 shipments
```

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
scripts/             one-off tools
test/                tests
data/                inbox, local PostgreSQL, email previews (not committed)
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
  which events. One account is the default (Main).
- **account_customer_codes**: which Pace customer codes belong to which account. Unmapped codes
  use the default account.
- **static_contacts**: people who get notifications for every shipment of their account.
- **import_files**: processed export files, by content hash, so a file is never imported twice.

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
