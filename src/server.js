const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const net = require("node:net");
const { Server } = require("ssh2");
const { PortfolioSession, formatDuration } = require("./session");
const { createLiveContent } = require("./content");
const { readProxyHeader } = require("./proxy-protocol");

const ROOT = path.resolve(__dirname, "..");

function envInt(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

// All settings come from the environment; tests pass overrides to startServer().
// A limit or timeout of 0 disables it.
function readSettings(env = process.env) {
  const maxConnections = envInt(env, "MAX_CONNECTIONS", 50);
  const maxPerIp = envInt(env, "MAX_CONNECTIONS_PER_IP", 3);

  return {
    configPath: path.resolve(ROOT, env.PORTFOLIO_CONFIG || "portfolio.config.json"),
    hostKeyPath: path.resolve(ROOT, env.HOST_KEY_PATH || ".data/host_rsa"),
    hostKey: env.HOST_KEY || "",
    host: env.SSH_HOST || "0.0.0.0",
    port: Number(env.SSH_PORT || env.PORT || 2222),
    siteUrl: env.SITE_URL || "https://akhileshw.xyz",
    liveContent: env.LIVE_CONTENT !== "0",
    // Set when a TCP proxy (e.g. Fly.io's proxy_proto handler) sends a PROXY v1 header.
    // Only enable it if every connection comes through that proxy: a direct
    // client could otherwise claim any address.
    proxyProtocol: env.PROXY_PROTOCOL === "1",
    maxConnections,
    maxConnectionsPerIp: maxPerIp,
    maxSessionsPerClient: envInt(env, "MAX_SESSIONS_PER_CLIENT", 2),
    idleTimeoutMs: envInt(env, "IDLE_TIMEOUT_SECONDS", 300) * 1000,
    handshakeTimeoutMs: envInt(env, "HANDSHAKE_TIMEOUT_SECONDS", 20) * 1000,
    keepaliveIntervalMs: envInt(env, "KEEPALIVE_INTERVAL_SECONDS", 30) * 1000,
    shutdownGraceMs: envInt(env, "SHUTDOWN_GRACE_SECONDS", 5) * 1000,
    // Connections over the caps above still get a short SSH session that only prints
    // a refusal message. Above these hard ceilings they are dropped at the TCP level,
    // so a flood cannot force unlimited key exchanges.
    hardMaxConnections: envInt(env, "HARD_MAX_CONNECTIONS", maxConnections * 2),
    hardMaxConnectionsPerIp: envInt(env, "HARD_MAX_CONNECTIONS_PER_IP", maxPerIp ? maxPerIp + 3 : 0),
    refusalTimeoutMs: Math.max(1, envInt(env, "REFUSAL_TIMEOUT_SECONDS", 5)) * 1000,
  };
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function loadConfig(configPath) {
  return normalizeConfig(JSON.parse(fs.readFileSync(configPath, "utf8")));
}

function normalizeConfig(config) {
  const safe = config && typeof config === "object" ? config : {};

  return {
    name: safe.name || "Anonymous",
    handle: safe.handle || "",
    title: safe.title || "Software engineer",
    currentRole: safe.currentRole || safe.title || "Software engineer",
    location: safe.location || "",
    command: safe.command || "ssh localhost -p 2222",
    theme: safe.theme || "ember",
    tagline: safe.tagline || "",
    intro: asArray(safe.intro),
    asciiArt: asArray(safe.asciiArt),
    links: asArray(safe.links).map((item) => ({
      label: String(item?.label || "Link"),
      value: String(item?.value || ""),
    })),
    projects: asArray(safe.projects)
      .filter((item) => item && item.name)
      .map((item) => ({
        name: String(item.name),
        url: item.url ? String(item.url) : "",
        detail: item.detail ? String(item.detail) : "",
      })),
  };
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string" && value.trim()) return [value];
  return [];
}

function ensureHostKey(settings) {
  // HOST_KEY may hold the PEM itself (e.g. from a secret store); "\n" escapes are allowed.
  if (settings.hostKey) {
    return Buffer.from(settings.hostKey.replace(/\\n/g, "\n"));
  }

  if (fs.existsSync(settings.hostKeyPath)) {
    return fs.readFileSync(settings.hostKeyPath);
  }

  fs.mkdirSync(path.dirname(settings.hostKeyPath), { recursive: true, mode: 0o700 });

  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 3072,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });

  fs.writeFileSync(settings.hostKeyPath, privateKey, { mode: 0o600 });
  log(`Generated new host key at ${settings.hostKeyPath}`);
  return Buffer.from(privateKey);
}

