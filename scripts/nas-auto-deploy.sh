#!/bin/bash
# Keeps the wiki on the NAS up to date with GitHub.
#
#   nas-auto-deploy.sh            deploy the newest commit that passed its checks, if not running yet
#   nas-auto-deploy.sh <commit>   deploy this commit now, checks or not (used by scripts/deploy.sh)
#
# Installed on the NAS as ~/aiwiki-auto-deploy.sh and started every 2 minutes by the checker the
# other apps use (~/auto-deploy-check.sh), as jhwblender rather than root. This copy is the source:
# the NAS does not pick up changes to it by itself, but scripts/deploy.sh installs it.
#
# GitHub moves the ci-passed branch to a commit on main once its checks pass
# (.github/workflows/ci.yml). The new version is built while the old one keeps running, and the
# switch waits for a moment when the assistant is not in use (scripts/wait-quiet.mjs). It has a
# lock of its own, so that wait never holds up the other apps.
#
# Events go to ~/aiwiki-auto-deploy.log; nothing is logged when there is nothing to do.
# State in ~/.autodeploy: aiwiki.deployed (commit running), aiwiki.failed ("<commit> <epoch>"),
# aiwiki.fetchfail (GitHub unreachable, logged once), aiwiki.ciwait (commit reported as waiting).
export PATH=/usr/local/bin:/bin:/usr/bin:/sbin:/usr/sbin
export GIT_TERMINAL_PROMPT=0

HOME_DIR=/volume1/homes/jhwblender
LOG_FILE=$HOME_DIR/aiwiki-auto-deploy.log
STATE=$HOME_DIR/.autodeploy/aiwiki
DIR=/volume1/docker/aiwiki
REPO=$DIR/repo.git
SRC=$DIR/src
URL=https://github.com/jhwblender/aiwiki.git
RETRY_AFTER=600   # seconds before trying a commit that failed again
WANTED=$1

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$LOG_FILE"
  if [ -n "$WANTED" ]; then echo "$1"; fi
}

last_lines() { tail -n 8 | tr '\n' '|'; }

fail() {
  log "ERROR: $1"
  echo "$target $(date +%s)" > "$STATE.failed"
  exit 1
}

mkdir -p "$(dirname "$STATE")" || exit 1
exec 8>"$STATE.lock"
if ! flock -n 8; then
  [ -z "$WANTED" ] && exit 0
  echo "An update is already under way; see $LOG_FILE" >&2
  exit 1
fi
[ "$(stat -c %s "$LOG_FILE" 2>/dev/null || echo 0)" -gt 1048576 ] && mv -f "$LOG_FILE" "$LOG_FILE.1"

[ -d "$REPO" ] || git init -q --bare "$REPO" || exit 1
if ! out=$(timeout 60 git -C "$REPO" fetch -q --prune "$URL" '+refs/heads/*:refs/heads/*' 2>&1); then
  [ -e "$STATE.fetchfail" ] && [ -z "$WANTED" ] || log "ERROR: cannot reach GitHub: $(echo "$out" | last_lines)"
  touch "$STATE.fetchfail"
  exit 1
fi
if [ -e "$STATE.fetchfail" ]; then rm -f "$STATE.fetchfail"; log "GitHub can be reached again"; fi

deployed=$(cat "$STATE.deployed" 2>/dev/null)
if [ -n "$WANTED" ]; then
  if ! target=$(git -C "$REPO" rev-parse -q --verify "$WANTED^{commit}"); then
    echo "$WANTED is not on GitHub; push it first" >&2
    exit 1
  fi
else
  target=$(git -C "$REPO" rev-parse -q --verify refs/heads/ci-passed) || exit 0
  main=$(git -C "$REPO" rev-parse -q --verify refs/heads/main)
  if [ "$main" != "$target" ] && [ "$main" != "$deployed" ] && [ "$(cat "$STATE.ciwait" 2>/dev/null)" != "$main" ]; then
    log "main ${main:0:7} is waiting for its checks, or failed them"
    echo "$main" > "$STATE.ciwait"
  fi
  # Nothing new, or what runs is already newer (deployed by hand): never go back
  if [ -n "$deployed" ] && git -C "$REPO" merge-base --is-ancestor "$target" "$deployed" 2>/dev/null; then exit 0; fi
  if [ -e "$STATE.failed" ]; then
    read -r failed_commit failed_at < "$STATE.failed"
    [ "$failed_commit" = "$target" ] && [ $(($(date +%s) - failed_at)) -lt "$RETRY_AFTER" ] && exit 0
  fi
fi

log "building ${target:0:7}: $(git -C "$REPO" log -1 --format=%s "$target")"
set -o pipefail
rm -rf "$SRC.new"
mkdir -p "$SRC.new" || fail "cannot write to $DIR"
git -C "$REPO" archive --format=tar "$target" | tar -x -C "$SRC.new" || fail "cannot unpack ${target:0:7}"
echo "$target" > "$SRC.new/DEPLOYED_COMMIT"
rm -rf "$SRC" && mv "$SRC.new" "$SRC" || fail "cannot replace $SRC"

cd "$DIR" || fail "cannot open $DIR"
out=$(timeout 1800 docker compose build app 2>&1 8>&-) || fail "build of ${target:0:7} failed: $(echo "$out" | last_lines)"

if [ "$(docker inspect -f '{{.State.Running}}' aiwiki_app 2>/dev/null)" = true ]; then
  log "built; waiting for the assistant to be free"
  out=$(docker exec -i -e WAIT_MINUTES="${WAIT_MINUTES:-30}" aiwiki_app node --input-type=module - \
    < "$SRC/scripts/wait-quiet.mjs" 2>&1) || fail "${target:0:7} is built but not running yet: $(echo "$out" | last_lines)"
fi

out=$(docker compose up -d app 2>&1 8>&-) || fail "restart failed: $(echo "$out" | last_lines)"
# Applied from here on: building the same commit again would not fix one that does not start
echo "$target" > "$STATE.deployed"
rm -f "$STATE.failed"
for _ in $(seq 1 60); do
  if [ "$(docker inspect -f '{{.State.Health.Status}}' aiwiki_app)" = healthy ]; then
    docker image prune -f >/dev/null 2>&1
    log "the wiki is up on ${target:0:7}"
    exit 0
  fi
  sleep 3
done
log "ERROR: ${target:0:7} was started but did not come up: $(docker logs --tail 40 aiwiki_app 2>&1 | last_lines)"
exit 1
