# Official Node 22.23.5, pinned to the verified multi-platform image manifest.
FROM node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS base
WORKDIR /app

FROM base AS build
COPY package.json pnpm-lock.yaml .npmrc ./
COPY patches ./patches
# Corepack uses package.json's pnpm 10.4.1 version and integrity pin.
RUN corepack enable \
    && test "$(corepack pnpm --version)" = "10.4.1" \
    && corepack pnpm install --frozen-lockfile --prod=false
COPY tsconfig.json vite.config.ts ./
COPY client ./client
COPY server ./server
COPY shared ./shared
COPY drizzle ./drizzle
COPY assets ./assets
# These values are intentionally public in the browser bundle. Backend secrets
# must never be declared as build arguments or copied into the build context.
ARG VITE_GOOGLE_CLIENT_ID
ARG VITE_GOOGLE_MAPS_API_KEY
ARG VITE_INSPECTRA_WEBSITE_URL
ARG VITE_ANALYTICS_ENDPOINT
ARG VITE_ANALYTICS_WEBSITE_ID
RUN corepack pnpm run build

FROM base AS runtime
# Railway supplies this public value for GitHub-triggered builds. Manual
# builds may supply VCS_REF explicitly; release verification rejects unknown.
ARG RAILWAY_GIT_COMMIT_SHA=unknown
ARG VCS_REF=${RAILWAY_GIT_COMMIT_SHA}
LABEL org.opencontainers.image.revision="${VCS_REF}"
ENV NODE_ENV=production PORT=3000
# Keep the complete frozen dependency tree: normal business startup still
# imports Vite and its plugins. Pruning devDependencies would change behavior.
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/package.json ./package.json
# Copy all split server chunks and the client/static build together.
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/drizzle/migrations ./drizzle/migrations
COPY --from=build --chown=node:node /app/assets ./assets
USER node
EXPOSE 3000
STOPSIGNAL SIGTERM
# No shell, pnpm wrapper, or init process between the host signal and Node.
ENTRYPOINT ["/usr/local/bin/node", "dist/index.js"]
CMD []
