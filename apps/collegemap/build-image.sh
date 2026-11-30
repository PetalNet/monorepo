#!/usr/bin/env bash
# Build collegemap-map:<sha> on 202 with podman and load it into .14's docker. .14 never builds
# images: its disk is shared by every lab app and each build leaves cache behind. Then run deploy.sh.
#   apps/collegemap/build-image.sh <main sha>
set -euo pipefail
SHA=${1:?usage: build-image.sh <main sha>}
DOT14=${DOT14:-docker@10.10.10.14}
repo=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
git -C "$repo" fetch -q origin main
git -C "$repo" merge-base --is-ancestor "$SHA" origin/main || { echo "$SHA is not on origin/main" >&2; exit 1; }
SHA=$(git -C "$repo" rev-parse "$SHA^{commit}")
# Build from the commit itself, not the working tree, so local edits can't reach the image.
# --layers=false: keep no build-stage or cache images on 202.
src=$(mktemp -d); trap 'rm -rf "$src"' EXIT
git -C "$repo" archive "$SHA" | tar -x -C "$src"
# The docker.io/library/ name loads into docker as plain collegemap-map:<sha>.
tag=docker.io/library/collegemap-map:$SHA
podman build --pull=newer --layers=false -f "$src/apps/collegemap/Dockerfile" \
	--label org.opencontainers.image.revision="$SHA" -t "$tag" "$src"
podman save --format docker-archive "$tag" | ssh "$DOT14" docker load
podman rmi "$tag" >/dev/null
echo "loaded collegemap-map:$SHA on $DOT14; now run: ssh $DOT14 bash -s $SHA < apps/collegemap/deploy.sh"
