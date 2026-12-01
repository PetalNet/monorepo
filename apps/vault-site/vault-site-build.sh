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

# The content root links each top-level directory of the notes (dot directories such as .git and .obsidian stay
# out; top-level files are not notes) and adds the landing page, so nothing is written into the notes.
mkdir "$work/content"
for entry in "$notes"/*; do
	[ -d "$entry" ] || continue
	ln -s "$entry" "$work/content/$(basename "$entry")"
done
cp "$INDEX" "$work/content/index.md"

cat >"$work/quartz.config.yaml" <<EOF
extends: $CONFIG
configuration:
  baseUrl: ${VAULT_SITE_BASE_URL:-localhost}
EOF

cd "$work/quartz"
node quartz/bootstrap-cli.mjs build \
	--config "$work/quartz.config.yaml" \
	--directory "$work/content" \
	--output "$out" \
	--concurrency "${VAULT_SITE_CONCURRENCY:-2}"

# Runs from the Quartz copy so it resolves Quartz's hast packages.
cp "$SANITIZE" "$work/quartz/sanitize.ts"
node "$work/quartz/sanitize.ts" "$out"
