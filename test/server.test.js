// End-to-end: starts the real server on a random port and drives it with an SSH client.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { Client } = require("ssh2");
const { startServer } = require("../src/server");
const { stripAnsi, visibleLength } = require("../src/terminal");

const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-portfolio-test-"));
const hostKeyPath = path.join(keyDir, "host_rsa");

const POSTS = [
  { title: "Home", href: "/", type: "page" },
  { title: "Older Post", href: "/blog/older", type: "post", description: "An older one.", date: "Feb 1, 2025" },
  { title: "Newest Post", href: "/blog/newest", type: "post", description: "Fresh thoughts.", date: "Feb 8, 2026" },
];
const NOW_PLAYING = { isPlaying: true, title: "Test Song", artist: "Test Artist", songUrl: "https://last.fm/x" };

function fakeFetch({ fail = false } = {}) {
  return async (url) => {
    if (fail) throw new Error("offline");
    const body = url.endsWith("/api/search-index") ? POSTS : NOW_PLAYING;
    return { ok: true, status: 200, json: async () => body };
  };
}

async function start(overrides = {}) {
  const running = await startServer({
    host: "127.0.0.1",
    port: 0,
    hostKeyPath,
    hostKey: "",
    idleTimeoutMs: 0,
    keepaliveIntervalMs: 0,
    shutdownGraceMs: 500,
    fetch: fakeFetch(),
    ...overrides,
  });
  // Let the initial live-content fetch land.
  await new Promise((resolve) => setTimeout(resolve, 50));
  return running;
}

// proxyHeader: a PROXY protocol line sent before SSH, as a TCP proxy in front would.
function connect(port, { cols = 100, rows = 30, exec = null, proxyHeader = null } = {}) {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let output = "";
    let closed = false;
    const waiters = new Set();

    const check = () => {
      for (const waiter of [...waiters]) {
        if (waiter.done()) {
          waiters.delete(waiter);
          waiter.resolve();
        }
      }
    };

    client.on("error", reject);
    client.on("ready", () => {
      const onStream = (err, stream) => {
        if (err) return reject(err);
        stream.on("data", (data) => {
          output += data.toString("utf8");
          check();
        });
        stream.on("close", () => {
          closed = true;
          check();
          client.end();
        });

        resolve({
          stream,
          get output() {
            return output;
          },
          get text() {
            return stripAnsi(output);
          },
          get closed() {
            return closed;
          },
          // The frame currently on screen: everything after the last cursor-home.
          get screen() {
            return output.slice(output.lastIndexOf("\x1b[H") + 3).split("\r\n");
          },
          send(keys) {
            stream.write(keys);
          },
          waitFor(predicate, timeoutMs = 3000) {
            return new Promise((done, fail) => {
              const waiter = { done: predicate, resolve: done };
              const timer = setTimeout(() => {
                waiters.delete(waiter);
                fail(new Error(`timed out; last output:\n${stripAnsi(output).slice(-600)}`));
              }, timeoutMs);
              waiter.resolve = () => {
                clearTimeout(timer);
                done();
              };
              waiters.add(waiter);
              check();
            });
          },
          end() {
            client.end();
          },
        });
      };

      if (exec) client.exec(exec, onStream);
      else client.shell({ cols, rows, term: "xterm-256color" }, onStream);
    });

    let sock;
    if (proxyHeader !== null) {
      sock = net.connect(port, "127.0.0.1");
      sock.write(proxyHeader);
    }

    client.connect({
      host: "127.0.0.1",
      port,
      sock,
      username: "visitor",
      password: "x",
      hostVerifier: () => true,
      readyTimeout: 5000,
    });
  });
}

const screenText = (session) => session.screen.map(stripAnsi).join("\n");

test("visitor can browse every page and quit", async (t) => {
  const running = await start();
  t.after(() => running.close());
  const session = await connect(running.port);

  await session.waitFor(() => screenText(session).includes("Akhilesh Waghmare"));
  await session.waitFor(() => screenText(session).includes("Now playing: Test Song - Test Artist"));

  session.send("1");
  await session.waitFor(() => screenText(session).includes("gemini-design-plugin"));

  session.send("2");
  await session.waitFor(() => screenText(session).includes("Newest Post"));
  const writing = screenText(session);
  assert.ok(writing.indexOf("Newest Post") < writing.indexOf("Older Post"), "posts are newest first");
  assert.ok(!writing.includes("Home"), "pages are not listed as posts");

  session.send("3");
  await session.waitFor(() => screenText(session).includes("github.com/akhilesh-w"));
  assert.ok(session.output.includes("\x1b]8;;https://github.com/akhilesh-w\x1b\\"), "links are clickable");

  session.send("q");
  await session.waitFor(() => session.closed);
  assert.match(session.text, /bye/);
});

