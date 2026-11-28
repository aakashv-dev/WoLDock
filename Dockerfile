# syntax=docker/dockerfile:1

# No `npm install` step: the app has zero dependencies.
FROM node:22-alpine

LABEL org.opencontainers.image.title="WoLDock" \
      org.opencontainers.image.description="Wake-on-LAN dashboard for homelab machines" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.url="https://github.com/aakashv-dev/woldock" \
      org.opencontainers.image.source="https://github.com/aakashv-dev/woldock"

WORKDIR /app
ENV NODE_ENV=production

COPY package.json server.js LICENSE ./
COPY lib ./lib
COPY public ./public

# ping needs CAP_NET_RAW, and the app runs as a non-root user, so grant the
# capability on the binary itself. Status checks and discovery both use ICMP.
RUN apk add --no-cache iputils libcap \
 && setcap cap_net_raw+ep /bin/ping \
 && mkdir -p /app/data \
 && chown -R node:node /app
USER node

EXPOSE 4321

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4321) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
