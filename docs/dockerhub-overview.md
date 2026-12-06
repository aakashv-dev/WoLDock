# WoLDock

**Wake your homelab from anywhere.**

![WoLDock dashboard](https://raw.githubusercontent.com/aakashv-dev/woldock/main/docs/dashboard.jpeg)

WoLDock is a small self-hosted dashboard for homelab machines. Add each machine by
IP, see whether it is online, and switch it on with a Wake-on-LAN magic packet —
from your desk, your phone, or a VPN.

- Wake-on-LAN over UDP 9 and 7, three bursts per address
- Optional SSH shutdown and restart, with generated keys and an audit log
- Built-in login, first-run setup, API tokens and reverse-proxy auth mode
- Live online/offline status, last seen, and subnet discovery
- Notes, web UI links, favorites and search
- Installable PWA, zero npm dependencies, one JSON file for your machines
- Multi-arch images: `linux/amd64` and `linux/arm64`

## Quick start

```bash
docker run -d --name woldock \
  --network host \
  -v woldock-data:/app/data \
  aakashvdev/woldock:latest

docker logs -f woldock     # first-run setup code
```

Open <http://localhost:4321>, enter the setup code, and add your first machine.

> **Host networking is required** for Wake-on-LAN broadcasts. The container is for
> Linux hosts (Unraid, Proxmox, Raspberry Pi). On Windows and macOS run the app
> with `node server.js` instead.

## Security

Authentication is built in — no separate proxy required, though it works behind
one. Passwords are scrypt-hashed, sessions and API tokens are stored as hashes,
and login attempts are throttled per IP. No telemetry, no cloud calls.

Terminate TLS at nginx, Caddy, Tailscale or Cloudflare Tunnel before exposing it.

## Documentation

- [GitHub repository](https://github.com/aakashv-dev/woldock)
- [README and full documentation](https://github.com/aakashv-dev/woldock#readme)
- [Releases](https://github.com/aakashv-dev/woldock/releases)
- [Security policy](https://github.com/aakashv-dev/woldock/blob/main/SECURITY.md)

## Tags

`latest`, `1.0.1`, `1.0`, `1`, `edge`, and immutable `sha-<commit>` builds.

## Requirements

- Wired NIC on the target, Wake-on-LAN enabled in BIOS and the operating system
- Dashboard host on the same LAN/VLAN, or directed-broadcast routing
- ICMP replies for online status — hosts that block ping show as offline
