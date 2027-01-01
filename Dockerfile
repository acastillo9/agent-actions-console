# syntax=docker/dockerfile:1

FROM node:22.23.1-bookworm-slim AS builder

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@11.5.3 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .nvmrc tsconfig.base.json ./
COPY packages/protocol/package.json ./packages/protocol/
COPY packages/runner-bridge/package.json ./packages/runner-bridge/
COPY packages/pi-extension/package.json ./packages/pi-extension/
COPY apps/control-plane/package.json ./apps/control-plane/
COPY apps/web/package.json ./apps/web/

RUN pnpm install --frozen-lockfile

COPY packages ./packages
COPY apps ./apps

RUN pnpm build \
  && pnpm --filter @agent-actions-console/control-plane deploy --prod --legacy /prod/control-plane \
  && find /app/apps/web/dist -name '*.map' -delete

FROM node:22.23.1-alpine AS runtime

ARG VCS_REF=""
LABEL org.opencontainers.image.source="https://github.com/acastillo9/agent-actions-console" \
      org.opencontainers.image.revision="${VCS_REF}"

WORKDIR /app

RUN apk add --no-cache git ca-certificates \
  && addgroup -S -g 10001 aac \
  && adduser -S -u 10001 -G aac -h /home/aac aac \
  && mkdir -p /var/lib/aac/artifacts \
  && chown -R aac:aac /app /var/lib/aac

COPY --from=builder --chown=aac:aac /prod/control-plane /app/apps/control-plane
COPY --from=builder --chown=aac:aac --chmod=0755 /app/apps/control-plane/scripts/publisher-askpass.sh /app/apps/control-plane/scripts/publisher-askpass.sh
COPY --from=builder --chmod=0755 /app/apps/control-plane/scripts/publisher-hooks/pre-push /app/apps/control-plane/scripts/publisher-hooks/pre-push
COPY --from=builder --chown=aac:aac /app/apps/web/dist /app/apps/web/dist

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4320
ENV WEB_DIR=/app/apps/web/dist
ENV ARTIFACT_STORE_DIR=/var/lib/aac/artifacts

USER aac
EXPOSE 4320
VOLUME ["/var/lib/aac/artifacts"]

CMD ["node", "apps/control-plane/dist/cli.js"]
