# syntax=docker/dockerfile:1
# One Node server: the site, the API and the strike worker. Dokploy runs it as a Swarm service and updates it
# start-first, so the new version is already serving before the old one stops (docs/DOKPLOY.md).
FROM node:26-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
# Install scripts are skipped: the one native add-on among the packages (bigint-buffer) has a pure-JS fallback.
RUN npm ci --ignore-scripts --no-audit --no-fund

# The build is the check: the types and the behaviour tests. If it fails, the running version stays as it is.
FROM dependencies AS check
COPY . .
RUN npm run typecheck && npm test

FROM dependencies AS production-dependencies
RUN npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:26-bookworm-slim AS app
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 DATA_DIR=/app/data
COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
# Taken from the stage that checked them, so code that fails the types or the tests never ships.
COPY --from=check --chown=node:node /app/server ./server
COPY --from=check --chown=node:node /app/web ./web
# data: the ledger and the worker lock, on a volume.
RUN mkdir -p data && chown node:node data
USER node
EXPOSE 3000
# Healthy includes "standby": during an update the new server serves the site while it waits for the worker.
HEALTHCHECK --interval=5s --timeout=3s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# Node is PID 1, so it receives SIGTERM and hands the worker over before it exits.
CMD ["node", "server/index.ts"]