function decrement(map, key) {
  const remaining = (map.get(key) || 1) - 1;
  if (remaining > 0) map.set(key, remaining);
  else map.delete(key);
}

// An over-cap client completes the handshake, then sees the refusal on its first
// shell or exec channel. That is shown by OpenSSH regardless of LogLevel, unlike
// text sent before the version line or a userauth banner. No PTY UI is rendered.
function handleRefusedClient(client, remote, message) {
  let answered = false;

  client.on("error", (err) => {
    log(`refused client ${remote} error: ${err.message}`);
  });

  client.on("authentication", (ctx) => ctx.accept());

  client.on("ready", () => {
    client.on("session", (accept, reject) => {
      if (answered) {
        reject();
        return;
      }

      const session = accept();
      session.on("error", () => {});
      session.on("pty", (acceptPty) => {
        if (acceptPty) acceptPty();
      });
      session.on("window-change", (acceptResize) => {
        if (acceptResize) acceptResize();
      });

      const refuse = (acceptChannel) => {
        if (answered) return;
        answered = true;
        const stream = acceptChannel();
        stream.on("error", () => {});
        stream.write(`\r\n${message}\r\n\r\n`);
        stream.exit(1);
        stream.end();
        setTimeout(() => client.end(), 200).unref();
      };

      session.on("shell", refuse);
      session.on("exec", refuse);
    });
  });
}

