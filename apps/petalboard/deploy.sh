#!/usr/bin/env bash
# Deploy petalboard:<sha> on .14 from an image build-image.sh already loaded; .14 never builds.
# Backs up the database, recreates the container and rolls back if it isn't healthy. From 202:
#   ssh docker@10.10.10.14 bash -s <main sha> < apps/petalboard/deploy.sh
set -euo pipefail
SHA=${1:?usage: deploy.sh <main sha>}
R=/home/docker/releases/petalboard
B=/home/docker/backups/petalboard
docker image inspect "petalboard:$SHA" >/dev/null 2>&1 \
	|| { echo "petalboard:$SHA is missing: run apps/petalboard/build-image.sh $SHA on 202" >&2; exit 1; }
cd "$R"
exec 9>.deploy.lock
flock -n 9
OLD=$(readlink current)
mkdir -p "$SHA/apps/petalboard"
curl -fsS "https://raw.githubusercontent.com/PetalNet/monorepo/$SHA/apps/petalboard/compose.yaml" \
	-o "$SHA/apps/petalboard/compose.yaml"
up() { MONOREPO_SHA=$1 PETALBOARD_ENV_FILE="$R/runtime.env" docker compose -f "$R/$1/apps/petalboard/compose.yaml" up -d; }

backup="$B/dev-$(date -u +%Y%m%dT%H%M%SZ)-pre-${SHA:0:7}.db"
# A run that died after VACUUM INTO leaves this file behind, and VACUUM INTO refuses to overwrite it.
docker exec petalboard-app rm -f /app/data/pre-deploy.db
docker exec petalboard-app node -e 'const q = String.fromCharCode(39); new (require("node:sqlite").DatabaseSync)("/app/data/dev.db").exec("VACUUM INTO " + q + process.argv[1] + q)' /app/data/pre-deploy.db
docker cp petalboard-app:/app/data/pre-deploy.db "$backup"
docker exec petalboard-app rm /app/data/pre-deploy.db
chmod 600 "$backup"
[ "$(sqlite3 "$backup" 'pragma integrity_check')" = ok ]
echo "backup: $backup"

trap 'rc=$?; if ((rc != 0)); then echo "deploy failed; restoring $OLD" >&2; up "$OLD"; fi' EXIT
up "$SHA"
s=unknown
for _ in $(seq 1 40); do
	s=$(docker inspect -f '{{.State.Health.Status}}' petalboard-app)
	[ "$s" = healthy ] && break
	sleep 5
done
# Two commands, not an && list: set -e ignores a failure on the left of &&, which would skip the rollback.
[ "$s" = healthy ]
[ "$(docker inspect -f '{{.Config.Image}}' petalboard-app)" = "petalboard:$SHA" ]
ln -sfn "$SHA" current
trap - EXIT
echo "deployed petalboard:$SHA (previous $OLD)"
