FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=10000
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/migrations ./migrations
# The files belong to root, so the program cannot change itself.
USER node
EXPOSE 10000
# "exec" lets the program hear the stop signal and finish its running attempts.
CMD ["sh", "-c", "node dist/cli/migrate.js && exec node dist/main.js all"]
