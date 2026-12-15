FROM node:24.24.0-bookworm-slim AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV CI=true \
    ELECTRON_SKIP_BINARY_DOWNLOAD=1 \
    PUPPETEER_SKIP_DOWNLOAD=true
WORKDIR /src
COPY . .
RUN node scripts/build-packages.js \
 && npm ci --prefix core \
 && npm ci --prefix apps/desktop \
 && npm run build:engine --prefix apps/desktop \
 && rm -rf apps/desktop/node_modules \
 && npm ci --prefix apps/desktop --omit=dev --install-links

FROM node:24.24.0-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    HOME=/tmp \
    CONTINUE_GLOBAL_DIR=/continue
WORKDIR /app
COPY --from=build /src/apps/desktop/package.json ./
COPY --from=build /src/apps/desktop/node_modules ./node_modules
COPY --from=build /src/apps/desktop/models ./models
COPY --from=build /src/apps/desktop/out ./out
USER node
WORKDIR /workspace
ENTRYPOINT ["node", "/app/out/engine.cjs"]
CMD ["/workspace"]
