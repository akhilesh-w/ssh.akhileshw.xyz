// PROXY protocol v1 (https://www.haproxy.org/download/2.9/doc/proxy-protocol.txt).
// A TCP proxy in front of the server (Fly.io's proxy_proto handler, HAProxy, ...)
// sends one text line before the SSH traffic, carrying the visitor's real address:
//   PROXY TCP4 203.0.113.7 10.0.0.1 51234 22\r\n
// Without it every visitor appears to come from the proxy, and the per-IP caps
// would count them all as one address.

const net = require("node:net");

// The spec caps a v1 header at 107 bytes, CRLF included.
const MAX_HEADER_BYTES = 107;
const HEADER_TIMEOUT_MS = 5000;

// Returns { ip } for a valid header line (without CRLF), or null.
// "PROXY UNKNOWN" is valid and means the proxy could not tell; ip is then null.
function parseProxyHeader(line) {
  const parts = line.split(" ");
  if (parts[0] !== "PROXY") return null;
  if (parts[1] === "UNKNOWN") return { ip: null };

  const family = { TCP4: 4, TCP6: 6 }[parts[1]];
  if (!family || parts.length !== 6) return null;
  const [, , source, destination, sourcePort, destinationPort] = parts;
  if (net.isIP(source) !== family || net.isIP(destination) !== family) return null;
  if (!isPort(sourcePort) || !isPort(destinationPort)) return null;
  return { ip: source };
}

function isPort(value) {
  if (!/^\d{1,5}$/.test(value)) return false;
  const port = Number(value);
  return port >= 0 && port <= 65535;
}

// Reads the header off a fresh socket, then calls done(err, ip). On success the
// socket is paused and any bytes after the header are pushed back, so the SSH
// server sees an untouched stream once it resumes the socket.
function readProxyHeader(socket, done, timeoutMs = HEADER_TIMEOUT_MS) {
  let buffered = Buffer.alloc(0);
  let finished = false;

  const finish = (err, ip) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    socket.off("data", onData);
    socket.off("close", onClose);
    done(err, ip);
  };

  const onData = (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    const end = buffered.indexOf("\r\n");
    if (end === -1) {
      if (buffered.length >= MAX_HEADER_BYTES) finish(new Error("PROXY header too long"));
      return;
    }

    socket.pause();
    const header = end + 2 <= MAX_HEADER_BYTES ? parseProxyHeader(buffered.subarray(0, end).toString("latin1")) : null;
    if (!header) {
      finish(new Error("invalid PROXY header"));
      return;
    }
    const rest = buffered.subarray(end + 2);
    if (rest.length) socket.unshift(rest);
    finish(null, header.ip);
  };

  const onClose = () => {
    const err = new Error("closed before the PROXY header");
    // A connection that closes without sending anything is a port check (such as
    // Fly's health check), not a broken proxy: callers need not log it.
    err.empty = buffered.length === 0;
    finish(err);
  };
  const timer = setTimeout(() => finish(new Error("no PROXY header in time")), timeoutMs);

  socket.on("data", onData);
  socket.on("close", onClose);
}

module.exports = { parseProxyHeader, readProxyHeader };
