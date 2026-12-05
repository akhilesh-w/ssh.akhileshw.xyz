// Terminal helpers: ANSI colors, width-aware layout and input tokenizing.

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
  home: "\x1b[H",
  eraseScreen: "\x1b[2J",
  clear: "\x1b[2J\x1b[3J\x1b[H",
  altScreen: "\x1b[?1049h",
  mainScreen: "\x1b[?1049l",
};

function rgb(hex) {
  const value = hex.replace("#", "");
  return [0, 2, 4].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16));
}

function color(hex) {
  return `\x1b[38;2;${rgb(hex).join(";")}m`;
}

function bg(hex) {
  return `\x1b[48;2;${rgb(hex).join(";")}m`;
}

function paint(text, hex) {
  return `${color(hex)}${text}${ANSI.reset}`;
}

function strong(text, hex) {
  return `${ANSI.bold}${color(hex)}${text}${ANSI.reset}`;
}

// OSC 8 hyperlink: clickable in most modern terminals, plain text elsewhere.
function link(text, url) {
  if (!url) return text;
  return `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
}

const OSC_PATTERN = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function stripAnsi(value) {
  return String(value).replace(OSC_PATTERN, "").replace(CSI_PATTERN, "");
}

function visibleLength(value) {
  return [...stripAnsi(value)].length;
}

function padRight(value, width) {
  const needed = width - visibleLength(value);
  return needed > 0 ? `${value}${" ".repeat(needed)}` : value;
}

function center(value, width) {
  const needed = width - visibleLength(value);
  if (needed <= 0) return value;
  const left = Math.floor(needed / 2);
  return `${" ".repeat(left)}${value}${" ".repeat(needed - left)}`;
}

function truncate(value, width) {
  if (visibleLength(value) <= width) return value;
  const plain = [...stripAnsi(value)];
  if (width <= 1) return plain.slice(0, width).join("");
  return `${plain.slice(0, width - 1).join("")}~`;
}

function wrap(text, width) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";

  for (const word of words) {
    if (!line) {
      line = word;
    } else if (line.length + word.length + 1 <= width) {
      line += ` ${word}`;
    } else {
      lines.push(line);
      line = word;
    }
  }

  if (line) lines.push(line);
  return lines.length ? lines : [""];
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

// Splits raw input into keys. Full CSI sequences (e.g. "\x1b[1;5C") stay whole,
// SS3 arrows ("\x1bOA", sent in application cursor mode) are normalized to CSI,
// and Alt+key ("\x1bx") is kept as one token so it is never mistaken for Esc.
function tokenizeInput(input) {
  const tokens = [];
  let index = 0;

  while (index < input.length) {
    const char = input[index];

    if (char !== "\x1b") {
      tokens.push(char);
      index += 1;
      continue;
    }

    const next = input[index + 1];

    if (next === "[") {
      let end = index + 2;
      while (end < input.length && !/[@-~]/.test(input[end])) end += 1;
      tokens.push(input.slice(index, end + 1));
      index = end + 1;
      continue;
    }

    if (next === "O" && index + 2 < input.length) {
      tokens.push(`\x1b[${input[index + 2]}`);
      index += 3;
      continue;
    }

    if (next !== undefined && next !== "\x1b") {
      tokens.push(`\x1b${next}`);
      index += 2;
      continue;
    }

    tokens.push("\x1b");
    index += 1;
  }

  return tokens;
}

module.exports = {
  ANSI,
  color,
  bg,
  paint,
  strong,
  link,
  stripAnsi,
  visibleLength,
  padRight,
  center,
  truncate,
  wrap,
  clamp,
  tokenizeInput,
};
