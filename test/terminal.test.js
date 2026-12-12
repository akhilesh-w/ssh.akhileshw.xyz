const test = require("node:test");
const assert = require("node:assert/strict");
const { tokenizeInput, stripAnsi, visibleLength, truncate, wrap, link, paint } = require("../src/terminal");
const { timeAgo } = require("../src/content");
const { linkTarget } = require("../src/session");
const { parseProxyHeader } = require("../src/proxy-protocol");

test("tokenizeInput keeps escape sequences whole", () => {
  assert.deepEqual(tokenizeInput("jk\x1b[A\x1b[B"), ["j", "k", "\x1b[A", "\x1b[B"]);
  assert.deepEqual(tokenizeInput("\x1b[1;5C"), ["\x1b[1;5C"]);
  assert.deepEqual(tokenizeInput("\x1b[5~\x1b[6~"), ["\x1b[5~", "\x1b[6~"]);
});

test("tokenizeInput normalizes SS3 arrows instead of reading them as Esc", () => {
  assert.deepEqual(tokenizeInput("\x1bOA\x1bOD"), ["\x1b[A", "\x1b[D"]);
});

test("tokenizeInput keeps Alt+key apart from a lone Esc", () => {
  assert.deepEqual(tokenizeInput("\x1bq"), ["\x1bq"]);
  assert.deepEqual(tokenizeInput("\x1b"), ["\x1b"]);
  assert.deepEqual(tokenizeInput("\x1b\x1b"), ["\x1b", "\x1b"]);
});

test("stripAnsi removes colors and hyperlinks", () => {
  const styled = paint(link("site", "https://example.com"), "#ff0000");
  assert.equal(stripAnsi(styled), "site");
  assert.equal(visibleLength(styled), 4);
});

test("truncate respects visible width", () => {
  assert.equal(truncate("hello world", 6), "hello~");
  assert.equal(truncate(paint("short", "#ffffff"), 10), paint("short", "#ffffff"));
});

test("wrap breaks on word boundaries", () => {
  assert.deepEqual(wrap("one two three four", 9), ["one two", "three", "four"]);
  assert.deepEqual(wrap("", 10), [""]);
});

test("timeAgo formats relative times", () => {
  const now = Date.UTC(2026, 0, 1, 12);
  assert.equal(timeAgo(now - 30 * 1000, now), "just now");
  assert.equal(timeAgo(now - 5 * 60 * 1000, now), "5m ago");
  assert.equal(timeAgo(now - 3 * 3600 * 1000, now), "3h ago");
  assert.equal(timeAgo(now - 2 * 86400 * 1000, now), "2d ago");
});

test("linkTarget turns emails and URLs into link targets", () => {
  assert.equal(linkTarget("hello@akhileshw.xyz"), "mailto:hello@akhileshw.xyz");
  assert.equal(linkTarget("https://akhileshw.xyz"), "https://akhileshw.xyz");
  assert.equal(linkTarget("not a link"), "");
});

test("parseProxyHeader reads PROXY v1 lines and rejects bad ones", () => {
  assert.deepEqual(parseProxyHeader("PROXY TCP4 203.0.113.7 10.0.0.1 51234 22"), { ip: "203.0.113.7" });
  assert.deepEqual(parseProxyHeader("PROXY TCP6 2001:db8::1 2001:db8::2 51234 22"), { ip: "2001:db8::1" });
  assert.deepEqual(parseProxyHeader("PROXY UNKNOWN"), { ip: null });
  assert.equal(parseProxyHeader("SSH-2.0-OpenSSH_9.8"), null);
  assert.equal(parseProxyHeader("PROXY TCP4 2001:db8::1 10.0.0.1 1 22"), null);
  assert.equal(parseProxyHeader("PROXY TCP4 203.0.113.7 10.0.0.1 99999 22"), null);
  assert.equal(parseProxyHeader("PROXY TCP4 203.0.113.7 10.0.0.1 1"), null);
});
