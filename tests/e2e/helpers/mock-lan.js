const dgram = require('dgram');
const net = require('net');
const http = require('http');
const { performance } = require('perf_hooks');

function createMockWledServer() {
  const socket = dgram.createSocket('udp4');
  const packets = [];
  const waiters = [];
  const ledBuffer = new Map();

  const notifyWaiters = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      if (packets.length >= w.minCount) {
        clearTimeout(w.timer);
        waiters.splice(i, 1);
        w.resolve([...packets]);
      }
    }
  };

  socket.on('message', (msg) => {
    const ts = performance.now();
    const raw = Buffer.from(msg);
    let proto = null;
    let timeout = null;
    let startIdx = 0;
    const leds = [];
    let ddp = null;

    if (raw.length >= 10 && (raw[0] & 0xc0) === 0x40 && raw[2] === 0x01 && raw[3] === 0x01 && raw[0] !== 1 && raw[0] !== 2 && raw[0] !== 4) {
      // DDP 10-byte big-endian header
      const flags = raw[0];
      const push = (flags & 0x01) === 1;
      const seq = raw[1];
      const dataType = raw[2];
      const destId = raw[3];
      const offset = raw.readUInt32BE(4);
      const len = raw.readUInt16BE(8);
      ddp = { flags, push, seq, dataType, destId, offset, len };
      const payload = raw.subarray(10, 10 + len);
      startIdx = Math.floor(offset / 3);
      for (let i = 0; i + 2 < payload.length; i += 3) {
        const rgb = [payload[i], payload[i + 1], payload[i + 2]];
        leds.push(rgb);
        ledBuffer.set(startIdx + leds.length - 1, rgb);
      }
    } else if (raw.length >= 2) {
      proto = raw[0];
      timeout = raw[1];
      if (proto === 1) {
        // WARLS: [1, timeout, idx, r, g, b, ...]
        for (let i = 2; i + 3 < raw.length; i += 4) {
          const idx = raw[i];
          const rgb = [raw[i + 1], raw[i + 2], raw[i + 3]];
          leds.push(rgb);
          ledBuffer.set(idx, rgb);
        }
      } else if (proto === 2) {
        // DRGB: [2, timeout, r, g, b, ...]
        startIdx = 0;
        for (let i = 2; i + 2 < raw.length; i += 3) {
          const rgb = [raw[i], raw[i + 1], raw[i + 2]];
          leds.push(rgb);
          ledBuffer.set(leds.length - 1, rgb);
        }
      } else if (proto === 4 && raw.length >= 4) {
        // DNRGB: [4, timeout, start_hi, start_lo, r, g, b, ...]
        startIdx = raw.readUInt16BE(2);
        for (let i = 4; i + 2 < raw.length; i += 3) {
          const rgb = [raw[i], raw[i + 1], raw[i + 2]];
          leds.push(rgb);
          ledBuffer.set(startIdx + leds.length - 1, rgb);
        }
      }
    }

    packets.push({ ts, raw, proto, timeout, startIdx, leds, ddp });
    notifyWaiters();
  });

  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => {
      const { port } = socket.address();
      resolve({
        port,
        host: '127.0.0.1',
        packets,
        waitForPackets(minCount = 1, timeoutMs = 5000) {
          if (packets.length >= minCount) return Promise.resolve([...packets]);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const i = waiters.indexOf(entry);
              if (i !== -1) waiters.splice(i, 1);
              rej(new Error(`Mock WLED timed out waiting for ${minCount} packets (got ${packets.length})`));
            }, timeoutMs);
            const entry = { minCount, resolve: res, reject: rej, timer };
            waiters.push(entry);
          });
        },
        latestFrameLeds(totalLeds) {
          const out = [];
          for (let i = 0; i < totalLeds; i++) {
            out.push(ledBuffer.get(i) || [0, 0, 0]);
          }
          return out;
        },
        reset() {
          packets.length = 0;
          ledBuffer.clear();
        },
        close() {
          return new Promise((res) => {
            try {
              socket.close(() => res());
            } catch {
              res();
            }
          });
        },
      });
    });
  });
}

