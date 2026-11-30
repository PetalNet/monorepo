#!/usr/bin/env bash
# The vault from a host that does not hold it. Every command runs over ssh on the host that does.
# After a command that writes, the claim and transcript indexes are copied here when they changed, so
# local readers such as a per-prompt recall hook never need the network.
#
# Usage: client.sh <vault command> [args...]   or   client.sh pull-index   or   client.sh tunnel [port]
# The env file ($VAULT_ENV, default ~/.config/vault/env) sets:
#   VAULT_HOST     ssh host that holds the vault
#   VAULT_REMOTE   path of vault.sh on that host
#   VAULT_REPLICA  local directory for the index copy (default ~/.local/share/vault)
#   VAULT_AGENT    the writing agent's name (default: the local user)
set -euo pipefail
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
set -a
# shellcheck disable=SC1090
. "${VAULT_ENV:-$HOME/.config/vault/env}"
set +a
replica=${VAULT_REPLICA:-$HOME/.local/share/vault}
# The writing agent is named here and carried across, so the op log records who asked.
remote() { "$SCRIPT_DIR/remote.sh" "$VAULT_HOST" env "VAULT_AGENT=${VAULT_AGENT:-$(id -un)}" "$VAULT_REMOTE" "$@"; }

# Each index on the vault host is replaced with one rename, so a plain read is a whole index. There
# are three: the claim index, rebuilt by every write, the transcript index, rebuilt only by a
# transcript ingest, and the memory index, rebuilt when the janet-memory checkout moves. A pull asks when each was built and copies only the ones that changed since the
# last copy (kept in index.built and transcripts.built).
pull() {
	local status=0
	mkdir -p "$replica"
	# One pull at a time: two overlapping ones could leave the older index under the newer stamp. A
	# lock left by a killed pull is cleared once it is older than any pull runs.
	find "$replica" -maxdepth 1 -name pull.lock -mmin +10 -exec rmdir {} + 2>/dev/null || true
	local waited=0
	until mkdir "$replica/pull.lock" 2>/dev/null; do
		[ "$waited" -ge 300 ] && break
		sleep 1
		waited=$((waited + 1))
	done
	# Set before the first remote call, so a pull killed at any point leaves no lock behind.
	unlock="rmdir $(printf '%q' "$replica/pull.lock") 2>/dev/null"
	# shellcheck disable=SC2064
	trap "$unlock" EXIT
	copy index.sqlite index.built || status=$?
	# A vault host without a transcript index (or too old to have one) leaves the copy as it is.
	copy transcripts.sqlite transcripts.built --transcripts || true
	copy memory.sqlite memory.built --memory || true
	rmdir "$replica/pull.lock" 2>/dev/null || true
	trap - EXIT
	return "$status"
}

# copy <file> <stamp file> [--transcripts | --memory]
copy() {
	local file=$1 stamp=$2 tmp built
	shift 2
	# A partial copy can outlive its pull (SIGKILL, or a second signal during the trap below), so
	# old ones are swept here. The age keeps a pull that is running now out of it.
	find "$replica" -maxdepth 1 -type f -name "$file.??????" -mmin +60 -delete 2>/dev/null || true
	# A vault host without `index-built` answers with an error; copy the whole index then.
	built=$(remote index-built "$@" 2>/dev/null) || built=
	if [ -n "$built" ] && [ -s "$replica/$file" ] &&
		[ "$built" = "$(cat "$replica/$stamp" 2>/dev/null)" ]; then
		return 0
	fi
	# No transcript or memory index on the vault host yet: nothing to copy.
	if [ "$#" -gt 0 ] && [ -z "$built" ]; then
		return 0
	fi
	tmp=$(mktemp "$replica/$file.XXXXXX")
	# A pull that is killed part way removes its partial copy. The path is expanded now, because
	# tmp is local and is out of scope when the trap runs.
	# shellcheck disable=SC2064
	trap "rm -f $(printf '%q' "$tmp"); $unlock" EXIT
	if remote index "$@" >"$tmp" && [ -s "$tmp" ]; then
		mv "$tmp" "$replica/$file"
		# Written after the copy: an index rebuilt in between is newer than this stamp says, and the
		# next pull copies it again.
		printf '%s\n' "$built" >"$replica/$stamp"
		# shellcheck disable=SC2064
		trap "$unlock" EXIT
	else
		rm -f "$tmp"
		# shellcheck disable=SC2064
		trap "$unlock" EXIT
		echo "vault: index copy failed; the local replica is stale" >&2
		return 1
	fi
}

case "${1:-}" in
pull-index)
	pull
	exit
	;;
tunnel)
	# Forwards the vault host's MCP port (`vault.sh serve`) here. Writes made over MCP do not pass
	# through this script, so the index copy is refreshed on a timer while the tunnel is up.
	port=${2:-7411}
	(while sleep 120; do pull || true; done) &
	refresher=$!
	trap 'kill "$refresher" 2>/dev/null' EXIT
	# Keepalives end a tunnel whose host went away, so its supervisor can start a new one.
	ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
		-o ExitOnForwardFailure=yes -N -L "127.0.0.1:$port:127.0.0.1:$port" "$VAULT_HOST"
	exit
	;;
research-run)
	# The run file lives on this host; send it as stdin.
	if [ -n "${2:-}" ]; then
		remote research-run <"$2" || exit
		pull || true
		exit
	fi
	;;
esac

status=0
remote "$@" || status=$?
case "${1:-}" in
remember | research-run | source | claim | reindex | migrate | transcripts) pull || true ;;
esac
exit "$status"
