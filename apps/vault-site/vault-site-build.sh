# vault-site-build NOTES OUT: renders the vault's notes tree NOTES (tier directories plus memory/) as a Quartz site in OUT.
# QUARTZ (the packaged Quartz tree), CONFIG and INDEX come from the Nix wrapper. VAULT_SITE_BASE_URL sets baseUrl
# (host and path, no scheme); VAULT_SITE_CONCURRENCY sets Quartz's worker threads (default 2, about 2 GB).
set -euo pipefail

if [ $# -ne 2 ]; then
	echo "usage: vault-site-build NOTES OUT" >&2
	exit 64
fi
notes=$(realpath "$1")
out=$(realpath -m "$2")

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Quartz transpiles itself into quartz/.quartz-cache under its working directory, so it runs from a writable copy.
mkdir "$work/quartz"
cp -R "$QUARTZ/." "$work/quartz/"
chmod -R u+w "$work/quartz"
rm -rf "$work/quartz/node_modules"
ln -s "$QUARTZ/node_modules" "$work/quartz/node_modules"

# The content root is a copy of the notes' top-level directories (dot files such as .git and .obsidian stay out;
# top-level files are not notes) plus the landing page. Topic pages get their claims written in (topics.ts), so the
# build works on the copy and never writes into the notes. The scripts run from the Quartz copy, so they resolve
# Quartz's own packages (yaml, hast).
mkdir "$work/content"
rsync -a --no-links --chmod=u+w --exclude='.*' --include='/*/' --exclude='/*' "$notes/" "$work/content/"
cp "$INDEX" "$work/content/index.md"
cp "$WORKSPACE/archive.ts" "$work/quartz/archive.ts"
node "$work/quartz/archive.ts" prepare "$work/content" "$work/archive.json"
cp "$TOPICS" "$work/quartz/topics.ts"
node "$work/quartz/topics.ts" "$work/content"

cat >"$work/quartz.config.yaml" <<EOF
extends: $CONFIG
configuration:
  baseUrl: ${VAULT_SITE_BASE_URL:-localhost}
EOF

cd "$work/quartz"
patch -p1 < "$WORKSPACE/quartz.patch"
cp "$WORKSPACE/workspace.css" quartz/styles/custom.scss
node quartz/bootstrap-cli.mjs build \
	--config "$work/quartz.config.yaml" \
	--directory "$work/content" \
	--output "$out" \
	--concurrency "${VAULT_SITE_CONCURRENCY:-2}"

cp "$SANITIZE" "$work/quartz/sanitize.ts"
node "$work/quartz/sanitize.ts" "$out"
node archive.ts redirects "$out" "$work/archive.json"
node_modules/.bin/esbuild "$WORKSPACE/workspace.ts" --bundle --format=esm --minify --outfile="$out/static/workspace.mjs"
node "$WORKSPACE/build.ts" "$out/static" "$work/content"
