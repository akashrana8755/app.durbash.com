FROM node:24-bookworm-slim AS build
WORKDIR /src
RUN npm install --global pnpm@11.23.0
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @durbash/kernel build
RUN VITE_LOAN_DEPLOYMENT=true VITE_LOAN_DATA_MODE=server VITE_DEV_TOKEN= VITE_API_BASE_URL= pnpm --filter @durbash/harness build
RUN pnpm --filter @durbash/kernel deploy --legacy --prod /runtime

FROM node:24-bookworm-slim AS api
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /runtime/node_modules ./node_modules
COPY --from=build /src/apps/kernel/dist ./dist
COPY --from=build /src/database/migrations ./database/migrations
RUN echo '{"type":"module"}' > package.json
USER node
CMD ["node", "dist/loan-server.js"]

FROM nginxinc/nginx-unprivileged:stable-alpine AS web
COPY --from=build /src/apps/harness/dist /usr/share/nginx/html
COPY deploy/contabo/web.conf /etc/nginx/conf.d/default.conf
