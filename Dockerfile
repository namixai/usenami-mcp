FROM node:20-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src/ src/
RUN npm run build
RUN npm prune --omit=dev

FROM node:20-slim
WORKDIR /home/node/app
RUN chown node:node /home/node/app
USER node
COPY --chown=node:node --from=build /app/node_modules ./node_modules
COPY --chown=node:node --from=build /app/dist/ dist/
COPY --chown=node:node package*.json server.json README.md ./
ENTRYPOINT ["node", "dist/index.js"]