test("animation redraws in place without clearing the screen", async (t) => {
  const running = await start();
  t.after(() => running.close());
  const session = await connect(running.port);

  const nameRow = () => session.screen.findIndex((line) => stripAnsi(line).includes("Akhilesh Waghmare"));
  await session.waitFor(() => nameRow() !== -1);
  const rowWhileTyping = nameRow();

  await session.waitFor(() => screenText(session).includes("leave."), 10000);
  assert.equal(nameRow(), rowWhileTyping, "the block stays put while text types out");

  const clears = session.output.split("\x1b[2J").length - 1;
  assert.equal(clears, 1, "only the first frame clears the screen");

  // The theme background is re-applied after every color reset.
  for (const line of session.screen) {
    assert.ok(!/\x1b\[0m(?!\x1b\[48;2;|$)/.test(line), "background survives color resets");
  }
  session.end();
});

test("space skips the typing animation", async (t) => {
  const running = await start();
  t.after(() => running.close());
  const session = await connect(running.port);

  await session.waitFor(() => screenText(session).includes("Akhilesh Waghmare"));
  session.send(" ");
  await session.waitFor(() => screenText(session).includes("leave."), 1000);
  session.end();
});

test("narrow terminals never get lines wider than the screen", async (t) => {
  const running = await start();
  t.after(() => running.close());
  const session = await connect(running.port, { cols: 40, rows: 20 });

  for (const key of ["0", "1", "2", "3"]) {
    session.send(key);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  await session.waitFor(() => screenText(session).includes("Links"));

  for (const line of session.screen) {
    assert.ok(visibleLength(line) <= 40, `line too wide (${visibleLength(line)}): ${stripAnsi(line)}`);
  }
  session.end();
});

test("ctrl-d quits", async (t) => {
  const running = await start();
  t.after(() => running.close());
  const session = await connect(running.port);
  await session.waitFor(() => screenText(session).includes("Akhilesh"));
  session.send("\x04");
  await session.waitFor(() => session.closed);
});

test("writing page explains when the blog is unreachable", async (t) => {
  const running = await start({ fetch: fakeFetch({ fail: true }) });
  t.after(() => running.close());
  const session = await connect(running.port);

  session.send("2");
  await session.waitFor(() => screenText(session).includes("Couldn't reach the blog"));
  session.end();
});

test("exec requests get a hint instead of the UI", async (t) => {
  const running = await start();
  t.after(() => running.close());
  const session = await connect(running.port, { exec: "whoami" });
  await session.waitFor(() => session.closed);
  assert.match(session.text, /Interactive shell required/);
});

test("connections over the per-IP cap see a friendly refusal", async (t) => {
  const running = await start({ maxConnectionsPerIp: 1, hardMaxConnectionsPerIp: 3 });
  t.after(() => running.close());

  const first = await connect(running.port);
  await first.waitFor(() => screenText(first).includes("Akhilesh"));

  const second = await connect(running.port);
  await second.waitFor(() => second.closed);
  assert.match(second.text, /Too many connections from your address \(max 1\)/);
  first.end();
});

test("behind a PROXY protocol proxy, caps count the visitor's real address", async (t) => {
  const running = await start({ proxyProtocol: true, maxConnectionsPerIp: 1, hardMaxConnectionsPerIp: 3 });
  t.after(() => running.close());
  const header = (ip) => `PROXY TCP4 ${ip} 127.0.0.1 40000 22\r\n`;

  // Two visitors share the proxy's address but are counted separately.
  const alice = await connect(running.port, { proxyHeader: header("203.0.113.7") });
  const bob = await connect(running.port, { proxyHeader: header("198.51.100.4") });
  await alice.waitFor(() => screenText(alice).includes("Akhilesh"));
  await bob.waitFor(() => screenText(bob).includes("Akhilesh"));

  // A second connection from Alice's address is over her cap.
  const aliceAgain = await connect(running.port, { proxyHeader: header("203.0.113.7") });
  await aliceAgain.waitFor(() => aliceAgain.closed);
  assert.match(aliceAgain.text, /Too many connections from your address/);

  alice.end();
  bob.end();
});

test("with PROXY protocol on, connections without a valid header are dropped", async (t) => {
  const running = await start({ proxyProtocol: true });
  t.after(() => running.close());

  await assert.rejects(connect(running.port));
  await assert.rejects(connect(running.port, { proxyHeader: "PROXY TCP4 not-an-ip 127.0.0.1 1 22\r\n" }));
});
