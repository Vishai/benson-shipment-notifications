#!/usr/bin/env bash
# Builds the release package for the server, on a PC (Git Bash on Windows, or Linux/macOS):
#
#   bash scripts/build-release.sh      ->  data/release/shipments-<date>-<commit>.tar.gz
#
# It holds the committed code (git HEAD, so uncommitted changes are left out), the production
# node_modules (pure JavaScript, so a PC build runs on the server), and .env.server from this
# folder (git-ignored) as .env, readable by its owner only. On the server:
#
#   tar -xzf shipments-<version>.tar.gz && sudo bash shipments-<version>/deploy/install.sh
set -euo pipefail
cd "$(dirname "$0")/.."

commit=$(git rev-parse --short HEAD)
name="shipments-$(date +%Y-%m-%d)-$commit"
out=data/release
build="$out/$name"
parts=(src deploy assets scripts package.json package-lock.json README.md .env.example)

if [[ -n "$(git status --porcelain -- "${parts[@]}")" ]]; then
  echo "Note: uncommitted changes are not in the package (it is built from $commit)."
fi
rm -rf "$build" "$out/$name.tar" "$out/$name.tar.gz"
mkdir -p "$build"
git -c core.autocrlf=false archive HEAD "${parts[@]}" | tar -x -C "$build"
(cd "$build" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error)
echo "$commit $(git log -1 --format=%cs HEAD)" > "$build/VERSION"

if [[ -f .env.server ]]; then
  tr -d '\r' < .env.server > "$build/.env"
else
  echo "Note: no .env.server here, so the package has no .env (install.sh needs one on a first install)."
fi

# Relative paths only: GNU tar reads "C:/..." as a remote host.
(
  cd "$out"
  tar -cf "$name.tar" --owner=0 --group=0 --exclude="$name/.env" "$name"
  if [[ -f "$name/.env" ]]; then tar -rf "$name.tar" --owner=0 --group=0 --mode=600 "$name/.env"; fi
  gzip -9f "$name.tar"
)
rm -rf "$build"
echo "Built $out/$name.tar.gz ($(du -h "$out/$name.tar.gz" | cut -f1)). It holds the keys from .env.server: copy it to the server only."
