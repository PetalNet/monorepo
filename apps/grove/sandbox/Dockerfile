# The image a claude engine account's threads run in: Node, git and Anthropic's unmodified
# Claude Code binary. Grove starts one container per thread from it (Docker-outside-of-Docker)
# and mounts the account's config volume at /home/node/.claude; the login never enters the image.
FROM node:24-bookworm-slim

ARG CLAUDE_CODE_VERSION=2.1.337

RUN apt-get update \
	&& apt-get install -y --no-install-recommends git ca-certificates openssh-client \
	&& rm -rf /var/lib/apt/lists/* \
	&& npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
	&& npm cache clean --force \
	&& mkdir -p /workspace /home/node/.claude \
	&& chown node:node /workspace /home/node/.claude

COPY --chmod=0755 entrypoint.sh /usr/local/bin/grove-entrypoint

USER node
WORKDIR /workspace
ENV CLAUDE_CONFIG_DIR=/home/node/.claude
ENTRYPOINT ["/usr/local/bin/grove-entrypoint"]
