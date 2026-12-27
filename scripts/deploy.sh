#!/bin/sh
# Deploy the current commit to the NAS now, without waiting for its checks on GitHub.
#
#   scripts/deploy.sh [ssh-host]      (default host: synology-livingimpact, from ~/.ssh/config)
#
# Rarely needed: the NAS deploys every commit on main by itself once its checks pass. This also
# installs the current scripts/nas-auto-deploy.sh, which does the work in both cases, so run it
# after changing that script. The commit has to be on GitHub, because the NAS takes it from there.
# WAIT_MINUTES (default 30) caps the wait for a moment when the assistant is not in use; past it
# the wiki is left running as it was.
set -e

HOST=${1:-synology-livingimpact}
COMMIT=$(git rev-parse HEAD)

if ! git diff --quiet HEAD; then
  echo "Uncommitted changes; commit and push before deploying." >&2
  exit 1
fi

# Moved into place in one step, so a run that has already started keeps reading the old copy
git show HEAD:scripts/nas-auto-deploy.sh | ssh "$HOST" "cat > ~/aiwiki-auto-deploy.sh.new &&
  chmod 755 ~/aiwiki-auto-deploy.sh.new && mv -f ~/aiwiki-auto-deploy.sh.new ~/aiwiki-auto-deploy.sh"

echo "Deploying $COMMIT on $HOST (several minutes)"
ssh "$HOST" "WAIT_MINUTES=${WAIT_MINUTES:-30} ~/aiwiki-auto-deploy.sh $COMMIT"
