<div align="center">

# Homelab Dashboard

**Your machines, one page. Wake them with a click.**

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-4ade80?logo=nodedotjs&logoColor=black)](https://nodejs.org)
[![Dependencies](https://img.shields.io/badge/dependencies-0-4ade80)](#-features)
[![License](https://img.shields.io/badge/license-MIT-4ade80)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-8fa39d)](#-quick-start)
[![PRs](https://img.shields.io/badge/PRs-welcome-4ade80)](#-contributing)

[Quick start](#-quick-start) · [Features](#-features) · [How it works](#-how-it-works) · [Configuration](#-configuration) · [API](#-api) · [Troubleshooting](#-troubleshooting)

</div>

![Homelab Dashboard screenshot](docs/dashboard.jpeg)

A tiny self-hosted web app for your homelab. Add each machine by IP address, see
at a glance whether it is online, and switch it on with a **Wake-on-LAN magic
packet** — no SSH, no Proxmox login, no walking to the rack.

One Node.js process. Zero npm dependencies. One JSON file for your machine list.
No accounts, no cloud, no telemetry.

---

## Why another dashboard?

Most homelab dashboards want to scrape every service you run, or require Docker,
a database and a YAML config tree. This one does two things:

1. **Is it up?** — ICMP ping, refreshed automatically.
2. **Turn it on.** — UDP magic packet, one click.

That is it. If you want service uptime history and widgets, use
[Uptime Kuma](https://github.com/louislam/uptime-kuma) or
[Homepage](https://github.com/gethomepage/homepage). If you want a page that
answers "which boxes are awake, and can I wake the NAS?", this is for you.

## ✨ Features

- **IP-first machine list** — add a machine by IPv4 address, give it a name, done.
- **Wake-on-LAN** — sends the magic packet over UDP **9 and 7**, to both your
  subnet broadcast and `255.255.255.255`, three times per address, for maximum
  compatibility.
- **MAC auto-detect** — one button reads the MAC address from your computer's ARP
  table, so you usually only type the IP.
- **Live status** — ping every machine and show online/offline, refreshed every
  12 seconds.
- **Waking state** — after a wake the card shows *Waking…* and polls faster until
  the machine answers, then tells you it is online.
- **Wake all** — one button for the whole rack.
- **Search** — filter by name, IP or MAC.
- **Edit and remove** — with a confirmation dialog, of course.
- **Persistent** — machines are saved atomically to `data/machines.json`.
- **Zero dependencies** — only Node.js built-ins (`http`, `dgram`, `os`, `fs`,
  `path`, `crypto`, `child_process`). Nothing to audit, nothing to `npm install`.
- **Dashboard host stays out of the way** — works on Windows, macOS and Linux,
  and is reachable from your phone on the same network.
- **Dark, responsive UI** — keyboard shortcuts, reduced-motion support, no
  framework and no build step.

## 🚀 Quick start

**Requirements:** [Node.js](https://nodejs.org) 18 or newer. That is the whole
list.

```bash
git clone https://github.com/YOUR_USERNAME/homelab-dashboard.git
cd homelab-dashboard
npm start
```

Open <http://localhost:4321>. The console prints your LAN URL as well, so you can
open it from another device:

```
  Homelab dashboard
  Local:    http://localhost:4321
  Network:  http://192.168.1.20:4321
```

**Windows without npm** — `npm` is often blocked by PowerShell execution policy,
so there is a launcher that calls Node directly. Double-click it or run:

```bat
start.cmd
```

On first launch Windows may ask about firewall access — allow it on **Private
networks** if you want to reach the dashboard from your phone.

### Docker

```bash
docker compose up -d --build
```

> **Host networking is required.** Wake-on-LAN is a broadcast, so the container
> needs `network_mode: host` (already set in `docker-compose.yml`). That works on
> Linux — including Unraid, Proxmox and Raspberry Pi setups. Docker Desktop's VM
> cannot broadcast onto your physical LAN, so on Windows and macOS run the app
> with `node server.js` instead.

## 🖥️ Using the dashboard

### Add a machine

Click **Add machine**, type a name and IP, then press **Detect** to read the MAC
address from your ARP table (the machine must be powered on and on the same
network). If detection fails, type the MAC manually.

![Add machine dialog](docs/add-machine.jpeg)

Leave the name blank to use the IP address. If the machine lives on a different
subnet than the dashboard, open **Advanced** and set that subnet's broadcast
address (e.g. `192.168.1.255`).

### Wake a machine

Press **Wake** on the card. The card turns amber and shows *Waking…*, and the
dashboard polls every 5 seconds for up to 90 seconds until the machine responds.
The Wake button only appears while a machine is offline or unknown — once it is
online there is nothing to wake, so the card shows just edit and remove.

### Keyboard shortcuts

| Key       | Action                    |
| --------- | ------------------------- |
| `R`       | Refresh all statuses      |
| `/` or `F`| Focus the search filter   |
| `Esc`     | Close the open dialog     |

## 🧠 How it works

A browser cannot send a magic packet — Wake-on-LAN is a raw UDP broadcast, which
JavaScript in a page is not allowed to do. That is the entire reason this app has
a server.

```mermaid
flowchart LR
    UI["Browser<br/>dashboard UI"] -->|"HTTP + JSON"| SRV["server.js<br/>Node.js, port 4321"]
    SRV <-->|"read / write"| DB[("data/machines.json")]
    SRV -->|"ICMP ping"| NET["Your LAN"]
    SRV -->|"UDP 9 & 7<br/>magic packet"| NET
    SRV -->|"ARP table"| OS["Host OS"]
    NET --- M1["NAS ✅"]
    NET --- M2["Proxmox ⚡"]
    NET --- M3["Raspberry Pi 💤"]
```

- **Status** is `ping` from the dashboard host, run in parallel with a short
  timeout and cached for 4 seconds.
- **Wake** builds the standard 102-byte packet — six `0xFF` bytes followed by the
  target MAC repeated 16 times — and broadcasts it to ports 9 and 7, three times
  per address, plus a best-effort unicast straight at the host.
- **MAC detection** runs `arp -a` (Windows) or `arp -an` (macOS/Linux) and, if the
  entry is missing, pings the host first so the OS learns the MAC, then retries.

Because the server is the one doing the work, the browser only ever talks to
`localhost` (or your LAN IP) — there is no outbound internet call anywhere in the
code.

## ⚙️ Configuration

Everything is optional; sensible defaults are built in.

| Variable       | Default   | Description                                        |
| -------------- | --------- | -------------------------------------------------- |
| `PORT`         | `4321`    | HTTP port                                          |
| `HOST`         | `0.0.0.0` | Bind address (`127.0.0.1` for local access only)   |
| `WOL_PORTS`    | `9,7`     | Comma-separated UDP ports for magic packets        |
| `LOG_REQUESTS` | *(off)*   | Set to `1` to log every HTTP request               |

```bash
PORT=8080 node server.js                 # macOS / Linux
set PORT=8080 && node server.js          # Windows cmd
$env:PORT=8080; node server.js           # Windows PowerShell
```

Your machine list lives in `data/machines.json`. Back it up, edit it, or delete it
to start over:

```json
{
  "version": 1,
  "machines": [
    {
      "id": "0f0c5f0e-...",
      "name": "TrueNAS",
      "ip": "192.168.1.60",
      "mac": "0C:C4:7A:8E:5D:21",
      "broadcast": "255.255.255.255",
      "createdAt": "2026-01-01T10:00:00.000Z",
      "updatedAt": "2026-01-01T10:00:00.000Z"
    }
  ]
}
```

## 💤 Enabling Wake-on-LAN on a machine

The dashboard can only wake machines that are already configured to be woken.
This part happens on the **target machine**, once:

<details>
<summary><b>BIOS / UEFI</b></summary>

Enable one of **Wake on LAN**, **Power On by PCI-E/PCI**, **Resume by LAN** or
**ErP disabled** (depending on the vendor). Every motherboard names it
differently, and some need `ErP`/`Deep Sleep` turned *off* for the NIC to stay
powered in standby.

- **HP** — *Advanced → Power Management Options → S5 Wake on LAN* (sometimes
  "Remote Wake"), and disable *Deep Sleep*.
- **Dell** — *Power Management → Wake on LAN/WLAN → LAN Only*.
- **Lenovo** — *Power → Automatic Power On → Wake on LAN*.
</details>

<details>
<summary><b>Windows</b></summary>

1. Device Manager → your network adapter → **Properties**
2. **Power Management** → allow this device to wake the computer
3. **Advanced** → *Wake on Magic Packet* → **Enabled**
4. **Advanced** → *Wake on pattern match* → **Disabled** (avoids spurious wakes)
5. Turn off **Fast Startup** (Control Panel → Power Options → *Choose what the
   power buttons do*) — it is a common cause of "wake works from off, not from
   sleep".

Then run `powercfg /devicequery wake_armed` and check your adapter is listed.
</details>

<details>
<summary><b>Linux</b></summary>

```bash
sudo ethtool -s eth0 wol g          # test it
sudo ethtool eth0 | grep Wake-on    # should say: Wake-on: g
```

Make it permanent with NetworkManager:

```ini
# /etc/NetworkManager/conf.d/wake-on-lan.conf
[connection]
ethernet.wake-on-lan = 64
```

or with a small systemd unit running `ethtool -s eth0 wol g` at boot.
</details>

**Requirements that trip people up:**

- **Wired Ethernet only.** Wake-on-Wi-Fi is vendor-specific and almost never
  works.
- The machine needs **standby power** (plugged in, PSU switch on). A machine on a
  switched-off power strip cannot be woken.
- The **MAC must match** the NIC that is actually connected — a motherboard with
  two NICs may wake only on one.

> **Windows "Shut down" is often hibernation.** With Fast Startup enabled, the
> Start menu's *Shut down* saves the kernel session, and many NICs will not wake
> from that state even when WOL works from sleep. Test a true S5 wake with:
>
> ```bat
> shutdown /s /f /t 0
> ```
>
> If that wakes the machine but the Start menu does not, turn off Fast Startup —
> or shut down with that command from then on.

## 🔍 Troubleshooting

### First: prove the packet reaches your LAN

Run the bundled listener on a **second machine that is switched on and on the same
network** — a Raspberry Pi, a NAS, a laptop:

```bash
node tools/wol-listen.js
```

Press **Wake** in the dashboard. The listener prints every magic packet it sees:

```
[14:02:11] MAGIC PACKET  C8:D3:FF:BA:57:4A  from 192.168.1.169:53412  (102 bytes, UDP 9)
```

- **A packet arrives** → delivery works, and the problem is on the target machine
  (BIOS, NIC settings, Fast Startup). Work through the checklist below.
- **Nothing arrives** → it is a network problem: different VLAN, Wi-Fi isolation,
  wrong broadcast address, or the listener's firewall blocking UDP 9 on Windows.

If UDP 9 is blocked or needs privileges, use an unprivileged port on both sides:

```bash
PORT=9999 node tools/wol-listen.js        # listener
WOL_PORTS=9999 node server.js             # dashboard
```

### The target machine does not wake

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Machine shows **Offline** but it is running | Its firewall drops ICMP echo requests (Windows does by default) | Allow *File and Printer Sharing (Echo Request)*, or accept that ping status only works for pingable hosts |
| **Wake** succeeds but nothing happens | WOL disabled in BIOS/NIC, wrong MAC, or no standby power | Re-check the sections above; verify the MAC with `arp -a` |
| Wakes from sleep, not from shutdown | Fast Startup / ErP deep sleep, or a NIC that only supports S3 | Disable Fast Startup and BIOS "Deep Sleep"; see below |
| Wake works only on the same subnet | Routers do not forward broadcasts by default | Put the dashboard on the same VLAN, or set the target subnet's broadcast under **Advanced** and allow directed broadcast |
| **Detect** finds no MAC | Host is off, on another subnet, or not yet in the ARP table | Power it on, ping it once, retry — or type the MAC manually |
| `Port 4321 is already in use` | Another instance is running | `PORT=8081 node server.js` |
| Dashboard unreachable from phone | Firewall or wrong bind address | Allow Node.js on private networks; keep `HOST=0.0.0.0` |
| Docker container cannot wake anything | Bridge networking cannot broadcast to the LAN | Use `network_mode: host` on Linux |

Still stuck? [Open an issue](https://github.com/YOUR_USERNAME/homelab-dashboard/issues)
with your OS, the machine's `ethtool` output or NIC settings, and whether ping
works.

## 🔌 API

The UI is just a client of this small JSON API, so you can script your lab with
it.

| Method   | Endpoint                 | Description                                        |
| -------- | ------------------------ | -------------------------------------------------- |
| `GET`    | `/api/machines`          | List machines                                      |
| `POST`   | `/api/machines`          | Add a machine — `{ name, ip, mac, broadcast? }`    |
| `PUT`    | `/api/machines/:id`      | Update a machine                                   |
| `DELETE` | `/api/machines/:id`      | Remove a machine                                   |
| `POST`   | `/api/machines/:id/wake` | Send a magic packet                                |
| `POST`   | `/api/wake-all`          | Wake every machine                                 |
| `GET`    | `/api/status`            | Ping all machines (`?force=1` bypasses the cache)  |
| `GET`    | `/api/detect?ip=1.2.3.4` | Look up a MAC address in the ARP table             |
| `GET`    | `/api/network`           | Local interfaces, addresses and broadcast hints    |

```bash
# wake the NAS from a cron job or another script
curl -X POST http://localhost:4321/api/machines/<id>/wake

# is everything reachable?
curl -s http://localhost:4321/api/status | jq '.status | to_entries[] | "\(.key): \(.value.online)"'
```

Errors return `{ "error": "message" }` with a `400`, `404` or `502` status.

## 📁 Project structure

```
homelab-dashboard/
├── server.js               HTTP server · WOL sender · ping + ARP helpers
├── public/
│   ├── index.html          Markup, dialog and card template
│   ├── styles.css          Dark theme, responsive layout
│   └── app.js              State, rendering, polling, dialogs
├── data/
│   └── machines.json       Your machine list (git-ignored, created on first run)
├── docs/                   Screenshots used in this README
├── tools/
│   └── wol-listen.js       Diagnostic: listen for magic packets on the LAN
├── Dockerfile
├── docker-compose.yml
├── start.cmd               Windows launcher (no npm needed)
├── README.md
├── CONTRIBUTING.md
├── LICENSE
└── package.json
```

Roughly 2,100 lines in total, and more than half of it is CSS and markup.

## 🛠️ Development

There is no build step, no bundler and no test runner to install.

```bash
node server.js                  # start with your edits
LOG_REQUESTS=1 node server.js   # log every request while debugging
```

- **Backend** — plain CommonJS, Node built-ins only. Keep it that way if you can;
  a pull request that adds an npm dependency needs a very good reason.
- **Frontend** — vanilla ES2020+ loaded from a plain `<script>` tag, no framework.
  `public/app.js` holds a small `state` object and updates cards in place, so
  polling never re-creates the DOM.
- **Style** — match the existing formatting; meaningful variable names; comments
  only where the *why* is not obvious.

Manual test pass before a PR: add a machine, detect its MAC, refresh status, wake
it, edit it, search for it, delete it, and reload the page to confirm persistence.

## 🗺️ Roadmap

- [ ] TCP port check as a status fallback for hosts that block ICMP
- [ ] Groups/tags and drag-to-reorder
- [ ] Shutdown/restart actions over SSH
- [ ] Optional basic-auth or reverse-proxy-friendly token
- [ ] Uptime history and wake log
- [ ] Prometheus metrics endpoint

Ideas and votes are welcome in
[Discussions](https://github.com/YOUR_USERNAME/homelab-dashboard/discussions).

## 🔒 Security

This is a **trusted-LAN tool**. By design it has no authentication, and it binds
to `0.0.0.0` so your phone can reach it.

- Anyone on your network can wake machines and edit the list.
- Do **not** port-forward it to the internet. If you need remote access, put it
  behind a VPN (WireGuard, Tailscale) or a reverse proxy with authentication.
- To keep it strictly local: `HOST=127.0.0.1 node server.js`.
- The server validates IP/MAC input and never passes user data through a shell.

If you find a security issue, please **do not** open a public issue — use GitHub's
[private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
on the repository instead.

## 🤝 Contributing

Contributions are welcome — bug reports, docs fixes, and small focused pull
requests especially.

1. Fork the repo and create a branch: `git checkout -b fix/wake-on-linux`
2. Make your change and test it by hand (see [Development](#-development))
3. Keep the diff focused; one concern per PR
4. Open the PR and describe what you tested, including your OS

Please be kind, assume good intent, and remember that homelab hardware varies
wildly — include your OS and network setup in bug reports.

## 📄 License

[MIT](LICENSE) © 2026 Aakash

Use it, fork it, ship it, sell it — just keep the copyright notice.

---

<div align="center">
<sub>Built for people who would rather click a button than walk to the rack.</sub>

If this saved you a walk to the rack, a ⭐ helps others find it.
</div>
