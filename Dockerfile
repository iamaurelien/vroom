# Stage 1: build server (tsc) and web PWA (vite). The output is plain JS, so it is built once,
# on the build machine's own platform, for every target platform.
FROM --platform=$BUILDPLATFORM node:24-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.base.json tsconfig.json tsconfig.build.json vite.config.ts ./
COPY src ./src
RUN npm run build

COPY data/geonames/cities500.sqlite.gz /tmp/cities500.sqlite.gz
RUN mkdir -p /app/gazetteer \
  && gzip -dc /tmp/cities500.sqlite.gz > /app/gazetteer/cities500.sqlite \
  && chmod 0644 /app/gazetteer/cities500.sqlite \
  && rm -f /tmp/cities500.sqlite.gz

# Stage 2: minimal production runtime
FROM node:24-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV DATA_DIR=/app/data
ENV STATIC_DIR=/app/dist/web
ENV SERVE_STATIC=true
ENV GEONAMES_PATH=/app/gazetteer/cities500.sqlite

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist
RUN mkdir -p /app/data && chown -R node:node /app
COPY --from=builder --chown=node:node /app/gazetteer /app/gazetteer

USER node
CMD ["node", "dist/server/main.js"]
