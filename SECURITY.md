# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for a security problem. Use GitHub's
[private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
on this repository. Include the version, your deployment (direct or behind a
proxy), and a minimal reproduction.

You can expect an initial reply within a week. This is a hobby project maintained
in spare time; there is no bug bounty.

## Supported versions

The latest release on `main` is supported. If you run an old tag, reproduce the
issue on the latest version before reporting.

## Threat model

WoLDock is a single-admin control panel for a homelab. It is designed to run on a
network you control:

- **Trusted LAN, optional reverse proxy.** The built-in auth protects against
  other devices or people on that network.
- **TLS is expected to terminate at the proxy** (nginx, Caddy, Tailscale,
  Cloudflare Tunnel). Plain HTTP on a LAN can be sniffed; logins over it are
  protected by hashing only at rest, not in transit.
- **The app deliberately has no multi-user model, no OAuth, no 2FA and no audit
  log.** Add those at the proxy layer if you need them.
- **Wake-on-LAN is unauthenticated at the link layer.** Anyone who can send a
  broadcast on your segment can wake a machine; that is inherent to WOL.

## What is protected

| Area | How |
| --- | --- |
| Dashboard and API | Session cookie (`HttpOnly`, `SameSite=Strict`, `Secure` when TLS), or an API token |
| Credentials at rest | scrypt (N=32768, r=8, p=1, 64-byte key, 16-byte salt), never plaintext |
| Sessions at rest | Session tokens are stored as SHA-256 hashes; only the cookie holds the raw value |
| Session revocation | Each session carries a credential generation; changing the password rotates it and invalidates every session, in every process |
| Power actions | Session or API token required, one action per machine with a cooldown, appended to `data/actions.jsonl` |
| SSH keys | Generated into `data/keys` with `0600` permissions; rotation installs and verifies the new key before removing the old one, and deleting a machine removes its local keys. The API accepts only `off`/`reboot`, never arbitrary commands |
| API tokens at rest | Stored as SHA-256 hashes, shown once at creation |
| Brute force | Per-IP throttling after 5 failures, 30 s doubling to 15 min |
| CSRF | `SameSite=Strict`, JSON-only writes, `Origin`/`Host` check |
| Headers | CSP, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`, HSTS behind TLS |
| Data files | `data/*.json` are git-ignored and written atomically with `0600` where the OS supports it |

## Deployment guidance

1. **Never expose the raw port to the internet.** Put a TLS proxy in front, and
   prefer a VPN (WireGuard, Tailscale) or an identity-aware tunnel.
2. Set `TRUST_PROXY=1` **only** when a proxy you control sets
   `X-Forwarded-For` / `X-Forwarded-Proto`. Otherwise those headers are
   forgeable, which would break rate limiting and `Secure` cookies.
3. For `AUTH_MODE=proxy`, keep `TRUSTED_PROXIES` restricted to the proxy
   addresses (default `127.0.0.1,::1`). The identity header is trusted only from
   those peers.
4. Use a dedicated password for WoLDock, and a dedicated SSH key if you enable
   power control.
5. If you enable power control, give the key a dedicated user and, where
   possible, a forced-command wrapper so it can only shut down or restart. Keep
   `data/keys` readable only by the app user.
6. Back up `data/auth.json` if you want to keep the password across a restore;
   otherwise first-run setup runs again.

## Known limitations

- No 2FA. Use a proxy/identity provider if you need it.
- No per-user accounts or roles; API tokens are all-or-nothing.
- API tokens do not expire unless created with a lifetime.
- Container images run the server as uid 1000 with an ambient `CAP_NET_RAW`; the
  entrypoint starts as root briefly to grant it. `docker exec` defaults to root.
- Login throttling lives in memory: a restart clears lockouts. It is a brake on
  online guessing, not a defence against someone who controls the process.
- Sessions are absolute-expiry (`SESSION_DAYS`), not sliding.
- Logout signs out the current browser. Changing the password rotates the session
  generation and revokes every session on every device.
- The setup code is printed to the server console on first run. Anyone with log
  access can complete setup — that is intentional, and it is why the code is
  single-use and changes on restart.
- Wake-on-LAN crosses VLANs only with directed broadcasts or a relay; that is a
  network property, not an app guarantee.
