#!/bin/sh
# Connect a claude engine account: run the unmodified `claude setup-token` (a terminal UI, so it
# gets a pseudo-terminal), relay its text as plain lines with any token masked, and store the
# long-lived token it prints in the account volume. Threads get the token from that volume through a
# read-only mount; it never passes through Grove.
set -eu
umask 077
token_file=/grove-account/oauth-token
raw=$(mktemp)
trap 'rm -f "$raw"' EXIT

# A background job's stdin is /dev/null unless it is redirected from a saved descriptor.
exec 3<&0
script -qfec "stty cols 1000; claude setup-token" /dev/null <&3 >"$raw" 2>&1 &
engine=$!

# Cursor moves between words become spaces, other escape sequences go, and each carriage return
# starts a new line. Blank, repeated and spinner lines are dropped, so what remains after a pasted
# code is claude's answer to it. mawk reads line by line only when interactive.
tail -n +1 -f --pid="$engine" "$raw" |
	sed -u \
		-e 's/\x1b\][^\x07]*\x07//g' \
		-e 's/\x1b\[[0-9]*G/ /g' \
		-e 's/\x1b[[(][0-9;?<>=]*[A-Za-z@]//g' \
		-e 's/\x1b[0-9A-Za-z=>]//g' \
		-e 's/[\x00-\x08\x0e-\x1f]//g' \
		-e 's/sk-ant-[A-Za-z0-9_-]*/[token]/g' \
		-e 's/\r/\n/g' |
	awk -W interactive '
		{ sub(/^ +/, ""); sub(/ +$/, "") }
		$0 == "" || $0 == last || $0 ~ /^(\*|✶|✢|✳|✻|✽|·|>)( |$)/ { next }
		{ print; fflush(); last = $0 }
	' &

token=
while kill -0 "$engine" 2>/dev/null; do
	if grep -aq 'sk-ant-oat' "$raw"; then
		# Let the rest of the token's line arrive, then stop claude rather than wait on its UI.
		sleep 1
		token=$(grep -ao 'sk-ant-oat[0-9]*-[A-Za-z0-9_-]*' "$raw" | tail -n 1)
		kill "$engine" 2>/dev/null || true
		break
	fi
	sleep 0.2
done
[ -n "$token" ] || token=$(grep -ao 'sk-ant-oat[0-9]*-[A-Za-z0-9_-]*' "$raw" | tail -n 1 || true)

if [ -z "$token" ]; then
	echo "grove: claude setup-token ended without a token" >&2
	exit 1
fi
printf '%s\n' "$token" >"$token_file.new"
mv "$token_file.new" "$token_file"
echo "grove: token stored"