// pairing: true simulates the link-button flow (POST /api answers error 101 until pressLink()) and
// rejects unknown users with error 1, like a real bridge; the default stays permissive
function createMockHueBridge({ pairing = false } = {}) {
  const requests = [];
  const lightStates = new Map([['1', { on: false, xy: [0.3127, 0.329], bri: 254 }]]);
  const username = 'mockuser0123456789abcdef';
  let linkPressed = false;
  const lightList = pairing
    ? { '1': { name: 'Mock Hue Bulb', type: 'Extended color light' }, '2': { name: 'Mock Hue Strip', type: 'Color light' } }
    : { '1': { name: 'Mock Hue Bulb' } };
  const unauthorized = (url) => pairing && !url.startsWith(`/api/${username}/`);

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const ts = performance.now();
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        body = rawBody;
      }
      requests.push({ ts, method: req.method, url: req.url, headers: req.headers, body });

      res.setHeader('Content-Type', 'application/json');
      if (pairing && req.method === 'POST' && /^\/api\/?$/.test(req.url)) {
        res.end(JSON.stringify(linkPressed
          ? [{ success: { username } }]
          : [{ error: { type: 101, address: '', description: 'link button not pressed' } }]));
        return;
      }
      if (/^\/api\/[^/]+\/lights/.test(req.url) && unauthorized(req.url)) {
        res.end(JSON.stringify([{ error: { type: 1, address: '/lights', description: 'unauthorized user' } }]));
        return;
      }
      if (req.method === 'GET' && /^\/api\/[^/]+\/lights\/?$/.test(req.url)) {
        const out = {};
        for (const [id, l] of Object.entries(lightList)) out[id] = { ...l, state: lightStates.get(id) || { on: false } };
        res.end(JSON.stringify(out));
        return;
      }
      if (req.method === 'GET' && /^\/clip\/v2\/resource\/light/.test(req.url)) {
        res.end(JSON.stringify({ data: [{ id: 'mock-hue-uuid-1', metadata: { name: 'Mock Hue Light' }, on: { on: true } }] }));
        return;
      }
      if (req.method === 'PUT' && /^\/api\/[^/]+\/lights\/([^/]+)\/state/.test(req.url)) {
        const m = req.url.match(/^\/api\/[^/]+\/lights\/([^/]+)\/state/);
        const id = m[1];
        if (body && typeof body === 'object') {
          lightStates.set(id, { ...(lightStates.get(id) || {}), ...body });
        }
        res.end(JSON.stringify([{ success: { [`/lights/${id}/state`]: body } }]));
        return;
      }
      if (req.method === 'PUT' && /^\/clip\/v2\/resource\/light\/([^/]+)/.test(req.url)) {
        res.end(JSON.stringify({ data: [{ rtype: 'light', rid: 'mock-hue-uuid-1' }], errors: [] }));
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        host: '127.0.0.1',
        requests,
        lightStates,
        username,
        pressLink() {
          linkPressed = true;
        },
        putRequests() {
          return requests.filter((r) => r.method === 'PUT');
        },
        measureHz(windowMs = 1000) {
          const puts = requests.filter((r) => r.method === 'PUT');
          if (puts.length < 2) return puts.length / (windowMs / 1000);
          const span = (puts[puts.length - 1].ts - puts[0].ts) / 1000;
          return span > 0 ? (puts.length - 1) / span : puts.length;
        },
        reset() {
          requests.length = 0;
        },
        close() {
          return new Promise((res) => server.close(() => res()));
        },
      });
    });
  });
}

function createMockYeelightServer() {
  const commands = [];
  const sockets = new Set();

  const server = net.createServer((sock) => {
    sockets.add(sock);
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\r\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          commands.push({ ts: performance.now(), ...msg });
          sock.write(`${JSON.stringify({ id: msg.id ?? 1, result: ['ok'] })}\r\n`);
        } catch {
          // ignore malformed line
        }
      }
    });
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => sockets.delete(sock));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        host: '127.0.0.1',
        commands,
        reset() {
          commands.length = 0;
        },
        close() {
          for (const s of sockets) {
            try {
              s.destroy();
            } catch {
              // ignore
            }
          }
          return new Promise((res) => server.close(() => res()));
        },
      });
    });
  });
}

function createMockGoveeServer() {
  const socket = dgram.createSocket('udp4');
  const messages = [];

  socket.on('message', (buf) => {
    const ts = performance.now();
    const raw = buf.toString('utf8');
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    const msg = parsed && parsed.msg ? parsed.msg : parsed || {};
    messages.push({
      ts,
      cmd: msg.cmd || null,
      data: msg.data || null,
      raw,
      parsed,
    });
  });

  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => {
      const { port } = socket.address();
      resolve({
        port,
        host: '127.0.0.1',
        messages,
        measureHz(windowMs = 1000) {
          if (messages.length < 2) return messages.length / (windowMs / 1000);
          const span = (messages[messages.length - 1].ts - messages[0].ts) / 1000;
          return span > 0 ? (messages.length - 1) / span : messages.length;
        },
        reset() {
          messages.length = 0;
        },
        close() {
          return new Promise((res) => {
            try {
              socket.close(() => res());
            } catch {
              res();
            }
          });
        },
      });
    });
  });
}

module.exports = {
  createMockWledServer,
  createMockHueBridge,
  createMockYeelightServer,
  createMockGoveeServer,
};
