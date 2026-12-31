#!/bin/bash
# Makes live.linkedtrust.us run what is on main, for trust_claim_backend and trust_claim together.
# Cron runs it every minute on the server; it does nothing unless main moved.
#
#   - waits for the "checks" workflow on GitHub to pass on both commits
#   - builds both in $WORK, away from what is running
#   - holds while a database migration is not applied: it never applies one
#   - swaps both in, restarts, opens the main pages; if one doesn't open, puts the previous build back
#
# Log: $WORK/deploy.log. A commit that failed is not tried again: push a fix, or delete $WORK/failed.
# To stop deploys: touch $WORK/paused

main() {
set -uo pipefail
export PATH=${DEPLOY_PATH:-/usr/local/bin:/usr/bin:/bin}
WORK=${WORK:-/data/deploy}
BE=${BE:-/data/trust_claim_backend}
FE=${FE:-/data/trust_claim}
WWW=${WWW:-/var/www/trust_claim}
SITE=${SITE:-https://live.linkedtrust.us}
HEALTH=${HEALTH:-http://127.0.0.1:9000/health}
APP=${APP:-trust-claim-backend}
GITHUB=${GITHUB:-https://api.github.com/repos/Whats-Cookin}
PAGES=${PAGES:-"endorsement testimonial testimonial-nonprofit letter feed badge.js api/feed .well-known/openid-configuration"}

mkdir -p "$WORK"
exec 9>"$WORK/lock"; flock -n 9 || exit 0
[ -e "$WORK/paused" ] && exit 0

say() { echo "$(date -u +%FT%TZ) $*" >> "$WORK/deploy.log"; }
# The same line is not logged again every minute.
hold() { [ "$(cat "$WORK/holding" 2>/dev/null)" = "$*" ] || { say "$*"; echo "$*" > "$WORK/holding"; }; exit 0; }
fail() { say "FAILED $1"; echo "$pair" >> "$WORK/failed"; exit 1; }

git -C "$BE" fetch -q origin main && git -C "$FE" fetch -q origin main || hold "can't fetch from GitHub"
be=$(git -C "$BE" rev-parse origin/main); fe=$(git -C "$FE" rev-parse origin/main)
be0=$(git -C "$BE" rev-parse HEAD); fe0=$(git -C "$FE" rev-parse HEAD)
[ "$be" = "$be0" ] && [ "$fe" = "$fe0" ] && exit 0
pair="$be $fe"
grep -qxF "$pair" "$WORK/failed" 2>/dev/null && exit 0

for d in "$BE" "$FE"; do
  [ -z "$(git -C "$d" status --porcelain --untracked-files=no)" ] || hold "holding: $d has changes that are not committed"
done

checked() { # repo commit
  [ -e "$WORK/passed-$2" ] && return
  local result
  result=$(curl -sf -m 20 "$GITHUB/$1/actions/workflows/checks.yml/runs?head_sha=$2&per_page=1" |
    python3 -c 'import json,sys; r=json.load(sys.stdin)["workflow_runs"]; print((r[0]["conclusion"] or "running") if r else "not started")') || result="no answer"
  case $result in
    success) touch "$WORK/passed-$2" ;;
    failure|cancelled|timed_out|startup_failure) hold "holding: checks on $1 ${2:0:7}: $result" ;;
    *) hold "waiting for checks on $1 ${2:0:7}" ;;
  esac
}
checked trust_claim_backend "$be"; checked trust_claim "$fe"

build() {
  set -e
  local r d
  for r in backend frontend; do
    d=$BE; c=$be; [ $r = frontend ] && { d=$FE; c=$fe; }
    [ -e "$WORK/$r/.git" ] || git -C "$d" worktree add -q --detach "$WORK/$r" "$c"
    git -C "$WORK/$r" checkout -q --force --detach "$c"
    find "$d" -maxdepth 1 -name '.env' -o -maxdepth 1 -name '.env.local' -o -maxdepth 1 -name '.env.production' | xargs -r cp -pt "$WORK/$r"
  done
  cd "$WORK/backend"; rm -rf build
  yarn install --frozen-lockfile --production=false; npx prisma generate; npx tsc
  cd "$WORK/frontend"; yarn install --frozen-lockfile --production=false; yarn build
  test -s "$WORK/backend/build/index.js"; test -s "$WORK/frontend/dist/index.html"
}
if [ "$(cat "$WORK/built" 2>/dev/null)" != "$pair" ]; then
  say "building backend ${be:0:7}, frontend ${fe:0:7}"
  # Not in an if or with ||: bash drops set -e there.
  ( build ) > "$WORK/build.log" 2>&1; [ $? = 0 ] || fail "build: see $WORK/build.log"
  echo "$pair" > "$WORK/built"
fi

( cd "$WORK/backend" && npx prisma migrate status ) > "$WORK/migrate.log" 2>&1 ||
  hold "holding: the database is not ready for backend ${be:0:7}: see $WORK/migrate.log"

rm -f "$WORK/holding"
restart() {
  pm2 restart "$APP" > /dev/null || return 1
  for _ in $(seq 40); do sleep 0.5; curl -sf -m 3 -o /dev/null "$HEALTH" && return 0; done
  return 1
}
pages() {
  local p bad=0
  for p in $PAGES; do curl -sfL -m 20 --retry 2 -o /dev/null "$SITE/$p" || { say "doesn't open: /$p"; bad=1; }; done
  curl -s -m 20 "$SITE/" | cmp -s - "$WWW/index.html" || { say "the site doesn't give the frontend in $WWW"; bad=1; }
  return $bad
}

prev=$WORK/previous
rm -rf "$prev"; mkdir -p "$prev"
cp -a "$WWW" "$prev/www" && cp -a "$BE/build" "$prev/build" || fail "keeping a copy of the previous build"

back() {
  say "putting back backend ${be0:0:7}, frontend ${fe0:0:7}"
  git -C "$BE" reset -q --keep "$be0"; git -C "$FE" reset -q --keep "$fe0"
  if [ -d "$prev/node_modules" ]; then mv "$BE/node_modules" "$prev/node_modules.failed"; mv "$prev/node_modules" "$BE/node_modules"; fi
  rsync -a --delete "$prev/build/" "$BE/build/"
  rsync -a "$prev/www/" "$WWW/"
  if restart && pages; then say "back on the previous build"; else say "THE PREVIOUS BUILD DOESN'T OPEN EITHER"; fi
}

swap() {
  rm -rf "$BE/node_modules.next" && cp -a "$WORK/backend/node_modules" "$BE/node_modules.next" &&
  git -C "$BE" reset -q --keep "$be" && git -C "$FE" reset -q --keep "$fe" &&
  mv "$BE/node_modules" "$prev/node_modules" &&
  mv "$BE/node_modules.next" "$BE/node_modules" &&
  rsync -a --delete "$WORK/backend/build/" "$BE/build/" &&
  rsync -a "$WORK/frontend/dist/" "$WWW/"
}
if swap && restart && pages; then
  rm -f "$WORK"/passed-*
  say "live: backend ${be:0:7}, frontend ${fe:0:7}"
else
  back
  fail "backend ${be:0:7}, frontend ${fe:0:7}"
fi
}
main "$@"
exit
