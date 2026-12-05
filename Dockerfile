# One image for every Node process (services, workers, tests). Each container
# picks what to run with its command, so a worker is the same code as its
# service but a separate process that can be scaled or killed on its own.

FROM node:22-bookworm-slim AS app
# Prisma's query engine needs OpenSSL.
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /repo

# Install dependencies first so this layer is cached when only source changes.
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY services/payments/package.json services/payments/
COPY services/allocation/package.json services/allocation/
COPY services/scoring/package.json services/scoring/
COPY services/results/package.json services/results/
COPY services/identity/package.json services/identity/
COPY services/notifications/package.json services/notifications/
COPY simulators/package.json simulators/
COPY scenarios/package.json scenarios/
COPY web/package.json web/
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run prisma:generate \
    && npm run build -w @pariksha/shared -w @pariksha/payments -w @pariksha/allocation -w @pariksha/scoring -w @pariksha/results -w @pariksha/identity -w @pariksha/notifications \
       -w @pariksha/simulators -w @pariksha/scenarios

ENV NODE_ENV=production

# ---- Static web UI ----
FROM app AS web-build
RUN npm run build -w @pariksha/web

FROM nginx:1.27-alpine AS web
COPY web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=web-build /repo/web/dist /usr/share/nginx/html
