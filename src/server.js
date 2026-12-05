const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const net = require("node:net");
const { Server } = require("ssh2");

const ROOT = path.resolve(__dirname, "..");
const CONFIG_PATH = path.resolve(ROOT, process.env.PORTFOLIO_CONFIG || "portfolio.config.json");
const HOST_KEY_PATH = path.resolve(ROOT, process.env.HOST_KEY_PATH || ".data/host_rsa");
const SSH_HOST = process.env.SSH_HOST || "0.0.0.0";
const SSH_PORT = Number(process.env.SSH_PORT || process.env.PORT || 2222);

// Limits. A value of 0 disables the corresponding limit.
const MAX_CONNECTIONS = envInt("MAX_CONNECTIONS", 50);
const MAX_CONNECTIONS_PER_IP = envInt("MAX_CONNECTIONS_PER_IP", 3);
const MAX_SESSIONS_PER_CLIENT = envInt("MAX_SESSIONS_PER_CLIENT", 2);
const IDLE_TIMEOUT_MS = envInt("IDLE_TIMEOUT_SECONDS", 300) * 1000;
const HANDSHAKE_TIMEOUT_MS = envInt("HANDSHAKE_TIMEOUT_SECONDS", 20) * 1000;
const KEEPALIVE_INTERVAL_MS = envInt("KEEPALIVE_INTERVAL_SECONDS", 30) * 1000;
const SHUTDOWN_GRACE_MS = envInt("SHUTDOWN_GRACE_SECONDS", 5) * 1000;
// Connections over the caps above still get a short SSH session that only prints
// a refusal message. Above these hard ceilings they are dropped at the TCP level,
// so a flood cannot force unlimited key exchanges.
const HARD_MAX_CONNECTIONS = envInt("HARD_MAX_CONNECTIONS", MAX_CONNECTIONS * 2);
const HARD_MAX_CONNECTIONS_PER_IP = envInt("HARD_MAX_CONNECTIONS_PER_IP", MAX_CONNECTIONS_PER_IP ? MAX_CONNECTIONS_PER_IP + 3 : 0);
const REFUSAL_TIMEOUT_MS = Math.max(1, envInt("REFUSAL_TIMEOUT_SECONDS", 5)) * 1000;

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function formatDuration(ms) {
  const minutes = Math.round(ms / 60000);
  if (minutes >= 1) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const seconds = Math.max(1, Math.round(ms / 1000));
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
  clear: "\x1b[2J\x1b[3J\x1b[H",
  altScreen: "\x1b[?1049h",
  mainScreen: "\x1b[?1049l",
};

const THEMES = [
  {
    key: "ember",
    name: "Ember",
    bg: "#100f0d",
    fg: "#f4efe7",
    muted: "#85786a",
    faint: "#4c443b",
    accent: "#ff5f1f",
    accent2: "#ffd29d",
    good: "#8fd694",
  },
  {
    key: "phosphor",
    name: "Phosphor",
    bg: "#06110d",
    fg: "#d9ffe8",
    muted: "#6f987f",
    faint: "#264234",
    accent: "#50fa7b",
    accent2: "#b8ffd0",
    good: "#8be9fd",
  },
  {
    key: "ink",
    name: "Ink",
    bg: "#0b1020",
    fg: "#e6edf7",
    muted: "#7e8ca8",
    faint: "#273147",
    accent: "#7dd3fc",
    accent2: "#facc15",
    good: "#a7f3d0",
  },
];

const SPINNER = ["|", "/", "-", "\\"];
const PAGES = ["Main", "Links"];

function color(hex) {
  const value = hex.replace("#", "");
  const r = Number.parseInt(value.slice(0, 2), 16);
  const g = Number.parseInt(value.slice(2, 4), 16);
  const b = Number.parseInt(value.slice(4, 6), 16);
  return `\x1b[38;2;${r};${g};${b}m`;
}

function bg(hex) {
  const value = hex.replace("#", "");
  const r = Number.parseInt(value.slice(0, 2), 16);
  const g = Number.parseInt(value.slice(2, 4), 16);
  const b = Number.parseInt(value.slice(4, 6), 16);
  return `\x1b[48;2;${r};${g};${b}m`;
}

function paint(text, hex) {
  return `${color(hex)}${text}${ANSI.reset}`;
}

function strong(text, hex) {
  return `${ANSI.bold}${color(hex)}${text}${ANSI.reset}`;
}

