#!/bin/sh
# Clone the thread's repository into its workspace once, then run the engine command Grove passed.
set -eu
if [ -n "${GROVE_REPOSITORY:-}" ] && [ ! -d /workspace/.git ]; then
	git clone --quiet "$GROVE_REPOSITORY" /workspace >&2
fi
# A plan thread must bill to the plan login: never let a stray key take over.
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN
# The account's long-lived token from `claude setup-token`, mounted read-only from its volume.
if [ -r /grove-account/oauth-token ]; then
	CLAUDE_CODE_OAUTH_TOKEN=$(cat /grove-account/oauth-token)
	export CLAUDE_CODE_OAUTH_TOKEN
fi
exec "$@"
