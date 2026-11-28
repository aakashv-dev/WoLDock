#!/bin/sh
set -eu

# Start as root (see the Dockerfile), then hand the app to the unprivileged
# "node" user with an ambient CAP_NET_RAW. Ambient capabilities do not depend
# on filesystem xattrs or setuid, so ping works on hosts that ignore file
# capabilities (nosuid rootfs, user namespaces, hardened daemons).
if [ "$(id -u)" = "0" ]; then
  exec setpriv \
    --reuid=1000 \
    --regid=1000 \
    --init-groups \
    --inh-caps=+net_raw \
    --ambient-caps=+net_raw \
    "$@"
fi

exec "$@"
