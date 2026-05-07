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

## Controls

- `h` / `l`, left / right, tab: move between Main and Links
- `0` / `1`: jump to Main or Links
- `j` / `k`, up / down: scroll long pages
- `g` / `G`: scroll to top / bottom
- `t`: switch theme
- `q` or `ctrl+c`: quit

## Customize

Edit `portfolio.config.json`.

The server reloads content on restart. Keep `.data/host_rsa` persistent in production so visitors do not see a changed SSH host fingerprint on every deploy.

## Runtime

Environment variables:

- `SSH_HOST`: bind address, default `0.0.0.0`
- `SSH_PORT`: bind port, default `2222`
- `PORT`: fallback port if `SSH_PORT` is unset
- `PORTFOLIO_CONFIG`: config path, default `portfolio.config.json`
- `HOST_KEY_PATH`: SSH host key path, default `.data/host_rsa`

## Deploy Notes

For a public domain like `hi.akhileshw.xyz`, point DNS at the host running this process and expose the selected SSH port.

If the machine already runs OpenSSH on port `22`, either:

- run this app on another port and share `ssh hi.akhileshw.xyz -p 2222`
- put this app on a dedicated IP
- route a subdomain through a TCP proxy that forwards port `22` to this app

Use a process manager such as `systemd`, `pm2`, or your platform supervisor. Persist `.data/host_rsa`.
