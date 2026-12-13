# syntax=docker/dockerfile:1
# docketship#101: the hub in a container. The image runs the published package; it does not build from this repo.
# The agents stay on the machines: they need that machine's T3 Code, Claude Code and gh.
FROM node:24-bookworm-slim

ARG DOCKETSHIP_VERSION=0.1.1
# Empty: install docketship@${DOCKETSHIP_VERSION} from the registry. Local checks pass a tarball under docker/pack/.
ARG DOCKETSHIP_PACKAGE=

RUN --mount=type=bind,source=docker,target=/docker \
    npm install -g "${DOCKETSHIP_PACKAGE:-docketship@${DOCKETSHIP_VERSION}}" \
    && npm cache clean --force

COPY docker/healthcheck.mjs /usr/local/lib/docketship/healthcheck.mjs

# The two named volumes mount here. A new volume copies this ownership on first use, so the node user can write to it.
RUN mkdir -p /home/node/.config/docketship /home/node/.local/state/docketship \
    && chown -R node:node /home/node/.config /home/node/.local

USER node
ENV DOCKETSHIP_STATE_URL=sqlite:/home/node/.local/state/docketship/hub-state.sqlite

# Without --host the hub binds 127.0.0.1 inside the container and the port mapping cannot reach it.
# The compose file keeps the host side of the mapping on loopback.
EXPOSE 8977
HEALTHCHECK --interval=30s --timeout=6s --start-period=60s --retries=3 CMD ["node", "/usr/local/lib/docketship/healthcheck.mjs"]
CMD ["docketship", "hub", "serve", "--host", "0.0.0.0"]
