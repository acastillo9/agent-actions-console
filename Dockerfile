FROM node:22.23.1-bookworm-slim

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@11.5.3 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .nvmrc tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps

RUN pnpm install --frozen-lockfile && pnpm build

RUN chmod 0755 /app/apps/control-plane/scripts/publisher-askpass.sh \
  && useradd --system --uid 10001 --create-home aac \
  && mkdir -p /var/lib/aac/artifacts \
  && chown -R aac:aac /app /var/lib/aac

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4320
ENV WEB_DIR=/app/apps/web/dist
ENV ARTIFACT_STORE_DIR=/var/lib/aac/artifacts

USER aac
EXPOSE 4320
VOLUME ["/var/lib/aac/artifacts"]

CMD ["node", "apps/control-plane/dist/cli.js"]
