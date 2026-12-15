# OAN Dashboards: Next.js standalone build on Node.
#
# Configuration (dashboard service URLs, cache TTL) is read at runtime from the
# environment; nothing environment-specific is baked into the image.

FROM node:20-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM node:20-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:20-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000
# The standalone output carries only the traced server and its dependencies.
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
# Keycloak setup, run by the helm chart's post-install/upgrade job.
COPY --from=build --chown=node:node /app/iam ./iam
USER node
EXPOSE 3000
CMD ["node", "server.js"]
