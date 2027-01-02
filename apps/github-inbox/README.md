# GitHub inbox

GitHub notifications that say what happened: who pushed, commented, reviewed or merged since you last read the thread. Force-pushes open an interdiff that leaves out changes from the base branch. On a pull request you have reviewed, it starts at the commit you reviewed. A force-push that only rebases says so, and does not bring back a pull request you approved.

New commits link to their pages on GitHub. Comments show their first few lines, with quotes left out. Pictures load through GitHub, as they do there. Pull requests whose commits name an Amp thread get a button that opens it.

The page checks GitHub every minute, even in a hidden tab, and shows what arrived without a reload. It loads a thread again when it changed, or about every four minutes, so a label change can take that long to show. Tabs in the same browser share one load a minute, and checks that find nothing new cost no REST requests. That leaves room for about 450 threads within the 5,000 GraphQL points GitHub gives each person an hour. Every tool a person uses shares those points.

Marking a notification as read or done here does the same on GitHub. Checkboxes mark several at once, except any that changed since the list loaded. Following a link marks it as read.

On an issue, it also says who was assigned and who opened a pull request to close it, and shows what bots comment, such as a warning that the issue is stale. On pull requests, comments from bots and from agents that did not open it are left out. A bot that warns an open pull request is stale or inactive still shows; an agent such as CodeRabbit does not.

## Pages

"In flight" lists your own open pull requests, drafts included, with their reviews and checks. They do not need a notification to be there. Archived repositories are left out.

"Keeping tabs on" has the threads you subscribed to by hand. Everything from a repository you watch goes to the inbox instead. Security alerts have their own page.

"Agents" has what AI agents open. [`rules.ts`](src/lib/server/rules.ts) lists the well-known ones, and you can add your own on the page. A name ending in `[bot]` matches only the GitHub App of that name; any other name matches a user or an app. Each browser keeps its own list, so add your agents in every browser that syncs. An agent's comments on threads that others opened count as a bot's.

## Hidden notifications

The rules keep some notifications off every page. The first visit lists them, and changes nothing on GitHub until you approve the list. After that, the app marks hidden notifications as done or read on GitHub whenever it is open. Security alerts have their own page and are never cleared. A browser remembers the approval; another browser asks again.

[`src/lib/server/rules.ts`](src/lib/server/rules.ts) lists what never shows, which bots count as agents, whose pull requests show although a bot opened them, and which comments are ignored. An account whose name ends in `-bot` counts as a bot.

Watching a repository on GitHub tells the app that you help maintain it. There it leaves out pull requests labeled `status: waiting for author`, and ones where nobody has answered you. It also shows a pull request that someone else merged or closed, until you read it. No repository is named in the code.

Draft pull requests are marked as read and do not show until a person comments on them, reviews them, or asks you to review. Comments from bots do not count, except stale warnings, nor do yours on your own draft.

Actions notifications show only for runs that failed on `main` or `master`. An issue that a pull request closed is hidden when you have a notification for that pull request, unless something else happened on the issue.

## Sign-in

Anyone with a GitHub account can sign in, and sees only their own notifications. There is no database. The session and the GitHub token live in encrypted cookies, so signing out of one browser does not revoke the token; do that under [Authorized OAuth Apps](https://github.com/settings/applications).

Sign-in needs a GitHub **OAuth App**. GitHub App and fine-grained tokens cannot read notifications. The app asks for the `notifications` and `repo` scopes. GitHub has no read-only scope for private repositories. Organizations that restrict OAuth Apps must approve it before their private repositories load.

## Run it

[Register an OAuth App](https://github.com/settings/applications/new) with the callback URL `http://localhost:5173/api/auth/callback/github`. The machine also needs Git 2.40 or later. Then put these in `.env`:

```shell
BETTER_AUTH_URL=http://localhost:5173
BETTER_AUTH_SECRET= # openssl rand -base64 32
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET=
```

```shell
pnpm --filter @petalnet/github-inbox dev
```

## Deploy it

Merges to `main` publish `ghcr.io/petalnet/github-inbox`, tagged with the commit. It listens on port 3000. Set `BETTER_AUTH_URL` and `ORIGIN` to the public HTTPS origin, and register an OAuth App with that origin's callback URL. `/tmp/petalnet-github-inbox` caches Git repositories for interdiffs, and is safe to delete.

Set `PLAUSIBLE_ORIGIN` to count visits with a [Plausible](https://plausible.io) server. It receives the address of each page, and an interdiff's address names its repository.

Set `PUBLIC_GLITCHTIP_DSN` to report unexpected browser and server errors to a GlitchTip (or Sentry-compatible) server; leave it unset to disable error reporting. Set `GLITCHTIP_DSN` separately to use a distinct server-only DSN without exposing one to browsers, and `PUBLIC_GLITCHTIP_ENV` / `GLITCHTIP_ENV` to override the `production` environment label. Error reports strip cookies, auth and proxy headers, OAuth query parameters, and GitHub/Bearer tokens before leaving the app.

## AgentScan

Labels such as "Likely AI" come from [AgentScan](https://agentscan.tools)'s scoring package, which runs in this app on people's public GitHub activity. The app also downloads AgentScan's public list of reported accounts. It sends no names to AgentScan.
