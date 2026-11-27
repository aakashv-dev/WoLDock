# syntax=docker/dockerfile:1

# No `npm install` step: the app has zero dependencies.
FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package.json server.js ./
COPY lib ./lib
COPY public ./public

# The data directory must be writable by the unprivileged user.
RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 4321
CMD ["node", "server.js"]
