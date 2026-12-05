// One visitor's interactive portfolio: pages, themes, input and rendering.

const {
  ANSI,
  color,
  bg,
  paint,
  strong,
  link,
  visibleLength,
  padRight,
  center,
  truncate,
  wrap,
  clamp,
  tokenizeInput,
} = require("./terminal");
const { timeAgo } = require("./content");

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
const PAGES = ["Main", "Projects", "Writing", "Links"];
const TICK_MS = 70;
const LOADING_MS = 900;
const CLOCK_REFRESH_MS = 30000;

function formatDuration(ms) {
  const minutes = Math.round(ms / 60000);
  if (minutes >= 1) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const seconds = Math.max(1, Math.round(ms / 1000));
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

function themeIndexFromConfig(config) {
  const index = THEMES.findIndex((theme) => theme.key === config.theme);
  return index === -1 ? 0 : index;
}

function trimVerticalContent(content) {
  const lines = [...content];
  while (lines.length && visibleLength(lines[0]) === 0) lines.shift();
  while (lines.length && visibleLength(lines[lines.length - 1]) === 0) lines.pop();
  return lines;
}

function centerBlock(content, width, height) {
  const trimmed = trimVerticalContent(content);
  const blockWidth = Math.min(
    Math.max(0, width - 2),
    Math.max(0, ...trimmed.map((line) => visibleLength(line))),
  );
  const topPad = Math.max(0, Math.floor((height - trimmed.length) / 2));
  const leftPad = Math.max(0, Math.floor((width - blockWidth) / 2));
  const lines = Array.from({ length: topPad }, () => "");

  for (const line of trimmed) {
    lines.push(`${" ".repeat(leftPad)}${truncate(line, blockWidth)}`);
  }

  while (lines.length < height) lines.push("");
  return lines.slice(0, height);
}

function displayUrl(url) {
  return String(url).replace(/^https?:\/\//, "").replace(/^mailto:/, "").replace(/\/$/, "");
}

function linkTarget(value) {
  if (/^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(value)) return `mailto:${value}`;
  if (/^https?:\/\//.test(value)) return value;
  return "";
}

class PortfolioSession {
  constructor(stream, pty, config, options = {}) {
    this.stream = stream;
    this.config = config;
    this.content = options.content || null;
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
    this.lastFrame = "";
    this.lastRenderAt = 0;
    this.needsClear = true;
    this.seenContentVersion = this.content ? this.content.version : 0;
    this.homeType = [`${config.name} is currently a ${config.currentRole}.`, config.tagline, ...config.intro]
      .filter(Boolean)
      .join("\n\n");
  }

  get theme() {
    return THEMES[this.themeIndex];
  }

  start() {
    this.stream.write(`${ANSI.altScreen}${ANSI.hideCursor}`);
    this.stream.on("data", (chunk) => this.handleInput(chunk));
    // The client closed its input (e.g. a script piping into `ssh -tt`): free the slot.
    this.stream.on("end", () => this.close(true));
    this.stream.on("close", () => this.close(false));
    this.stream.on("error", () => this.close(false));

    this.timer = setInterval(() => this.tick(), TICK_MS);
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
    this.needsClear = true;
    this.clampScroll();
    this.render();
  }

  tick() {
    if (this.closed) return;

    if (!this.loaded) {
      this.loadingTick += 1;
      if (Date.now() - this.startedAt > LOADING_MS) this.loaded = true;
      this.render();
      return;
    }

    if (this.page === 0 && this.typeCursor < this.homeType.length) {
      this.typeCursor += this.typeCursor < 20 ? 2 : 5;
      this.render();
      return;
    }

    if (this.content && this.content.version !== this.seenContentVersion) {
      this.seenContentVersion = this.content.version;
      this.clampScroll();
      this.render();
      return;
    }

    // Keeps relative times such as "3m ago" fresh; unchanged frames are not sent.
    if (Date.now() - this.lastRenderAt > CLOCK_REFRESH_MS) this.render();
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

  handleKey(key) {
    if (key === "\x03" || key === "\x04" || key === "q" || key === "\x1b") {
      this.close(true);
      return;
    }

    if (!this.loaded) this.loaded = true;

    // Space or Enter finishes the typing animation on the main page.
    if (this.page === 0 && this.typeCursor < this.homeType.length && (key === " " || key === "\r")) {
      this.typeCursor = this.homeType.length;
      this.render();
      return;
    }

    if (key === "t") {
      this.themeIndex = (this.themeIndex + 1) % THEMES.length;
      this.needsClear = true;
      this.render();
      return;
    }

    if (/^[0-9]$/.test(key) && Number(key) < PAGES.length) {
      this.goTo(Number(key));
      return;
    }

    if (key === "\t" || key === "\x1b[C" || key === "l") {
      this.goTo((this.page + 1) % PAGES.length);
      return;
    }

    if (key === "\x1b[Z" || key === "\x1b[D" || key === "h") {
      this.goTo((this.page + PAGES.length - 1) % PAGES.length);
      return;
    }

    if (key === "g" || key === "\x1b[H") {
      this.scroll = 0;
      this.render();
      return;
    }

    if (key === "G" || key === "\x1b[F") {
      this.scroll = Number.MAX_SAFE_INTEGER;
      this.clampScroll();
      this.render();
      return;
    }

    if (key === "\x1b[A" || key === "k") this.moveVertical(-1);
    else if (key === "\x1b[B" || key === "j") this.moveVertical(1);
    else if (key === "\x1b[5~") this.moveVertical(-Math.max(1, this.rows - 6));
    else if (key === "\x1b[6~" || key === " ") this.moveVertical(Math.max(1, this.rows - 6));
  }

  goTo(page) {
    this.page = page;
    this.scroll = 0;
    this.render();
  }

  moveVertical(delta) {
    this.scroll += delta;
    this.clampScroll();
    this.render();
  }

  // Draws a full frame over the previous one (cursor home, every cell rewritten)
  // instead of clearing the screen first, so animation does not flicker. The theme
  // background is re-applied after every color reset so it covers the whole screen.
  render() {
    if (this.closed) return;

    const width = this.cols;
    const lines = this.loaded ? this.renderScreen(width, this.rows) : this.renderLoading(width, this.rows);
    const base = `${bg(this.theme.bg)}${color(this.theme.fg)}`;
    const body = lines
      .map((line) => `${base}${padRight(line, width)}`.split(ANSI.reset).join(`${ANSI.reset}${base}`))
      .join("\r\n");
    const frame = `${ANSI.home}${body}${ANSI.reset}`;

    this.lastRenderAt = Date.now();
    if (!this.needsClear && frame === this.lastFrame) return;

    const prefix = this.needsClear ? `${base}${ANSI.eraseScreen}` : "";
    this.needsClear = false;
    this.lastFrame = frame;
    this.stream.write(`${prefix}${frame}`);
  }

  renderLoading(width, height) {
    const spinner = SPINNER[this.loadingTick % SPINNER.length];
    const host = displayUrl(this.config.command.replace(/^ssh\s+/, "")) || "portfolio";
    const label = `${paint(spinner, this.theme.accent)} Loading ${host}`;
    const lines = Array.from({ length: height }, () => "");
    lines[Math.max(0, Math.floor(height / 2) - 1)] = center(label, width);
    return lines;
  }

  renderScreen(width, height) {
    const bodyHeight = Math.max(1, height - 4);
    const content = trimVerticalContent(this.renderPage(this.contentWidth(width)));
    const maxScroll = Math.max(0, content.length - bodyHeight);
    this.scroll = clamp(this.scroll, 0, maxScroll);
    const visible = content.length > bodyHeight ? content.slice(this.scroll, this.scroll + bodyHeight) : content;

    return [
      this.renderHeader(width),
      this.frameLine(width),
      ...centerBlock(visible, width, bodyHeight),
      this.frameLine(width),
      this.renderFooter(width, maxScroll),
    ];
  }

  frameLine(width) {
    return paint("-".repeat(Math.max(0, width)), this.theme.faint);
  }

  // Picks the most detailed variant that fits, so narrow terminals never wrap.
  fit(variants, width) {
    const fitting = variants.find((variant) => visibleLength(variant) <= width);
    return center(fitting === undefined ? truncate(variants[variants.length - 1], width) : fitting, width);
  }

  renderHeader(width) {
    const tab = (index, label) =>
      index === this.page ? strong(`[${label}]`, this.theme.accent) : paint(` ${label} `, this.theme.muted);
    const full = PAGES.map((page, index) => tab(index, `${index} ${page}`)).join(" ");
    const compact = PAGES.map((page, index) => tab(index, index === this.page ? `${index} ${page}` : `${index}`)).join("");
    const themeLabel = paint(`theme:${this.theme.name}`, this.theme.muted);
    return this.fit([`${full}  ${themeLabel}`, full, compact], width);
  }

  renderFooter(width, maxScroll) {
    const key = (text) => paint(text, this.theme.accent);
    const scroll = maxScroll > 0 ? `  ${key("j/k")} scroll` : "";
    return this.fit(
      [
        `${key("h/l")} pages  ${key("0-3")} jump${scroll}  ${key("t")} theme  ${key("q")} quit`,
        `${key("h/l")} pages${scroll}  ${key("t")} theme  ${key("q")} quit`,
        `${key("h/l")} ${key("j/k")} ${key("t")} ${key("q")}`,
      ],
      width,
    );
  }

  contentWidth(width) {
    return Math.max(24, Math.min(width - 4, 96));
  }

  renderPage(width) {
    if (this.page === 1) return this.renderProjects(width);
    if (this.page === 2) return this.renderWriting(width);
    if (this.page === 3) return this.renderLinks(width);
    return this.renderHome(width);
  }

  nowPlayingLine(width) {
    const track = this.content?.nowPlaying;
    if (!track) return null;

    const prefix = track.isPlaying ? "Now playing: " : "Last played: ";
    const suffix = !track.isPlaying && track.lastPlayedAt ? ` (${timeAgo(track.lastPlayedAt)})` : "";
    const song = [track.title, track.artist].filter(Boolean).join(" - ");
    const room = Math.max(8, width - 2 - prefix.length - suffix.length);
    const songText = truncate(song, room);

    return `${paint(track.isPlaying ? "♪" : "~", this.theme.accent)} ${paint(prefix, this.theme.muted)}${paint(link(songText, track.url), this.theme.accent2)}${paint(suffix, this.theme.muted)}`;
  }

  renderHome(width) {
    const theme = this.theme;
    const art = this.config.asciiArt.map((line) => paint(line, theme.accent));
    const wide = width >= 88;
    const leftWidth = Math.min(42, Math.floor(width * 0.45));
    const metaWidth = wide ? width - leftWidth - 4 : width;
    const copyWidth = Math.max(24, wide ? metaWidth : width - 4);

    const typed = this.homeType.slice(0, Math.min(this.typeCursor, this.homeType.length));
    const typing = this.typeCursor < this.homeType.length;
    const copy = typed.split("\n").flatMap((line) => wrap(line, copyWidth));
    if (copy.length && typing) copy[copy.length - 1] += paint("_", theme.accent);
    // Reserve the finished text's height so the block does not drift while typing.
    const fullHeight = this.homeType.split("\n").flatMap((line) => wrap(line, copyWidth)).length;
    while (copy.length < fullHeight) copy.push("");

    const nowPlaying = this.nowPlayingLine(metaWidth);
    const meta = [
      strong(this.config.name, theme.accent2),
      paint(this.config.title, theme.good),
      paint(this.config.location, theme.muted),
      ...(nowPlaying ? ["", nowPlaying] : []),
      "",
      ...copy,
    ];

    const hint = paint(
      PAGES.slice(1)
        .map((page, index) => `${index + 1} ${page.toLowerCase()}`)
        .concat(["t theme", "q quit"])
        .join(" | "),
      theme.muted,
    );

    if (wide) {
      const rows = Math.max(art.length, meta.length);
      const output = [];
      for (let index = 0; index < rows; index += 1) {
        output.push(`${padRight(art[index] || "", leftWidth)}    ${meta[index] || ""}`);
      }
      return [...output, "", hint];
    }

    return [...art, "", ...meta, "", hint];
  }

  renderProjects(width) {
    const theme = this.theme;
    const projects = this.config.projects;
    const lines = [strong("Projects", theme.accent), ""];

    if (!projects.length) {
      lines.push(paint("Nothing listed yet.", theme.muted));
      return lines;
    }

    const nameWidth = Math.min(24, Math.max(...projects.map((project) => project.name.length)) + 2);
    for (const project of projects) {
      const name = strong(link(project.name, project.url), theme.accent2);
      const detail = project.detail ? paint(project.detail, theme.fg) : "";
      lines.push(`${padRight(name, nameWidth)}${detail}`);
      if (project.url) lines.push(`${" ".repeat(nameWidth)}${paint(link(displayUrl(project.url), project.url), theme.muted)}`);
      lines.push("");
    }

    return lines;
  }

  renderWriting(width) {
    const theme = this.theme;
    const blogUrl = `${this.content?.siteUrl || "https://akhileshw.xyz"}/blog`;
    const lines = [
      strong("Writing", theme.accent),
      paint(`Latest posts from ${link(displayUrl(blogUrl), blogUrl)}`, theme.muted),
      "",
    ];

    const posts = this.content?.posts || [];
    if (!posts.length) {
      const message = this.content?.enabled === false || this.content?.postsLoaded
        ? "No posts to show here yet."
        : "Couldn't reach the blog just now. Try again in a bit.";
      lines.push(paint(message, theme.muted));
      lines.push(paint(link(blogUrl, blogUrl), theme.accent2));
      return lines;
    }

    const dateWidth = Math.max(...posts.map((post) => post.date.length)) + 3;
    const textWidth = Math.max(16, width - dateWidth);
    for (const post of posts) {
      lines.push(`${paint(padRight(post.date, dateWidth), theme.muted)}${strong(link(truncate(post.title, textWidth), post.url), theme.accent2)}`);
      if (post.description) {
        for (const line of wrap(post.description, textWidth)) {
          lines.push(`${" ".repeat(dateWidth)}${paint(line, theme.muted)}`);
        }
      }
      lines.push("");
    }

    return lines;
  }

  renderLinks(width) {
    const theme = this.theme;
    const lines = [
      strong("Links", theme.accent),
      "",
      ...wrap("A few direct ways to find me outside this SSH session.", width),
      "",
    ];

    const labelWidth = Math.max(10, ...this.config.links.map((item) => item.label.length + 2));
    for (const item of this.config.links) {
      const target = linkTarget(item.value);
      lines.push(`${paint(padRight(item.label, labelWidth), theme.muted)}${paint(link(item.value, target), theme.accent2)}`);
    }

    lines.push("");
    lines.push(this.frameLine(Math.min(width, 52)));
    lines.push("");
    lines.push(`${paint(padRight("SSH", labelWidth), theme.muted)}${this.config.command}`);
    lines.push(`${paint(padRight("Quit", labelWidth), theme.muted)}q or ctrl+c`);
    return lines;
  }

  clampScroll() {
    if (!this.loaded) return;
    const bodyHeight = Math.max(1, this.rows - 4);
    const contentLength = trimVerticalContent(this.renderPage(this.contentWidth(this.cols))).length;
    this.scroll = clamp(this.scroll, 0, Math.max(0, contentLength - bodyHeight));
  }

  close(sendMessage, message = "bye") {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.idleTimer) clearTimeout(this.idleTimer);

    try {
      if (sendMessage) {
        this.stream.write(`${ANSI.reset}${ANSI.clear}${ANSI.showCursor}${ANSI.mainScreen}`);
        this.stream.end(`${message}\r\n`);
      } else {
        this.stream.write(`${ANSI.reset}${ANSI.showCursor}${ANSI.mainScreen}`);
        this.stream.end();
      }
    } catch {
      // The channel may already be gone; nothing left to tell the client.
    }

    if (this.onClose) this.onClose();
  }
}

module.exports = { PortfolioSession, THEMES, PAGES, formatDuration, centerBlock, linkTarget };
