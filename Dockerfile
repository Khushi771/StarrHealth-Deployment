FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
COPY frontend/package.json frontend/
RUN npm ci
COPY frontend/ frontend/
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/frontend/dist ./frontend/dist
COPY server.mjs server-data.mjs ./
COPY runtime/ runtime/
RUN mkdir .claims && chown node:node .claims
USER node
EXPOSE 3000
CMD ["node", "server.mjs"]
