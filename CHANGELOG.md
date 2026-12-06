# Changelog

All notable changes to WoLDock are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [1.1.0] - 2026-12-06

### Added

- Optional per-machine **power control over SSH** — shut down or restart from an
  online card, with a confirmation dialog and a 3-minute status watch.
- **Generate SSH key** and **Test connection** in the machine dialog; keys are
  stored under `data/keys` and never exposed by the API.
- One-paste target setup scripts served by WoLDock, with the command generated in
  the dialog (`/setup/power-linux.sh` and `/setup/power-windows.ps1`).
- Explicit SSH key rotation: the new key is installed and verified before the old
  one is removed. Deleting a machine removes its local key files.
- Append-only action log at `data/actions.jsonl` (machine, action, user, result).
- `openssh-client` is now included in the container image.

### Changed

- Power actions are limited to `off` and `reboot`, rate limited per machine, and
  require a valid session or API token.
- `.gitignore` now excludes generated keys and the action log.

[1.1.0]: https://github.com/aakashv-dev/woldock/releases/tag/v1.1.0

## [1.0.1] - 2026-11-28

### Changed

- Copyright holder is now **Aakash Varma** in `LICENSE`, the README and
  `package.json`.
- The README opens with a 60-second Docker one-liner and shows the app icon in
  the header.
- Removed the roadmap section.

### Added

- Multi-arch images are mirrored to Docker Hub as
  [`aakashvdev/woldock`](https://hub.docker.com/r/aakashvdev/woldock), in
  addition to GHCR.

## [1.0.0] - 2026-11-28

First public release.

### Added

- Wake-on-LAN over UDP 9 and 7, three bursts per address, subnet broadcast plus
  `255.255.255.255` and a unicast fallback.
- Live online/offline status via ICMP with 12-second polling, latency removed from
  the UI, "last seen" timestamps and a 180-second wake watch.
- Built-in authentication: login screen, first-run setup code, scrypt hashing,
  persisted sessions, sign-out, in-app password change with session revocation.
- API tokens with optional expiry for cron jobs and scripts.
- `AUTH_MODE=proxy` for Authelia, Authentik, Tailscale Serve and similar.
- Subnet discovery: `/24` ping sweep, reverse DNS, ARP lookup and one-click add.
- Notes, web UI links, favorites, and search across name/IP/MAC/notes/URL.
- Machine add/edit/delete with ARP MAC detection and duplicate-IP protection.
- Installable PWA with manifest, generated icons and a network-first service
  worker.
- Multi-arch container images (`amd64`, `arm64`) published to GHCR, a Portainer
  stack, and Docker Desktop bridge override.
- Deployment recipes for nginx and Caddy, and a hardened systemd unit.
- Diagnostic `tools/wol-listen.js` for verifying magic packets on the LAN.
- CI for syntax, authentication, container health and ICMP, plus automated
  release creation.

### Fixed

- Detect errors are shown inline in the dialog instead of behind the modal.
- Linux ARP parsing (`? (ip) at mac`) and `/proc/net/arp` zero-MAC entries that
  broke discovery.
- Container ICMP via ambient `CAP_NET_RAW`, so status and discovery work on hosts
  that ignore file capabilities.
- Discovery selects the default-route interface, with `DISCOVERY_CIDR` and
  `DISCOVERY_INTERFACE` overrides.
- Session revocation now happens across processes when a password changes.
- Sub-millisecond ping replies report `<1 ms` correctly and unreachable hosts no
  longer count as online.

### Security

- scrypt password hashing, hashed session IDs and API tokens, constant-time
  comparisons, per-IP login throttling with `Retry-After`, CSRF origin checks,
  CSP/frame/nosniff headers, and `Secure` cookies behind TLS.

[1.0.1]: https://github.com/aakashv-dev/woldock/releases/tag/v1.0.1
[1.0.0]: https://github.com/aakashv-dev/woldock/releases/tag/v1.0.0
