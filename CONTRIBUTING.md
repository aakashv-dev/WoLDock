# Contributing to Homelab Dashboard

Thanks for wanting to help. This project is intentionally small, so a focused pull
request is worth more than a large one.

## Ways to contribute

- **Report a bug** — include your OS, how you start the app, and what you expected.
- **Improve the docs** — especially the Wake-on-LAN notes for hardware you own.
- **Add a hardware note** — "wakes fine on an Intel I219-V", "needs ErP disabled on
  a B550 board" is genuinely useful information.
- **Send a fix or a small feature** — see the roadmap in the README first.

## Reporting a bug

Please include:

1. Operating system and Node.js version (`node --version`)
2. How the app is running (directly, Docker, autostart)
3. The machine's IP and MAC type (real addresses are fine to redact, just keep the
   format)
4. What you expected, what happened, and any output from the terminal
5. Whether `ping <ip>` works from the dashboard host
6. Browser console errors, if the UI is the problem

Wake-on-LAN problems are almost always hardware, BIOS or network related — the
troubleshooting table in the README covers the common ones.

## Development setup

```bash
git clone https://github.com/YOUR_USERNAME/homelab-dashboard.git
cd homelab-dashboard
node server.js
```

There is no build step, no test runner and no dependency to install. Edit a file,
restart the server (or just reload the page for frontend changes).

Useful while working:

```bash
LOG_REQUESTS=1 node server.js     # log every HTTP request
PORT=8081 node server.js          # avoid clashing with your real instance
```

Keep a separate `data/machines.json` for development, or delete it when you are
done experimenting.

## Code conventions

- **Zero dependencies.** The server runs on Node built-ins only. A PR adding an npm
  package needs a strong justification.
- **CommonJS** on the server, plain browser JavaScript on the client. No bundler,
  no TypeScript, no framework.
- **No shell interpolation.** Anything passed to `execFile` must be an argument
  array, and IPs/MACs must be validated first.
- Match the surrounding formatting: two-space indent, single quotes, semicolons.
- Comment the *why*, not the *what*.
- Keep accessibility intact: label every input, keep keyboard focus visible, and
  respect `prefers-reduced-motion`.

## Before you open a pull request

- [ ] The server starts with `node server.js` and the dashboard loads
- [ ] You added a machine, refreshed status, woke it, edited it and deleted it
- [ ] Reloading the page still shows the machine (persistence works)
- [ ] No new npm dependencies
- [ ] The README or docs are updated if behaviour or configuration changed
- [ ] The diff is focused on one change

Then open the PR describing what you changed and how you tested it, including your
OS. Screenshots help for UI changes.

## Commit messages

Short imperative subject lines are appreciated:

```
fix: retry ARP lookup when the entry is stale
docs: note that Intel I219-V needs ErP disabled
```

## Code of conduct

Be respectful and constructive. This is a hobby project maintained in spare time;
assume good intent in reviews and issues.
