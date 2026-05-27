FROM node:20-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src/ src/
RUN npm run build

FROM node:20-slim
WORKDIR /app
RUN groupadd -r mcp && useradd -r -g mcp -s /bin/false mcp
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist/ dist/
COPY server.json README.md ./
USER mcp
ENTRYPOINT ["node", "dist/index.js"]
