# syntax=docker/dockerfile:1.7

# 1.4.0 restores response-close notification after a consumed POST body, which
# agent-stream cancellation requires (covered by the real-socket regression).
FROM oven/bun:1.4.0 AS app
WORKDIR /app

ENV HUSKY=0
ARG BUILD_REVISION=unknown
ENV BUILD_REVISION=${BUILD_REVISION}

# tinychat's root `postinstall` shells out to `node`
# (packages/client/scripts/fix-web-wasm-init.mjs and
# packages/server/scripts/fix-wasm-esm.mjs). The oven/bun image does not ship
# Node, so install it before `bun install` or the install step fails.
# libzstd1, openssl, libc and shadow (login.defs, passwd) packages are listed so the build takes Debian's fixed packages (CVE-2026-124851, CVE-2026-107494, CVE-2026-124709, CVE-2026-136270, CVE-2026-150246).
RUN apt-get update \
  && apt-get install -y --no-install-recommends nodejs ca-certificates libzstd1 openssl libssl3t64 openssl-provider-legacy libc6 libc-bin login.defs passwd \
  && rm -rf /var/lib/apt/lists/*

COPY package.json bun.lock tsconfig.base.json turbo.json ./
COPY patches ./patches
COPY manifest.json ./
COPY packages ./packages
COPY backend ./backend
COPY frontend/package.json ./frontend/package.json
COPY test/package.json ./test/package.json
COPY desktop/package.json ./desktop/package.json

RUN bun install --frozen-lockfile
RUN cd packages/core && bun run build
RUN cd packages/server && bun run build
RUN cd backend && bun run build

WORKDIR /app/backend
EXPOSE 3001

CMD ["bun", "run", "start"]