function stripAnsi(value) {
  return String(value).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function visibleLength(value) {
  return stripAnsi(value).length;
}

function padRight(value, width) {
  const needed = width - visibleLength(value);
  return needed > 0 ? `${value}${" ".repeat(needed)}` : value;
}

function center(value, width) {
  const needed = width - visibleLength(value);
  if (needed <= 0) return value;
  const left = Math.floor(needed / 2);
  const right = needed - left;
  return `${" ".repeat(left)}${value}${" ".repeat(right)}`;
}

function centerBlock(content, width, height) {
  const trimmed = trimVerticalContent(content);
  const blockWidth = Math.min(
    Math.max(0, width - 2),
    Math.max(0, ...trimmed.map((line) => visibleLength(line))),
  );
  const topPad = Math.max(0, Math.floor((height - trimmed.length) / 2));
  const lines = Array.from({ length: topPad }, () => " ".repeat(width));

  for (const line of trimmed) {
    const safeLine = truncate(line, blockWidth);
    const leftPad = Math.max(0, Math.floor((width - blockWidth) / 2));
    lines.push(padRight(`${" ".repeat(leftPad)}${padRight(safeLine, blockWidth)}`, width));
  }

  while (lines.length < height) lines.push(" ".repeat(width));
  return lines.slice(0, height);
}

function trimVerticalContent(content) {
  const lines = [...content];
  while (lines.length && visibleLength(lines[0]) === 0) lines.shift();
  while (lines.length && visibleLength(lines[lines.length - 1]) === 0) lines.pop();
  return lines;
}

function truncate(value, width) {
  const plain = stripAnsi(value);
  if (plain.length <= width) return value;
  if (width <= 1) return plain.slice(0, width);
  return `${plain.slice(0, width - 1)}~`;
}

function wrap(text, width) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";

  for (const word of words) {
    if (!line) {
      line = word;
      continue;
    }

    if (line.length + word.length + 1 <= width) {
      line += ` ${word}`;
    } else {
      lines.push(line);
      line = word;
    }
  }

  if (line) lines.push(line);
  return lines.length ? lines : [""];
}

function frameLine(width, theme) {
  return paint("-".repeat(Math.max(0, width)), theme.faint);
}

function loadConfig() {
  const raw = fs.readFileSync(CONFIG_PATH, "utf8");
  return normalizeConfig(JSON.parse(raw));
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
    links: asArray(safe.links).map((link) => ({
      label: link?.label || "Link",
      value: link?.value || "",
    })),
  };
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string" && value.trim()) return [value];
  return [];
}

function ensureHostKey() {
  // HOST_KEY may hold the PEM itself (e.g. from a secret store); "\n" escapes are allowed.
  if (process.env.HOST_KEY) {
    return Buffer.from(process.env.HOST_KEY.replace(/\\n/g, "\n"));
  }

  if (fs.existsSync(HOST_KEY_PATH)) {
    return fs.readFileSync(HOST_KEY_PATH);
  }

  fs.mkdirSync(path.dirname(HOST_KEY_PATH), { recursive: true, mode: 0o700 });

  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 3072,
    privateKeyEncoding: {
      type: "pkcs1",
      format: "pem",
    },
  });

  fs.writeFileSync(HOST_KEY_PATH, privateKey, { mode: 0o600 });
  log(`Generated new host key at ${HOST_KEY_PATH}`);
  return Buffer.from(privateKey);
}

function themeIndexFromConfig(config) {
  const index = THEMES.findIndex((theme) => theme.key === config.theme);
  return index === -1 ? 0 : index;
}

class PortfolioSession {
  constructor(stream, pty, config, options = {}) {
    this.stream = stream;
    this.config = config;
    this.idleTimeoutMs = options.idleTimeoutMs || 0;
    this.onClose = options.onClose || null;
    this.idleTimer = null;
    this.cols = Math.max(40, Number(pty?.cols) || 80);
    this.rows = Math.max(16, Number(pty?.rows) || 24);
    this.page = 0;
    this.scroll = 0;
    this.themeIndex = themeIndexFromConfig(config);
    this.loadingTick = 0;
    this.loaded = false;
    this.typeCursor = 0;
    this.closed = false;
    this.timer = null;
    this.startedAt = Date.now();
    this.homeType = [
      `${config.name} is currently a ${config.currentRole}.`,
      config.tagline,
      ...config.intro,
    ].join("\n\n");
  }

  get theme() {
    return THEMES[this.themeIndex];
  }

