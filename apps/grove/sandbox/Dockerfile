# The image a claude engine account's threads run in: Node, git and Anthropic's unmodified
# Claude Code binary. Grove starts one container per thread from it (Docker-outside-of-Docker)
# and mounts the account's volume, which holds only its `claude setup-token` token, read-only at
# /grove-account; the login never enters the image.
FROM node:26-bookworm-slim@sha256:f17bfa4486587c0d959128f65173bdf7f93bec87814d18c01e9dfd45c8f6d748

ARG CLAUDE_CODE_VERSION=2.1.337

RUN apt-get update \
	&& apt-get install -y --no-install-recommends git ca-certificates openssh-client \
	&& rm -rf /var/lib/apt/lists/* \
	&& npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
	&& npm cache clean --force \
	&& mkdir -p /workspace /home/node/.claude /grove-account \
	&& chown node:node /workspace /home/node/.claude /grove-account

COPY --chmod=0755 entrypoint.sh /usr/local/bin/grove-entrypoint
COPY --chmod=0755 connect.sh /usr/local/bin/grove-connect
COPY --chmod=0755 egress.mjs /usr/local/bin/grove-egress

USER node
WORKDIR /workspace
ENV CLAUDE_CONFIG_DIR=/home/node/.claude
ENTRYPOINT ["/usr/local/bin/grove-entrypoint"]
