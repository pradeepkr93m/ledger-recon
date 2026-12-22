# Build the React page, then ship only runtime deps. Node 24 runs the
# TypeScript sources directly (type stripping), so there is no tsc build step.
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY web/package.json web/
RUN npm ci
COPY . .
RUN npm run build:web && npm prune --omit=dev

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules node_modules
COPY package.json ./
COPY migrations migrations
COPY src src
COPY --from=build /app/web/dist web/dist
RUN mkdir -p data reports && chown node:node data reports
USER node
EXPOSE 3000
HEALTHCHECK --interval=5s --timeout=3s --start-period=180s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health >/dev/null || exit 1
CMD ["sh", "-c", "node src/demo.ts && exec node src/api/server.ts"]
