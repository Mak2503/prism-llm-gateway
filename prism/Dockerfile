FROM postgres:16-alpine AS database
COPY --chmod=0555 db-init/001-create-app-role.sh /docker-entrypoint-initdb.d/001-create-app-role.sh

FROM node:22-alpine AS build
WORKDIR /srv
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM build AS verify
RUN apk add --no-cache libpq lz4-libs zstd-libs
COPY --from=database /usr/local/bin/pg_dump /usr/local/bin/pg_restore /usr/local/bin/
COPY migrations ./migrations
COPY test ./test
USER node
CMD ["npm", "run", "test:integration"]

FROM node:22-alpine AS web-build
WORKDIR /srv/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /srv
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
RUN install -d -m 0700 -o node -g node /var/lib/prism/deletions
COPY --from=build --chown=node:node /srv/dist ./dist
COPY --from=web-build --chown=node:node /srv/web/dist ./web/dist
COPY --chown=node:node migrations ./migrations
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
