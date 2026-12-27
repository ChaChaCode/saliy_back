#!/usr/bin/env bash
# Install as a forced command for the GitHub Actions key, outside the checkout.
set -euo pipefail
umask 077
sha=${SSH_ORIGINAL_COMMAND:-}
[[ $sha =~ ^[0-9a-f]{40}$ ]] || exit 2
live="$HOME/apps/saliy_back"
releases="$HOME/releases/backend"
mkdir -p "$releases"
exec 9>"$releases/lock"
flock -w 900 9
cd "$live"
git fetch --quiet origin main
[[ $(git rev-parse FETCH_HEAD) == "$sha" ]] || { echo "Superseded by newer main"; exit 0; }
stage=$(mktemp -d "$releases/build.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
git archive "$sha" src prisma assets certs package.json package-lock.json .npmrc \
  nest-cli.json tsconfig.json tsconfig.build.json prisma.config.ts | tar -x -C "$stage"
(
  cd "$stage"
  npm ci --no-audit --no-fund
  npm run build
  test -s dist/main.js
)
head=$(git ls-remote origin refs/heads/main)
[[ ${head%%[[:space:]]*} == "$sha" ]] || { echo "Superseded during build"; exit 0; }
printf '%s\n' "$sha" > "$stage/.backend-revision"
old=$(mktemp -d "$releases/previous.XXXXXXXX")
changed=()
healthy() {
  for i in {1..30}; do
    if curl -fs --max-time 2 http://127.0.0.1:3000/api/health | grep -q '"service":"saliy-api"'; then
      return 0
    fi
    sleep 2
  done
  return 1
}
rollback() {
  trap - ERR HUP INT TERM
  echo "Restoring previous backend"
  for part in "${changed[@]}"; do
    if [[ -e "$live/$part" ]]; then mv "$live/$part" "$stage/$part"; fi
    if [[ -e "$old/$part" ]]; then mv "$old/$part" "$live/$part"; fi
  done
  pm2 restart saliy_back 9>&-
  healthy
  exit 1
}
trap rollback ERR HUP INT TERM
for part in dist node_modules assets certs package.json package-lock.json .backend-revision; do
  if [[ -e "$live/$part" ]]; then mv "$live/$part" "$old/$part"; fi
  changed+=("$part")
  mv "$stage/$part" "$live/$part"
done
pm2 restart saliy_back 9>&-
healthy
trap - ERR HUP INT TERM
echo "Healthy backend $sha"
# Keep one previous runtime. The checkout, .env, uploads and backups stay in place.
find "$releases" -maxdepth 1 -type d -name 'previous.????????' ! -path "$old" -exec rm -rf -- {} +