  start() {
    this.stream.write(`${ANSI.altScreen}${ANSI.hideCursor}`);
    this.stream.on("data", (chunk) => this.handleInput(chunk));
    this.stream.on("close", () => this.close(false));
    this.stream.on("error", () => this.close(false));

    this.timer = setInterval(() => this.tick(), 70);
    this.resetIdle();
    this.render();
  }

  resetIdle() {
    if (!this.idleTimeoutMs || this.closed) return;
    if (this.idleTimer) {
      this.idleTimer.refresh();
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.close(true, `No input for ${formatDuration(this.idleTimeoutMs)}, closing the session. Thanks for stopping by -- bye!`);
    }, this.idleTimeoutMs);
  }

  resize(pty) {
    this.cols = Math.max(40, Number(pty?.cols) || this.cols);
    this.rows = Math.max(16, Number(pty?.rows) || this.rows);
    this.clampScroll();
    this.render();
  }

  tick() {
    if (this.closed) return;

    if (!this.loaded) {
      this.loadingTick += 1;
      if (Date.now() - this.startedAt > 900) {
        this.loaded = true;
      }
      this.render();
      return;
    }

    if (this.page === 0 && this.typeCursor < this.homeType.length) {
      this.typeCursor += this.typeCursor < 20 ? 2 : 4;
      this.render();
    }
  }

  handleInput(chunk) {
    const input = chunk.toString("utf8");
    if (!input || this.closed) return;
    this.resetIdle();

    for (const key of tokenizeInput(input)) {
      if (this.closed) break;
      this.handleKey(key);
    }
  }

  handleKey(input) {
    if (input.includes("\x03") || input === "q" || input === "\x1b") {
      this.close(true);
      return;
    }

    if (!this.loaded) {
      this.loaded = true;
    }

    if (input === "t") {
      this.themeIndex = (this.themeIndex + 1) % THEMES.length;
      this.render();
      return;
    }

    if (/^[0-1]$/.test(input)) {
      this.page = Number(input);
      this.scroll = 0;
      this.render();
      return;
    }

    if (input === "\t" || input === "\x1b[C" || input === "l") {
      this.page = (this.page + 1) % PAGES.length;
      this.scroll = 0;
      this.render();
      return;
    }

    if (input === "\x1b[Z" || input === "\x1b[D" || input === "h") {
      this.page = (this.page + PAGES.length - 1) % PAGES.length;
      this.scroll = 0;
      this.render();
      return;
    }

    if (input === "g") {
      this.scroll = 0;
      this.render();
      return;
    }

    if (input === "G") {
      this.scroll = 9999;
      this.clampScroll();
      this.render();
      return;
    }

    if (input === "\x1b[A" || input === "k") {
      this.moveVertical(-1);
      return;
    }

    if (input === "\x1b[B" || input === "j") {
      this.moveVertical(1);
    }
  }

  moveVertical(direction) {
    this.scroll += direction;
    this.clampScroll();

    this.render();
  }

  render() {
    if (this.closed) return;

    if (!this.loaded) {
      this.stream.write(`${ANSI.clear}${bg(this.theme.bg)}${color(this.theme.fg)}`);
      this.renderLoading();
      this.stream.write(ANSI.reset);
      return;
    }

    const width = this.cols;
    const height = this.rows;
    const lines = [];

    lines.push(this.renderHeader(width));
    lines.push(frameLine(width, this.theme));

    const bodyHeight = Math.max(1, height - 4);
    const content = trimVerticalContent(this.renderPage(this.contentWidth(width)));
    const maxScroll = Math.max(0, content.length - bodyHeight);
    this.scroll = clamp(this.scroll, 0, maxScroll);
    const visible = content.length > bodyHeight ? content.slice(this.scroll, this.scroll + bodyHeight) : content;
    lines.push(...centerBlock(visible, width, bodyHeight));

    lines.push(frameLine(width, this.theme));
    lines.push(this.renderFooter(width));

    this.stream.write(`${ANSI.clear}${bg(this.theme.bg)}${color(this.theme.fg)}${lines.join("\r\n")}${ANSI.reset}`);
  }

  renderLoading() {
    const spinner = SPINNER[this.loadingTick % SPINNER.length];
    const label = `${paint(spinner, this.theme.accent)} Loading hi.akhileshw.xyz`;
    const topPad = Math.max(0, Math.floor(this.rows / 2) - 1);
    const lines = Array.from({ length: topPad }, () => "");
    lines.push(center(label, this.cols));
    this.stream.write(lines.join("\r\n"));
  }

  renderHeader(width) {
    const tabs = PAGES.map((page, index) => {
      const label = `${index} ${page}`;
      return index === this.page ? strong(`[${label}]`, this.theme.accent) : paint(` ${label} `, this.theme.muted);
    }).join(" ");

    const themeLabel = paint(`theme:${this.theme.name}`, this.theme.muted);
    return center(`${tabs}  ${themeLabel}`, width);
  }

  renderFooter(width) {
    const middle = `${paint("h/l", this.theme.accent)} nav  ${paint("j/k", this.theme.accent)} scroll  ${paint("t", this.theme.accent)} theme  ${paint("q", this.theme.accent)} quit`;
    return center(middle, width);
  }

  contentWidth(width) {
    return Math.max(24, Math.min(width - 4, 96));
  }

  renderPage(width) {
    if (this.page === 0) return this.renderHome(width);
    return this.renderLinks(width);
  }

  renderHome(width) {
    const art = this.config.asciiArt.map((line) => paint(line, this.theme.accent));
    const typed = this.homeType.slice(0, Math.min(this.typeCursor, this.homeType.length));
    const cursor = this.typeCursor < this.homeType.length ? paint("_", this.theme.accent) : "";
    const copy = typed.split("\n").flatMap((line) => wrap(line, Math.max(24, width > 88 ? Math.floor(width * 0.45) : width - 4)));
    if (copy.length) copy[copy.length - 1] += cursor;

    const meta = [
      strong(this.config.name, this.theme.accent2),
      paint(this.config.title, this.theme.good),
      paint(this.config.location, this.theme.muted),
      "",
      ...copy,
    ];

    if (width >= 88) {
      const leftWidth = Math.min(42, Math.floor(width * 0.45));
      const rightWidth = width - leftWidth - 4;
      const rows = Math.max(art.length, meta.length);
      const output = [];
      for (let index = 0; index < rows; index += 1) {
        output.push(`${padRight(art[index] || "", leftWidth)}    ${padRight(meta[index] || "", rightWidth)}`);
      }
      output.push("");
      output.push(paint("Try: 0 main | 1 links | t theme | q quit", this.theme.muted));
      return output;
    }

    return [
      ...art,
      "",
      ...meta,
      "",
      paint("Try: 0 main | 1 links | t theme | q quit", this.theme.muted),
    ];
  }

  renderLinks(width) {
    const lines = [
      strong("Links", this.theme.accent),
      "",
      ...wrap("A few direct ways to find me outside this SSH session.", width),
      "",
    ];

    for (const link of this.config.links) {
      lines.push(`${paint(padRight(link.label, 10), this.theme.muted)} ${paint(link.value, this.theme.accent2)}`);
    }

    lines.push("");
    lines.push(frameLine(Math.min(width, 52), this.theme));
    lines.push("");
    lines.push(`${paint("SSH", this.theme.muted)}  ${this.config.command}`);
    lines.push(`${paint("Quit", this.theme.muted)} q or ctrl+c`);
    return lines;
  }

  clampScroll() {
    const bodyHeight = Math.max(1, this.rows - 4);
    const contentLength = this.loaded ? trimVerticalContent(this.renderPage(this.contentWidth(this.cols))).length : 0;
    this.scroll = clamp(this.scroll, 0, Math.max(0, contentLength - bodyHeight));
  }

  close(sendMessage, message = "bye") {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.idleTimer) clearTimeout(this.idleTimer);

    try {
      if (sendMessage) {
        this.stream.write(`${ANSI.clear}${ANSI.showCursor}${ANSI.mainScreen}${ANSI.reset}`);
        this.stream.end(`${message}\r\n`);
      } else {
        this.stream.write(`${ANSI.showCursor}${ANSI.mainScreen}${ANSI.reset}`);
        this.stream.end();
      }
    } catch {
      // The channel may already be gone; nothing left to tell the client.
    }

    if (this.onClose) this.onClose();
  }
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function tokenizeInput(input) {
  const tokens = [];
  for (let index = 0; index < input.length; index += 1) {
    if (input[index] === "\x1b" && input[index + 1] === "[") {
      tokens.push(input.slice(index, index + 3));
      index += 2;
    } else {
      tokens.push(input[index]);
    }
  }
  return tokens;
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

function startServer() {
  const config = loadConfig();
  const hostKey = ensureHostKey();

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

  const server = new Server({ hostKeys: [hostKey], keepaliveInterval: KEEPALIVE_INTERVAL_MS || undefined }, (client, info) => {
    const remote = `${info.ip}:${info.port}`;
    const meta = connections.get(remote);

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
      if (IDLE_TIMEOUT_MS) {
        shellTimer = setTimeout(() => {
          log(`client ${remote} opened no shell within ${formatDuration(IDLE_TIMEOUT_MS)}, disconnecting`);
          client.end();
        }, IDLE_TIMEOUT_MS);
      }

      client.on("session", (accept, reject) => {
        if (shuttingDown || (MAX_SESSIONS_PER_CLIENT && sessionCount >= MAX_SESSIONS_PER_CLIENT)) {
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

        session.on("pty", (acceptPty, rejectPty, info) => {
          pty = {
            cols: info.cols || pty.cols,
            rows: info.rows || pty.rows,
            term: info.term || pty.term,
          };
          if (acceptPty) acceptPty();
        });

        session.on("window-change", (acceptResize, rejectResize, info) => {
          pty = {
            cols: info.cols || pty.cols,
            rows: info.rows || pty.rows,
            term: pty.term,
          };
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

          app = new PortfolioSession(stream, pty, loadConfig(), {
            idleTimeoutMs: IDLE_TIMEOUT_MS,
            onClose: () => apps.delete(app),
          });
          apps.add(app);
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
  });

  server.on("error", (err) => {
    log(`ssh server error: ${err.message}`);
  });

  // Own the TCP listener so connection caps and the handshake timeout apply
  // before any SSH work is done for a socket.
  const listener = net.createServer((socket) => {
    const ip = socket.remoteAddress || "unknown";
    const remote = `${ip}:${socket.remotePort}`;
    const perIp = connectionsByIp.get(ip) || 0;
    const totalPerIp = totalByIp.get(ip) || 0;

    socket.on("error", () => {
      // Reported through the ssh2 client's error event once handed over.
    });

    if (
      shuttingDown ||
      (HARD_MAX_CONNECTIONS && totalConnections >= HARD_MAX_CONNECTIONS) ||
      (HARD_MAX_CONNECTIONS_PER_IP && totalPerIp >= HARD_MAX_CONNECTIONS_PER_IP)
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
    if (MAX_CONNECTIONS && openConnections >= MAX_CONNECTIONS) {
      refusal = "Too many visitors right now, please try again in a minute.";
    } else if (MAX_CONNECTIONS_PER_IP && perIp >= MAX_CONNECTIONS_PER_IP) {
      refusal = `Too many connections from your address (max ${MAX_CONNECTIONS_PER_IP}). Close one and try again.`;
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
    const timeoutMs = refusal ? REFUSAL_TIMEOUT_MS : HANDSHAKE_TIMEOUT_MS;
    const timer = timeoutMs
      ? setTimeout(() => {
          if (!refusal) log(`client ${remote} did not authenticate within ${formatDuration(timeoutMs)}, dropping`);
          socket.destroy();
        }, timeoutMs)
      : null;
    connections.set(remote, { refusal, timer });

    socket.once("close", () => {
      clearTimeout(timer);
      connections.delete(remote);
      totalConnections -= 1;
      decrement(totalByIp, ip);
      if (!refusal) {
        openConnections -= 1;
        decrement(connectionsByIp, ip);
      }
    });

    server.injectSocket(socket);
  });

  listener.on("error", (err) => {
    console.error(`Failed to listen on ${SSH_HOST}:${SSH_PORT}: ${err.message}`);
    process.exit(1);
  });

  listener.listen(SSH_PORT, SSH_HOST, () => {
    const address = listener.address();
    console.log(`SSH portfolio listening on ${address.address}:${address.port}`);
    console.log(`Connect locally with: ssh localhost -p ${address.port}`);
  });

  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${signal} received, closing ${clients.size} connection(s)`);

    listener.close();
    for (const app of [...apps]) {
      app.close(true, "The server is restarting. Thanks for stopping by -- bye!");
    }
    for (const client of clients) {
      setTimeout(() => client.end(), 250).unref();
    }

    const finish = () => process.exit(0);
    const waitForClients = setInterval(() => {
      if (clients.size === 0) finish();
    }, 100);
    waitForClients.unref();
    setTimeout(finish, SHUTDOWN_GRACE_MS || 1000).unref();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

// Last resort: one misbehaving client must not take the whole portfolio down.
process.on("uncaughtException", (err) => {
  console.error(new Date().toISOString(), "uncaughtException:", err);
});
process.on("unhandledRejection", (reason) => {
  console.error(new Date().toISOString(), "unhandledRejection:", reason);
});

startServer();
