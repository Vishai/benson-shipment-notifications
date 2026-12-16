#!/usr/bin/env bash
# Installs or updates the shipment notifications app on Ubuntu 24.04 (the steps of the README,
# "Running on the server"). Run it from the unpacked release:
#
#   tar -xzf shipments-<version>.tar.gz
#   sudo bash shipments-<version>/deploy/install.sh
#
# First install: Node.js 24 and PostgreSQL, the app user and folders, the database (its password
# is generated and written into .env), the tables, the Pace SFTP login, the services and timers,
# a first backup and an admin console user. Passwords are shown once, at the end.
# Update (run it again with a newer release): backs up the database, replaces the code, keeps
# /opt/shipments/.env and the data, applies new migrations and restarts the services.
#
# Options (environment variables): ADMIN_USER=<name> (default brandon), SKIP_SFTP=1.
set -euo pipefail

APP=/opt/shipments
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ME="${SUDO_USER:-root}"
ADMIN_USER="${ADMIN_USER:-brandon}"
DB_PLACEHOLDER=__DB_PASSWORD__
NOTES=()
SHOW_ONCE=()

say()  { printf '\n==> %s\n' "$*"; }
die()  { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }
note() { NOTES+=("$*"); }
as_app() { (cd "$APP" && runuser -u shipments -- /usr/bin/node --env-file=.env "$@"); }
psql_admin() { runuser -u postgres -- psql -X -q -v ON_ERROR_STOP=1 "$@"; }
node_major() { /usr/bin/node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

[[ $EUID -eq 0 ]] || die "run it with sudo: sudo bash $0"
[[ -f "$SRC/package.json" && -d "$SRC/src" && -d "$SRC/node_modules" ]] \
  || die "run it from the unpacked release (package.json, src and node_modules next to deploy/)"
. /etc/os-release
[[ "${ID:-}" == ubuntu ]] || die "this script is for Ubuntu (found ${PRETTY_NAME:-unknown})"
cd /   # so postgres and shipments can always read the working directory

UPDATE=no
[[ -f "$APP/package.json" ]] && UPDATE=yes

# --- System packages --------------------------------------------------------------------------
say "System packages (PostgreSQL, curl, openssl)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q ca-certificates curl gnupg openssl postgresql

if (( $(node_major) < 24 )); then
  say "Node.js 24 (NodeSource)"
  curl -fsSL https://deb.nodesource.com/setup_24.x -o /tmp/nodesource_setup.sh
  bash /tmp/nodesource_setup.sh
  rm -f /tmp/nodesource_setup.sh
  apt-get install -y -q nodejs
fi
(( $(node_major) >= 24 )) || die "Node.js 24 is not at /usr/bin/node"
echo "Node.js $(/usr/bin/node --version) at /usr/bin/node"

# --- App user and folders ---------------------------------------------------------------------
say "App user and folders"
id shipments &>/dev/null || useradd --system --home-dir "$APP" --no-create-home --shell /usr/sbin/nologin shipments
install -d -o root -g root -m 755 "$APP"
install -d -o shipments -g shipments -m 750 "$APP/data"
install -d -o shipments -g shipments -m 700 /var/backups/shipments

# --- Before an update: backup, stop ----------------------------------------------------------
if [[ $UPDATE == yes ]]; then
  if [[ -f /etc/systemd/system/shipments-backup.service ]]; then
    say "Backup before the update"
    systemctl start shipments-backup \
      || die "the backup failed, nothing was changed. See: journalctl -u shipments-backup -n 50"
  fi
  systemctl stop shipments-worker shipments-admin 2>/dev/null || true
fi

# --- Code -------------------------------------------------------------------------------------
say "Code to $APP"
for item in src node_modules deploy scripts assets package.json package-lock.json README.md .env.example; do
  [[ -e "$SRC/$item" ]] || continue
  rm -rf "${APP:?}/$item"
  cp -R "$SRC/$item" "$APP/$item"
  chown -R root:root "$APP/$item"
  chmod -R u=rwX,go=rX "$APP/$item"
done

# --- Settings ---------------------------------------------------------------------------------
say "Settings ($APP/.env)"
if [[ -f "$APP/.env" ]]; then
  echo "Keeping the existing $APP/.env (the release's .env is not used)."
else
  [[ -f "$SRC/.env" ]] || die "no .env in the release and none in $APP"
  install -o root -g shipments -m 640 "$SRC/.env" "$APP/.env"
  echo "Copied the release's .env."
fi
chown root:shipments "$APP/.env"
chmod 640 "$APP/.env"

# --- PostgreSQL -------------------------------------------------------------------------------
say "PostgreSQL: user and databases"
systemctl enable --now postgresql
role_exists=$(runuser -u postgres -- psql -X -tAc "SELECT 1 FROM pg_roles WHERE rolname = 'shipments'")
if grep -q "$DB_PLACEHOLDER" "$APP/.env"; then
  db_password=$(openssl rand -hex 24)
  if [[ "$role_exists" == 1 ]]; then verb=ALTER; else verb=CREATE; fi
  # Sent on stdin, so the password never appears in the process list.
  echo "$verb ROLE shipments WITH LOGIN PASSWORD '$db_password';" | psql_admin
  sed -i "s/$DB_PLACEHOLDER/$db_password/" "$APP/.env"
  unset db_password
  echo "Database password generated and written into $APP/.env."
elif [[ "$role_exists" != 1 ]]; then
  die "PostgreSQL has no user 'shipments' and $APP/.env has no $DB_PLACEHOLDER to create it with"
fi
for db in shipments shipments_restore_check; do
  if [[ "$(runuser -u postgres -- psql -X -tAc "SELECT 1 FROM pg_database WHERE datname = '$db'")" != 1 ]]; then
    runuser -u postgres -- createdb --owner=shipments --encoding=UTF8 --template=template0 "$db"
    echo "Created database $db."
  fi
done

say "Database tables (migrations)"
as_app src/db/migrate.js

# --- Pace upload login (SFTP) -----------------------------------------------------------------
if [[ "${SKIP_SFTP:-}" == 1 ]]; then
  note "Pace SFTP login skipped (SKIP_SFTP=1)."
else
  say "Pace upload login (SFTP)"
  if ! id pace &>/dev/null; then
    useradd --system --home-dir /srv/pace --no-create-home --shell /usr/sbin/nologin pace
    pace_password=$(openssl rand -base64 18)
    echo "pace:$pace_password" | chpasswd
    SHOW_ONCE+=("Pace SFTP login: user pace, password $pace_password")
    unset pace_password
  fi
  install -d -o root -g root -m 755 /srv/pace
  install -d -o pace -g shipments -m 2770 /srv/pace/inbox

  DROPIN=/etc/ssh/sshd_config.d/60-pace-sftp.conf
  MATCH_BLOCK='Match User pace
    ChrootDirectory /srv/pace
    ForceCommand internal-sftp -d /inbox -m 0640
    PasswordAuthentication yes
    AllowTcpForwarding no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTunnel no'
  mkdir -p /run/sshd
  # Good when the config is valid, pace gets the lock-in and the admin's own login doesn't.
  sshd_ok() {
    sshd -t || return 1
    local pace own
    pace=$(sshd -T -C user=pace,host=localhost,addr=127.0.0.1 | grep -E '^(chrootdirectory|forcecommand) ' || true)
    own=$(sshd -T -C "user=$ME,host=localhost,addr=127.0.0.1" | grep -E '^(chrootdirectory|forcecommand) ' || true)
    [[ "$pace" == *"chrootdirectory /srv/pace"* && "$pace" == *"forcecommand internal-sftp"* ]] || return 1
    [[ "$own" != *"/srv/pace"* && "$own" != *"internal-sftp"* ]]
  }
  if sshd_ok 2>/dev/null; then
    echo "SSH already set up for pace."
  else
    printf '%s\n' "$MATCH_BLOCK" > "$DROPIN"
    if sshd_ok; then
      systemctl reload-or-restart ssh
      echo "SSH: pace locked into /srv/pace (SFTP only); your own login is unchanged."
    else
      # Some setups end a Match block badly in a drop-in: put it at the end of sshd_config instead.
      rm -f "$DROPIN"
      cp -p /etc/ssh/sshd_config /etc/ssh/sshd_config.before-pace
      printf '\n%s\n' "$MATCH_BLOCK" >> /etc/ssh/sshd_config
      if sshd_ok; then
        systemctl reload-or-restart ssh
        echo "SSH: pace locked into /srv/pace (Match block at the end of /etc/ssh/sshd_config)."
      else
        cp -p /etc/ssh/sshd_config.before-pace /etc/ssh/sshd_config
        note "SSH NOT changed for pace: the checks failed, the old config is back. Set it up by hand (README, \"Pace upload login\")."
      fi
    fi
  fi
  pace_config=$(sshd -T -C user=pace,host=localhost,addr=127.0.0.1 2>/dev/null || true)
  if grep -qE '^(allowusers|allowgroups) ' <<<"$pace_config"; then
    note "sshd has AllowUsers/AllowGroups: add pace there, or Pace can't log in."
  fi
fi

# --- Services and timers ----------------------------------------------------------------------
say "Services and timers"
cp "$APP"/deploy/*.service "$APP"/deploy/*.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable shipments-worker shipments-admin shipments-monitor.timer shipments-backup.timer
systemctl restart shipments-worker shipments-admin
systemctl start shipments-monitor.timer shipments-backup.timer

if ! compgen -G "/var/backups/shipments/*.dump" > /dev/null; then
  say "First backup"
  if systemctl start shipments-backup; then
    echo "Backup OK: $(ls -1t /var/backups/shipments/*.dump 2>/dev/null | head -1)"
  else
    note "The first backup failed: journalctl -u shipments-backup -n 50"
  fi
fi

# --- Admin console user -----------------------------------------------------------------------
if [[ "$(as_app src/admin/users.js list)" == "No admin users yet." ]]; then
  say "Admin console user"
  admin_out=$(as_app src/admin/users.js add "$ADMIN_USER")
  SHOW_ONCE+=("Admin console: $(sed -n '1,2p' <<<"$admin_out" | tr '\n' ' ')")
  unset admin_out
fi

# --- Checks -----------------------------------------------------------------------------------
say "Checks"
sleep 5
for unit in shipments-worker shipments-admin; do
  if systemctl is-active --quiet "$unit"; then echo "$unit: running"
  else echo "$unit: NOT running"; note "$unit is not running: journalctl -u $unit -n 50"; fi
done
code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/login || true)
echo "Admin console on 127.0.0.1:8080: HTTP $code"
[[ "$code" == 200 ]] || note "The admin console didn't answer with 200 (got $code): journalctl -u shipments-admin -n 50"
fedex_out=$(cd "$APP" && timeout 60 runuser -u shipments -- /usr/bin/node --env-file=.env scripts/fedex-track-test.mjs 2>&1 || true)
if [[ "$fedex_out" == *"Token OK"* ]]; then
  echo "FedEx login: OK"
else
  note "FedEx login failed: cd $APP && sudo -u shipments node --env-file=.env scripts/fedex-track-test.mjs"
fi
echo "Email sending: EMAIL_MODE=$(grep -E '^EMAIL_MODE=' "$APP/.env" | cut -d= -f2), redirect to: $(grep -E '^EMAIL_REDIRECT_TO=' "$APP/.env" | cut -d= -f2)"

# --- Summary ----------------------------------------------------------------------------------
say "Done ($([[ $UPDATE == yes ]] && echo update || echo first install))"
for n in "${NOTES[@]}"; do echo "  ! $n"; done
if (( ${#SHOW_ONCE[@]} )); then
  echo
  echo "Shown only once; save them in your password manager now:"
  for s in "${SHOW_ONCE[@]}"; do echo "  $s"; done
fi
cat <<EOF

Next:
  - Admin console from your PC: ssh -L 8080:127.0.0.1:8080 $ME@<server>, then http://localhost:8080
  - Logs: journalctl -u shipments-worker -f
  - Delete the unpacked release and the .tar.gz from your home folder: its .env holds the keys.
EOF
