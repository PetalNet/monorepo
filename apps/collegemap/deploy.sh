#!/usr/bin/env bash
# Deploy collegemap-map:<sha> on .14 from an image build-image.sh already loaded; .14 never builds.
# Backs up the database, recreates the container and rolls back if it isn't healthy. From 202:
#   ssh docker@10.10.10.14 bash -s <main sha> < apps/collegemap/deploy.sh
# runtime.env (SESSION_SECRET, SIGNUP_CODE) and compose.prod.yaml (live port, network, external
# volume) stay in the release directory on .14.
set -euo pipefail
SHA=${1:?usage: deploy.sh <main sha>}
R=/home/docker/releases/collegemap
B=/home/docker/backups/collegemap
docker image inspect "collegemap-map:$SHA" >/dev/null 2>&1 \
	|| { echo "collegemap-map:$SHA is missing: run apps/collegemap/build-image.sh $SHA on 202" >&2; exit 1; }
cd "$R"
exec 9>.deploy.lock
flock -n 9
OLD=$(readlink current)
mkdir -p "$SHA/apps/collegemap"
curl -fsS "https://raw.githubusercontent.com/PetalNet/monorepo/$SHA/apps/collegemap/docker-compose.yml" \
	-o "$SHA/apps/collegemap/docker-compose.yml"
# --no-build: older releases' compose files still carry a build: section.
up() { COLLEGEMAP_REV=$1 docker compose -p collegemap --env-file runtime.env -f "$1/apps/collegemap/docker-compose.yml" -f compose.prod.yaml up -d --no-build; }

backup="$B/local.db.$(date -u +%Y%m%dT%H%M%SZ)-pre-${SHA:0:7}"
# A run that died after VACUUM INTO leaves this file behind, and VACUUM INTO refuses to overwrite it.
docker exec collegemap-map-1 rm -f /data/pre-deploy.db
docker exec collegemap-map-1 node -e 'const { createClient } = require("@libsql/client"); createClient({ url: "file:/data/local.db" }).execute("VACUUM INTO " + String.fromCharCode(39) + "/data/pre-deploy.db" + String.fromCharCode(39))'
docker cp collegemap-map-1:/data/pre-deploy.db "$backup"
docker exec collegemap-map-1 rm /data/pre-deploy.db
chmod 600 "$backup"
[ "$(sqlite3 "$backup" 'pragma integrity_check')" = ok ]
echo "backup: $backup"

trap 'rc=$?; if ((rc != 0)); then echo "deploy failed; restoring $OLD" >&2; up "$OLD"; fi' EXIT
up "$SHA"
ok=0
for _ in $(seq 1 30); do
	if [ "$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:4718/)" = 200 ] \
		&& [ "$(docker inspect -f '{{.Config.Image}}' collegemap-map-1)" = "collegemap-map:$SHA" ]; then ok=1; break; fi
	sleep 2
done
[ $ok = 1 ]
ln -sfn "$SHA" current
trap - EXIT
echo "deployed collegemap-map:$SHA (previous $OLD)"
