# Deploying

The goal is for anyone to run `ssh hi.akhileshw.xyz` and land in the portfolio.
Most hosts can't do that. The app needs raw TCP on port 22, a long-running
process and a stable public IP. Vercel, Render and other HTTP-only platforms can't
provide that. Railway can only expose TCP on a random high port, so visitors would
have to type `-p 41234`.

**Recommended: Fly.io**, about **$4.20 a month**.
- It runs the existing Dockerfile.
- It can listen on port 22 directly.
- It passes each visitor's real IP through to the app.
- There's no server to patch.

A small VPS also works and is covered at the end, but it costs about the same and
needs more upkeep.

| | Fly.io | VPS (e.g. Hetzner CAX11) |
|---|---|---|
| Monthly cost | ~$2.19 machine + $2 IPv4 | ~€6 (new orders, after the 2026 price increases) |
| Port 22 | Yes, through Fly's proxy | Yes, after moving your own admin SSH elsewhere |
| OS updates, firewall | Fly's job | Yours |
| Deploy | `fly deploy` | `git pull && docker compose up -d --build` |

Prices were checked in December 2026. Fly raised RAM prices on 1 October 2026, and Hetzner raised prices twice in 2026, so confirm them on each provider's pricing page.

---

## Option A: Fly.io (recommended)

`fly.toml` in this repo already configures:
- port 22 mapped to the app's port 2222
- one always-on 256 MB machine
- the PROXY protocol, so per-IP limits see real visitor addresses

### 1. Install flyctl and log in

```sh
brew install flyctl
fly auth signup      # or: fly auth login
```

Fly needs a card on file, even for small apps.

### 2. Create the app without deploying

From this folder:

```sh
fly launch --copy-config --no-deploy
```

- When asked whether to tweak the settings, say no.
- Choose the region closest to most of your visitors. `fly platform regions` lists them.
- If `akhileshw-ssh` is taken, pick another name. That name only appears in Fly's dashboard.

### 3. Give it a permanent host key

The host key is the server's identity. If it changes, every returning visitor
gets the "REMOTE HOST IDENTIFICATION HAS CHANGED" warning. Generate one once,
store it as a Fly secret, and keep a copy somewhere safe, such as your password manager:

```sh
ssh-keygen -t ed25519 -N "" -C "hi.akhileshw.xyz" -f host_key
fly secrets set HOST_KEY="$(cat host_key)"
# Save host_key in your password manager, then delete it from this folder:
rm host_key host_key.pub
```

`.gitignore` and `.dockerignore` both exclude `host_key` and `host_key.pub`, so the key can't end up in git or in the image by accident.

### 4. Get a dedicated IPv4

Raw TCP doesn't work on Fly's shared IPv4, which only carries HTTP and TLS.

```sh
fly ips allocate-v4      # $2/month; confirm the prompt
fly ips allocate-v6      # free, if launch didn't already add one
fly ips list             # note both addresses
```

### 5. Deploy

```sh
fly deploy --ha=false
```

`--ha=false` keeps it to one machine. Fly's default is two, which doubles the cost,
and the portfolio doesn't need it.

Test it against the raw IP before touching DNS:

```sh
ssh -p 22 <the-ipv4-from-step-4>
```

### 6. Point `hi.akhileshw.xyz` at it

Your DNS is on Vercel. A wildcard record currently sends every subdomain,
including `hi`, to Vercel. A specific record overrides the wildcard for that one name:

```sh
vercel dns add akhileshw.xyz hi A    <ipv4>
vercel dns add akhileshw.xyz hi AAAA <ipv6>
```

After a few minutes, check that DNS has updated, then connect:

```sh
dig +short hi.akhileshw.xyz
ssh hi.akhileshw.xyz
```

### 7. Day-to-day

| Task | Command |
|---|---|
| Ship a change (code or `portfolio.config.json`) | `fly deploy --ha=false` |
| Watch visitors and errors | `fly logs` |
| Restart | `fly machine restart` |
| See status | `fly status` |
| Change a setting, e.g. the per-IP cap | `fly secrets set MAX_CONNECTIONS_PER_IP=5` (or edit `[env]` in `fly.toml` and deploy) |

Every environment variable in the README works here too, set in `[env]` or with `fly secrets set`.

### Optional: auto-deploy on push

1. Run `fly tokens create deploy` and add the result as a GitHub Actions secret named `FLY_API_TOKEN`.
2. Add `.github/workflows/deploy.yml`:

```yaml
name: Deploy
on:
  push:
    branches: [main]
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci && npm test
      - uses: superfly/flyctl-actions/setup-flyctl@master
      - run: flyctl deploy --remote-only --ha=false
        env:
          FLY_API_TOKEN: ${{ secrets.FLY_API_TOKEN }}
```

---

## Option B: A small VPS

Use this if you'd rather own the box, or want to host other things on it too.
Any provider works: Hetzner, DigitalOcean, Vultr, or Oracle Cloud's free ARM tier
if you can get an account approved.

1. **Create the server.** Pick Ubuntu 24.04 with the smallest size and add your SSH key.
2. **Move your own admin SSH off port 22**, so the portfolio can have it. Keep your
   current session open until the new port works.
   ```sh
   sudo sed -i 's/^#\?Port .*/Port 2200/' /etc/ssh/sshd_config
   sudo ufw allow 2200/tcp && sudo ufw allow 22/tcp && sudo ufw enable
   sudo systemctl restart ssh
   # In a NEW terminal, confirm this works before going on:
   ssh -p 2200 you@server
   ```
3. **Install Docker and run the app.** Leave `PROXY_PROTOCOL` off: there's no proxy
   in front, so the server already sees real addresses.
   ```sh
   curl -fsSL https://get.docker.com | sh
   git clone git@github.com:akhilesh-w/ssh.akhileshw.xyz.git && cd ssh.akhileshw.xyz
   docker build -t ssh-portfolio .
   docker volume create ssh-portfolio-data
   docker run -d --name ssh-portfolio --restart unless-stopped \
     -p 22:2222 -v ssh-portfolio-data:/data ssh-portfolio
   ```
   The host key is generated into the volume on first start and survives rebuilds.
4. **Turn on automatic security updates.** Run
   `sudo apt install unattended-upgrades && sudo dpkg-reconfigure unattended-upgrades`.
5. **Point DNS.** Use the same `vercel dns add` commands as step 6 above, with the VPS's IPs.

To update: `git pull && docker build -t ssh-portfolio . && docker rm -f ssh-portfolio`,
then run the same `docker run` command again.

---

## Behind any other TCP proxy

If anything sits in front of the app and forwards TCP, the app sees the proxy's address instead of the visitor's. That proxy could be HAProxy, nginx `stream`, or a cloud load balancer.
1. Enable PROXY protocol v1 on that proxy.
2. Set `PROXY_PROTOCOL=1` on the app.
3. Make sure the proxy is the only way in. With the setting on, the app trusts the address in the header, so a client that reached the app directly could claim any address.
