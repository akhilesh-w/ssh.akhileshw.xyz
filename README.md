# SSH Portfolio

An interactive portfolio served over SSH. Visitors connect with:

```sh
ssh hi.akhileshw.xyz
```

Locally, run it on port `2222`:

```sh
npm install
npm run dev
ssh localhost -p 2222
```

## Pages

- **Main**: intro, plus what I'm listening to (live from Last.fm via the site's `/api/now-playing`)
- **Projects**: from `projects` in `portfolio.config.json`
- **Writing**: latest blog posts, live from the site's `/api/search-index`
- **Links**: from `links` in `portfolio.config.json`

Links are clickable in terminals that support OSC 8 hyperlinks (iTerm2, WezTerm, kitty, GNOME Terminal, Windows Terminal, and others).

Live content is fetched in the background and cached (posts every 30 minutes; now playing every minute, only while someone is connected). A slow or unreachable site never delays a visitor: pages show what is cached, or a short note.

## Controls

- `h` / `l`, left / right, tab: previous / next page
- `0` to `3`: jump to a page
- `j` / `k`, up / down: scroll; page up / page down / space: scroll a screen
- `g` / `G`: scroll to top / bottom
- space or enter on Main: skip the typing animation
- `t`: switch theme
- `q`, `esc`, `ctrl+c` or `ctrl+d`: quit

## Customize

Edit `portfolio.config.json`. It is re-read for every new visitor, so edits show up without a restart (a broken config keeps the server up and shows visitors a short "being updated" message). Keep `.data/host_rsa` persistent in production so visitors do not see a changed SSH host fingerprint on every deploy.

## Runtime

Environment variables:

- `SSH_HOST`: bind address, default `0.0.0.0`
- `SSH_PORT`: bind port, default `2222`
- `PORT`: fallback port if `SSH_PORT` is unset
- `PORTFOLIO_CONFIG`: config path, default `portfolio.config.json`
- `SITE_URL`: where live content comes from, default `https://akhileshw.xyz`
- `LIVE_CONTENT`: set to `0` to turn off live posts and now playing
- `HOST_KEY_PATH`: SSH host key path, default `.data/host_rsa` (`/data/host_rsa` in Docker). Generated on first start if missing.
- `HOST_KEY`: SSH host key PEM contents; overrides `HOST_KEY_PATH` when set (literal `\n` escapes are allowed)
- `MAX_CONNECTIONS`: global cap on open connections, default `50`
- `MAX_CONNECTIONS_PER_IP`: cap per client IP, default `3`
- `HARD_MAX_CONNECTIONS`: absolute global ceiling, default `2 x MAX_CONNECTIONS` (`100`)
- `HARD_MAX_CONNECTIONS_PER_IP`: absolute per-IP ceiling, default `MAX_CONNECTIONS_PER_IP + 3` (`6`)
- `REFUSAL_TIMEOUT_SECONDS`: lifetime of a refused connection, default `5`
- `MAX_SESSIONS_PER_CLIENT`: SSH sessions allowed on one connection, default `2`
- `IDLE_TIMEOUT_SECONDS`: close a session after this long without input, default `300`
- `HANDSHAKE_TIMEOUT_SECONDS`: drop connections that have not authenticated in time, default `20`
- `KEEPALIVE_INTERVAL_SECONDS`: SSH keepalive ping interval for dead-peer detection, default `30`
- `SHUTDOWN_GRACE_SECONDS`: how long SIGTERM/SIGINT waits for sessions to close, default `5`

Setting any of the limit or timeout variables to `0` disables it.

A connection over `MAX_CONNECTIONS` or `MAX_CONNECTIONS_PER_IP` still completes the SSH handshake, so the visitor sees a friendly message in their `ssh` output (for both `ssh host` and `ssh -T host cmd`). The connection then exits with status 1. Refused connections render no UI and are closed after `REFUSAL_TIMEOUT_SECONDS`. Above the hard ceilings, connections are dropped at the TCP level with no SSH work at all, so a flood cannot force unlimited key exchanges.

On SIGTERM the server stops accepting connections, tells open sessions it is restarting, and exits.

## Development

```sh
npm test        # unit tests + end-to-end tests over a real SSH connection
npm run check   # syntax check
```

## Docker

The image runs as the unprivileged `node` user and keeps the host key on the `/data` volume, so it is never baked into the image and the fingerprint stays stable across redeploys.

```sh
docker build -t ssh-portfolio .
docker volume create ssh-portfolio-data
docker run -d --name ssh-portfolio --restart unless-stopped \
  -p 22:2222 \
  -v ssh-portfolio-data:/data \
  -e MAX_CONNECTIONS=50 -e MAX_CONNECTIONS_PER_IP=3 -e IDLE_TIMEOUT_SECONDS=300 \
  ssh-portfolio
```

The first start generates `/data/host_rsa`. To reuse an existing key, copy it into the volume, or bind-mount a directory instead (it must be writable by uid `1000`, or contain a `host_rsa` readable by it):

```sh
docker run -d -p 22:2222 -v /srv/ssh-portfolio:/data ssh-portfolio
```

To edit content without rebuilding, mount your config: `-v $PWD/portfolio.config.json:/app/portfolio.config.json:ro`.

## Deploy Notes

For a public domain like `hi.akhileshw.xyz`, point DNS at the host running this process and expose the selected SSH port.

If the machine already runs OpenSSH on port `22`, either:

- run this app on another port and share `ssh hi.akhileshw.xyz -p 2222`
- put this app on a dedicated IP
- route a subdomain through a TCP proxy that forwards port `22` to this app

Use a process manager such as `systemd`, `pm2`, Docker, or your platform supervisor. Persist the host key (`.data/host_rsa`, or the `/data` volume in Docker).
