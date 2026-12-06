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

# iputils provides ping; util-linux provides setpriv, which runs the app as the
# unprivileged user with an ambient CAP_NET_RAW so ICMP works on any host.
RUN apk add --no-cache iputils util-linux openssh-client

COPY package.json server.js LICENSE ./
COPY lib ./lib
COPY public ./public
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

# The data directory must be writable by the unprivileged user.
RUN chmod +x /usr/local/bin/docker-entrypoint.sh \
 && mkdir -p /app/data \
 && chown -R node:node /app

# The entrypoint starts as root, drops to "node" and execs the server. The
# running application is NOT root; `docker exec` defaults to root though.
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "server.js"]

EXPOSE 4321

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4321) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
