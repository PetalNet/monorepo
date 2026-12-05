#!/usr/bin/env bash
# Signs in as the grove-smoke test user on a deployed Grove, for live checks only.
#
#   tools/grove-smoke-session.sh <ssh-host> mint     # provision grove-smoke, print a 10-minute cookie
#   tools/grove-smoke-session.sh <ssh-host> revoke   # delete every grove-smoke session
#
# grove-smoke is a test actor (grove_test_actors): it holds only thread.* capabilities, may start
# threads only on fake engine accounts, and sees only its own threads. Never mint a session for a
# real person this way. Send the printed value as the `__Secure-better-auth.session_token` cookie
# and run `revoke` when the check is done.
set -euo pipefail

host=${1:?usage: grove-smoke-session.sh <ssh-host> mint|revoke}
action=${2:?usage: grove-smoke-session.sh <ssh-host> mint|revoke}

case "$action" in
	mint | revoke) ;;
	*)
		echo "unknown action: $action" >&2
		exit 64
		;;
esac

ssh "$host" bash -s -- "$action" <<'REMOTE'
set -euo pipefail
action=$1
psql() { docker exec -i grove-postgres psql -U grove -d grove -v ON_ERROR_STOP=1 -qtA "$@"; }

if [ "$action" = revoke ]; then
	psql -c "delete from session where \"userId\" = 'grove-smoke'"
	echo "revoked" >&2
	exit 0
fi

# Each Grove session lasts 7 days and refreshes on use; Grove ends a test actor's session 10 minutes
# after it was minted (TEST_SESSION_LIFETIME_MS), whatever its expiry says.

# The browser identity's issuer is the configured OIDC issuer without trailing slashes.
issuer=$(docker exec grove node -e 'process.stdout.write(process.env.GROVE_OIDC_ISSUER.replace(/\/+$/, ""))')
token=$(docker exec grove node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')

psql -v issuer="$issuer" -v token="$token" <<'SQL'
begin;
insert into "user" (id, name, email, "emailVerified")
	values ('grove-smoke', 'Grove smoke', 'grove-smoke@grove.invalid', true)
	on conflict (id) do nothing;
insert into account (id, "userId", "accountId", "providerId")
	values ('grove-smoke', 'grove-smoke', 'grove-smoke', 'grove-oidc')
	on conflict (id) do nothing;
-- The actor and its identity exist before the first sign-in, so sign-in never grants it the
-- default person capabilities.
insert into grove_actors (id, kind, name) values ('person-grove-smoke', 'person', 'Grove smoke')
	on conflict (id) do nothing;
insert into grove_test_actors (actor_id) values ('person-grove-smoke') on conflict do nothing;
insert into grove_persons (actor_id, better_auth_user_id) values ('person-grove-smoke', 'grove-smoke')
	on conflict do nothing;
insert into grove_external_identities (actor_id, issuer, subject, use)
	values ('person-grove-smoke', :'issuer', 'grove-smoke', 'browser')
	on conflict do nothing;
delete from grove_actor_capabilities
	where actor_id = 'person-grove-smoke' and capability not like 'thread.%';
insert into grove_actor_capabilities (actor_id, capability)
	select 'person-grove-smoke', c from unnest(array[
		'thread.accounts', 'thread.create', 'thread.list',
		'thread.events', 'thread.message', 'thread.stop'
	]) as c
	on conflict do nothing;
-- Every insert above is a no-op when its row exists, so make sure each one points at the test
-- actor: if grove-smoke were ever bound to another actor, the session would run as that actor.
set local grove.issuer to :'issuer';
do $$
begin
	if (select "userId" from account where "providerId" = 'grove-oidc' and "accountId" = 'grove-smoke')
			is distinct from 'grove-smoke'
		or (select actor_id from grove_persons where better_auth_user_id = 'grove-smoke')
			is distinct from 'person-grove-smoke'
		or (select actor_id from grove_external_identities
				where issuer = current_setting('grove.issuer') and subject = 'grove-smoke')
			is distinct from 'person-grove-smoke'
		or not exists (select from grove_test_actors where actor_id = 'person-grove-smoke')
	then
		raise exception 'grove-smoke is bound to something other than the test actor person-grove-smoke';
	end if;
end
$$;
insert into session (id, "userId", token, "expiresAt")
	values (gen_random_uuid()::text, 'grove-smoke', :'token', now() + interval '10 minutes');
commit;
SQL

# Better Auth signs the cookie with HMAC-SHA256 of the token, base64-encoded.
docker exec -e TOKEN="$token" grove node -e '
const { createHmac } = require("node:crypto");
const token = process.env.TOKEN;
const signature = createHmac("sha256", process.env.BETTER_AUTH_SECRET).update(token).digest("base64");
process.stdout.write(encodeURIComponent(`${token}.${signature}`) + "\n");
'
REMOTE