// Starts the SSH portfolio. Resolves once listening with { port, content, close }.
function startServer(overrides = {}) {
  const settings = { ...readSettings(), ...overrides };
  // Fail fast on a broken config instead of on the first visitor.
  loadConfig(settings.configPath);
  const hostKey = ensureHostKey(settings);

  const clients = new Set();
  const apps = new Set();
  const connectionsByIp = new Map();
  const totalByIp = new Map();
  const connections = new Map();
  let openConnections = 0;
  let totalConnections = 0;
  let droppedSinceLog = 0;
  let lastDropLog = 0;
  let shuttingDown = false;

  const content = createLiveContent({
    siteUrl: settings.siteUrl,
    enabled: settings.liveContent,
    fetch: overrides.fetch,
    isActive: () => apps.size > 0,
    log,
  });
  content.start();

  const server = new Server(
    { hostKeys: [hostKey], keepaliveInterval: settings.keepaliveIntervalMs || undefined },
    (client, info) => {
      const key = `${info.ip}:${info.port}`;
      const meta = connections.get(key);
      const remote = meta?.label || key;

      if (meta?.refusal) {
        handleRefusedClient(client, remote, meta.refusal);
        return;
      }

      let sessionCount = 0;
      let shellTimer = null;
      clients.add(client);

      client.on("error", (err) => {
        log(`client ${remote} error: ${err.message}`);
      });

      client.on("close", () => {
        clients.delete(client);
        if (shellTimer) clearTimeout(shellTimer);
      });

      // Accepting any auth is intentional: this is a public portfolio.
      client.on("authentication", (ctx) => ctx.accept());

      client.on("ready", () => {
        if (meta) clearTimeout(meta.timer);

        // Authenticated clients that never open a shell (e.g. `ssh -N`) should not hold a slot forever.
        if (settings.idleTimeoutMs) {
          shellTimer = setTimeout(() => {
            log(`client ${remote} opened no shell within ${formatDuration(settings.idleTimeoutMs)}, disconnecting`);
            client.end();
          }, settings.idleTimeoutMs);
        }

        client.on("session", (accept, reject) => {
          if (shuttingDown || (settings.maxSessionsPerClient && sessionCount >= settings.maxSessionsPerClient)) {
            reject();
            return;
          }
          sessionCount += 1;

          const session = accept();
          let pty = { cols: 80, rows: 24, term: "xterm-256color" };
          let app = null;

          session.on("error", (err) => {
            log(`session ${remote} error: ${err.message}`);
          });

          session.on("close", () => {
            sessionCount -= 1;
          });

          session.on("pty", (acceptPty, rejectPty, ptyInfo) => {
            pty = { cols: ptyInfo.cols || pty.cols, rows: ptyInfo.rows || pty.rows, term: ptyInfo.term || pty.term };
            if (acceptPty) acceptPty();
          });

          session.on("window-change", (acceptResize, rejectResize, sizeInfo) => {
            pty = { cols: sizeInfo.cols || pty.cols, rows: sizeInfo.rows || pty.rows, term: pty.term };
            if (app) app.resize(pty);
            if (acceptResize) acceptResize();
          });

          session.on("shell", (acceptShell) => {
            const stream = acceptShell();
            stream.on("error", (err) => {
              log(`stream ${remote} error: ${err.message}`);
            });

            if (shellTimer) {
              clearTimeout(shellTimer);
              shellTimer = null;
            }

            let config;
            try {
              // Re-read per visit so config edits show up without a restart.
              config = loadConfig(settings.configPath);
            } catch (err) {
              log(`config error: ${err.message}`);
              stream.end("This portfolio is being updated. Please try again in a minute.\r\n");
              return;
            }

            const wasIdle = apps.size === 0;
            app = new PortfolioSession(stream, pty, config, {
              content,
              idleTimeoutMs: settings.idleTimeoutMs,
              onClose: () => apps.delete(app),
            });
            apps.add(app);
            // Now playing is only polled while someone is connected; catch up on arrival.
            if (wasIdle && content.enabled) content.refreshNowPlaying();
            app.start();
          });

          session.on("exec", (acceptExec) => {
            const stream = acceptExec();
            stream.on("error", (err) => {
              log(`stream ${remote} error: ${err.message}`);
            });
            stream.write("Interactive shell required. Try: ssh -t host\r\n");
            stream.exit(1);
            stream.end();
          });
        });
      });
    },
  );

  server.on("error", (err) => {
    log(`ssh server error: ${err.message}`);
  });

  // Own the TCP listener so connection caps and the handshake timeout apply
  // before any SSH work is done for a socket.
  const listener = net.createServer((socket) => {
    socket.on("error", () => {
      // Reported through the ssh2 client's error event once handed over.
    });

    if (!settings.proxyProtocol) {
      admit(socket, socket.remoteAddress || "unknown");
      return;
    }

    readProxyHeader(socket, (err, clientIp) => {
      if (err) {
        if (!err.empty) log(`dropping ${socket.remoteAddress}:${socket.remotePort}: ${err.message}`);
        socket.destroy();
        return;
      }
      // The socket stays paused: ssh2 resumes it once its own reader is attached,
      // so no SSH bytes are lost in between.
      admit(socket, clientIp || socket.remoteAddress || "unknown");
    });
  });

  // Applies the caps for one connection from `ip`, then hands it to ssh2.
  function admit(socket, ip) {
    // ssh2 identifies a connection by the socket's own address; behind a proxy that
    // is the proxy's, so logs show the visitor's address alongside it.
    const key = `${socket.remoteAddress}:${socket.remotePort}`;
    const remote = ip === socket.remoteAddress ? key : `${ip} via ${key}`;
    const perIp = connectionsByIp.get(ip) || 0;
    const totalPerIp = totalByIp.get(ip) || 0;

    if (socket.destroyed) return;

    if (
      shuttingDown ||
      (settings.hardMaxConnections && totalConnections >= settings.hardMaxConnections) ||
      (settings.hardMaxConnectionsPerIp && totalPerIp >= settings.hardMaxConnectionsPerIp)
    ) {
      socket.destroy();
      droppedSinceLog += 1;
      if (Date.now() - lastDropLog > 10000) {
        log(`dropped ${droppedSinceLog} connection(s) at the hard ceiling (latest ${remote})`);
        droppedSinceLog = 0;
        lastDropLog = Date.now();
      }
      return;
    }

    let refusal = null;
    if (settings.maxConnections && openConnections >= settings.maxConnections) {
      refusal = "Too many visitors right now, please try again in a minute.";
    } else if (settings.maxConnectionsPerIp && perIp >= settings.maxConnectionsPerIp) {
      refusal = `Too many connections from your address (max ${settings.maxConnectionsPerIp}). Close one and try again.`;
    }

    totalConnections += 1;
    totalByIp.set(ip, totalPerIp + 1);
    if (refusal) {
      log(`refusing ${remote}: ${refusal}`);
    } else {
      openConnections += 1;
      connectionsByIp.set(ip, perIp + 1);
    }

    // Refusal connections get a short, fixed lifetime. Normal ones must authenticate in time.
    const timeoutMs = refusal ? settings.refusalTimeoutMs : settings.handshakeTimeoutMs;
    const timer = timeoutMs
      ? setTimeout(() => {
          if (!refusal) log(`client ${remote} did not authenticate within ${formatDuration(timeoutMs)}, dropping`);
          socket.destroy();
        }, timeoutMs)
      : null;
    connections.set(key, { refusal, timer, label: remote });

    socket.once("close", () => {
      clearTimeout(timer);
      connections.delete(key);
      totalConnections -= 1;
      decrement(totalByIp, ip);
      if (!refusal) {
        openConnections -= 1;
        decrement(connectionsByIp, ip);
      }
    });

    server.injectSocket(socket);
  }

  // Ends every session with a goodbye and stops listening. Resolves when all
  // clients are gone or the grace period runs out.
  function close(message = "The server is restarting. Thanks for stopping by -- bye!") {
    if (shuttingDown) return Promise.resolve();
    shuttingDown = true;
    content.stop();
    listener.close();
    for (const app of [...apps]) app.close(true, message);
    for (const client of clients) setTimeout(() => client.end(), 250).unref();

    return new Promise((resolve) => {
      const done = () => {
        clearInterval(poll);
        clearTimeout(deadline);
        resolve();
      };
      const poll = setInterval(() => {
        if (clients.size === 0) done();
      }, 50);
      const deadline = setTimeout(done, settings.shutdownGraceMs || 1000);
      poll.unref();
      deadline.unref();
    });
  }

  return new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(settings.port, settings.host, () => {
      listener.off("error", reject);
      listener.on("error", (err) => log(`listener error: ${err.message}`));
      resolve({
        port: listener.address().port,
        address: listener.address().address,
        content,
        close,
        get clientCount() {
          return clients.size;
        },
      });
    });
  });
}

module.exports = { startServer, readSettings, normalizeConfig };

if (require.main === module) {
  // Last resort: one misbehaving client must not take the whole portfolio down.
  process.on("uncaughtException", (err) => {
    console.error(new Date().toISOString(), "uncaughtException:", err);
  });
  process.on("unhandledRejection", (reason) => {
    console.error(new Date().toISOString(), "unhandledRejection:", reason);
  });

  startServer()
    .then((running) => {
      console.log(`SSH portfolio listening on ${running.address}:${running.port}`);
      console.log(`Connect locally with: ssh localhost -p ${running.port}`);

      const shutdown = (signal) => {
        log(`${signal} received, closing ${running.clientCount} connection(s)`);
        running.close().then(() => process.exit(0));
      };
      process.once("SIGINT", () => shutdown("SIGINT"));
      process.once("SIGTERM", () => shutdown("SIGTERM"));
    })
    .catch((err) => {
      console.error(`Failed to start: ${err.message}`);
      process.exit(1);
    });
}
