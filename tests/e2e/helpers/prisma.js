const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const { test: base, expect } = require('@playwright/test');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SYS_PYTHON_314 = 'C:\\Users\\pho\\AppData\\Local\\Python\\pythoncore-3.14-64\\python.exe';

function createTempHome(seedState = null) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'prisma-e2e-'));
  if (seedState !== null && seedState !== undefined) {
    const raw = typeof seedState === 'string' ? seedState : JSON.stringify(seedState, null, 2);
    fs.writeFileSync(path.join(home, 'state.json'), raw, 'utf8');
  }
  return home;
}

let cachedPython = null;

function resolvePython() {
  if (process.env.PRISMA_PYTHON && process.env.PRISMA_PYTHON.trim()) {
    return process.env.PRISMA_PYTHON.trim();
  }
  if (cachedPython) {
    return cachedPython;
  }
  const venvPy = path.join(REPO_ROOT, '.venv', 'Scripts', 'python.exe');
  if (fs.existsSync(venvPy)) {
    const sitePackages = path.join(REPO_ROOT, '.venv', 'Lib', 'site-packages');
    if (fs.existsSync(path.join(sitePackages, 'numpy')) && fs.existsSync(path.join(sitePackages, 'psutil'))) {
      cachedPython = venvPy;
      return cachedPython;
    }
    try {
      execFileSync(venvPy, ['-c', 'import numpy, psutil'], { stdio: 'ignore', timeout: 20000 });
      cachedPython = venvPy;
      return cachedPython;
    } catch (err) {
      // Only fall back when the venv actually fails import (non-zero exit), not on a slow CPU timeout
      if (!(err && typeof err.status === 'number' && err.status !== 0)) {
        cachedPython = venvPy;
        return cachedPython;
      }
    }
  }
  if (fs.existsSync(SYS_PYTHON_314)) {
    cachedPython = SYS_PYTHON_314;
    return cachedPython;
  }
  cachedPython = 'python';
  return cachedPython;
}

function httpRequest(baseUrl, method, reqPath, body = null, headers = {}, connectionClose = true) {
  return new Promise((resolve, reject) => {
    const u = new URL(baseUrl);
    const hdrs = { ...headers };
    let payload = null;
    if (body !== null && body !== undefined) {
      payload = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
      if (!Object.keys(hdrs).some((k) => k.toLowerCase() === 'content-length')) {
        hdrs['Content-Length'] = String(payload.length);
      }
    }
    if (connectionClose) {
      hdrs['Connection'] = 'close';
    }
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: reqPath,
        method,
        headers: hdrs,
        agent: connectionClose ? false : undefined,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json() {
              return JSON.parse(text);
            },
          });
        });
      }
    );
    req.on('error', reject);
    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

async function startPrisma({ prismaHome = null, seedState = null, timeoutMs = 15000, extraEnv = {} } = {}) {
  const home = prismaHome || createTempHome(seedState);
  if (prismaHome && seedState !== null && seedState !== undefined) {
    const raw = typeof seedState === 'string' ? seedState : JSON.stringify(seedState, null, 2);
    fs.writeFileSync(path.join(home, 'state.json'), raw, 'utf8');
  }

  const py = resolvePython();
  const proc = spawn(py, ['-u', 'app.py', '--web', '--port=0'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PRISMA_HOME: home,
      PYTHONUTF8: '1',
      PYTHONUNBUFFERED: '1',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let exited = false;
  let exitInfo = null;
  let stopping = false;
  let readyDone = false;
  const openSockets = new Set();

  proc.on('exit', (code, signal) => {
    exited = true;
    exitInfo = { code, signal };
    if (readyDone && !stopping) {
      console.error(`[prisma-e2e] Prisma exited unexpectedly after startup (code=${code}, signal=${signal}, home=${home}).\nSTDERR:\n${stderr}`);
    }
  });

  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Prisma failed to start within ${timeoutMs}ms.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
    }, timeoutMs);

    const onStdout = (chunk) => {
      stdout += chunk.toString('utf8');
      const m = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)\/\?token=([^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve({ port: Number(m[1]), token: m[2], url: m[0] });
      }
    };

    proc.stdout.on('data', onStdout);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Prisma exited prematurely (${code}, ${signal}).\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
    });
  }).catch(async (err) => {
    stopping = true;
    if (!exited && proc.pid) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      if (process.platform === 'win32') {
        try {
          execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
        } catch {
          // ignore
        }
      }
    }
    throw err;
  });
  readyDone = true;

  const baseUrl = `http://127.0.0.1:${ready.port}`;

  async function rpc(method, ...args) {
    const res = await fetch(`${baseUrl}/api/${method}`, {
      method: 'POST',
      headers: {
        'X-Prisma-Token': ready.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
    });
    const text = await res.text();
    if (res.status !== 200) {
      throw new Error(`RPC ${method} failed with HTTP ${res.status}: ${text}`);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      throw new Error(`RPC ${method} returned invalid JSON: ${text}`);
    }
    if (!data || data.ok !== true) {
      throw new Error(`RPC ${method} returned ok=false: ${text}`);
    }
    return data.result;
  }

  async function rawPost(reqPath, body = '[]', headers = {}, { connectionClose = true } = {}) {
    return httpRequest(baseUrl, 'POST', reqPath, body, headers, connectionClose);
  }

  async function rawGet(reqPath, headers = {}) {
    return httpRequest(baseUrl, 'GET', reqPath, null, headers, true);
  }

  async function getWsPort() {
    const st = await rpc('state');
    return st.ws_port;
  }

  async function connectWs(customToken = ready.token) {
    const wsPort = await getWsPort();
    if (!wsPort || typeof wsPort !== 'number') {
      throw new Error(`ws_port missing or invalid in state(): ${JSON.stringify(wsPort)}`);
    }
    const wsUrl =
      customToken === null || customToken === undefined
        ? `ws://127.0.0.1:${wsPort}/`
        : `ws://127.0.0.1:${wsPort}/?token=${encodeURIComponent(customToken)}`;

    const ws = new WebSocket(wsUrl);
    openSockets.add(ws);

    const queue = [];
    const waiters = [];
    let closed = false;
    let closeEvent = null;
    let openError = null;
    const closeWaiters = [];

    const flushWaiters = () => {
      while (waiters.length > 0 && queue.length > 0) {
        const w = waiters[0];
        const idx = queue.findIndex((f) => !w.predicate || w.predicate(f));
        if (idx === -1) break;
        const [frame] = queue.splice(idx, 1);
        waiters.shift();
        clearTimeout(w.timer);
        w.resolve(frame);
      }
    };

    ws.addEventListener('message', (ev) => {
      try {
        const parsed = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
        queue.push(parsed);
        flushWaiters();
      } catch (err) {
        // Ignore unparseable messages or keep raw if needed
      }
    });

    const openPromise = new Promise((resolve, reject) => {
      ws.addEventListener('open', () => resolve(true), { once: true });
      ws.addEventListener('error', (ev) => {
        openError = ev;
        reject(new Error(`WebSocket connection error on ${wsUrl}`));
      }, { once: true });
      ws.addEventListener('close', (ev) => {
        closed = true;
        closeEvent = { code: ev.code, reason: ev.reason, wasClean: ev.wasClean };
        openSockets.delete(ws);
        while (waiters.length) {
          const w = waiters.shift();
          clearTimeout(w.timer);
          w.reject(new Error(`WebSocket closed (code=${ev.code}) before frame arrived`));
        }
        while (closeWaiters.length) {
          const cw = closeWaiters.shift();
          clearTimeout(cw.timer);
          cw.resolve(closeEvent);
        }
        reject(new Error(`WebSocket closed before open (code=${ev.code})`));
      }, { once: true });
    });

    // Attach catch so unhandled rejection doesn't crash Node if caller only calls waitClose()
    openPromise.catch(() => {});

    async function nextFrame(predicate = null, frameTimeoutMs = 5000) {
      if (queue.length > 0) {
        const idx = queue.findIndex((f) => !predicate || predicate(f));
        if (idx !== -1) {
          return queue.splice(idx, 1)[0];
        }
      }
      if (closed) {
        throw new Error(`WebSocket already closed (code=${closeEvent && closeEvent.code})`);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const i = waiters.indexOf(entry);
          if (i !== -1) waiters.splice(i, 1);
          reject(new Error(`Timed out after ${frameTimeoutMs}ms waiting for WS frame`));
        }, frameTimeoutMs);
        const entry = { predicate, resolve, reject, timer };
        waiters.push(entry);
      });
    }

    async function collectFrames(count, frameTimeoutMs = 5000) {
      const frames = [];
      const deadline = Date.now() + frameTimeoutMs;
      while (frames.length < count) {
        const rem = Math.max(100, deadline - Date.now());
        frames.push(await nextFrame(null, rem));
      }
      return frames;
    }

    async function waitClose(closeTimeoutMs = 3000) {
      if (closed) return closeEvent;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const i = closeWaiters.indexOf(entry);
          if (i !== -1) closeWaiters.splice(i, 1);
          reject(new Error(`WebSocket did not close within ${closeTimeoutMs}ms`));
        }, closeTimeoutMs);
        const entry = { resolve, reject, timer };
        closeWaiters.push(entry);
      });
    }

    function close() {
      openSockets.delete(ws);
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {
        // ignore
      }
    }

    return {
      ws,
      ready: openPromise,
      get closed() {
        return closed;
      },
      get closeEvent() {
        return closeEvent;
      },
      get openError() {
        return openError;
      },
      nextFrame,
      collectFrames,
      waitClose,
      close,
    };
  }

  async function stop({ keepHome = false } = {}) {
    stopping = true;
    for (const ws of [...openSockets]) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    openSockets.clear();

    if (!exited && proc.pid) {
      const exitPromise = new Promise((resolve) => {
        if (exited) return resolve();
        proc.once('exit', () => resolve());
      });
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      await Promise.race([
        exitPromise,
        new Promise((r) => setTimeout(r, 2000)),
      ]);
      if (!exited && process.platform === 'win32') {
        try {
          execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
        } catch {
          // ignore
        }
        await Promise.race([
          exitPromise,
          new Promise((r) => setTimeout(r, 1500)),
        ]);
      }
    }

    if (!keepHome) {
      try {
        fs.rmSync(home, { recursive: true, force: true });
      } catch {
        // ignore transient file lock on Windows
      }
    }
    return exitInfo;
  }

  return {
    url: ready.url,
    baseUrl,
    port: ready.port,
    token: ready.token,
    prismaHome: home,
    pid: proc.pid,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    get exited() {
      return exited;
    },
    rpc,
    rawPost,
    rawGet,
    getWsPort,
    connectWs,
    stop,
  };
}

function attachErrorGuard(page) {
  const consoleErrors = [];
  const pageErrors = [];
  const serverErrors = [];
  let optedOut = false;

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.stack ? err.stack : String(err));
  });
  page.on('response', (res) => {
    if (res.status() >= 500) {
      serverErrors.push(`${res.status()} ${res.url()}`);
    }
  });

  return {
    consoleErrors,
    pageErrors,
    serverErrors,
    optOut() {
      optedOut = true;
    },
    getErrors() {
      return {
        consoleErrors: [...consoleErrors],
        pageErrors: [...pageErrors],
        serverErrors: [...serverErrors],
      };
    },
    assertNoErrors() {
      if (optedOut) return;
      const problems = [];
      if (consoleErrors.length) problems.push(`console.error (${consoleErrors.length}): ${consoleErrors.join(' | ')}`);
      if (pageErrors.length) problems.push(`pageerror (${pageErrors.length}): ${pageErrors.join(' | ')}`);
      if (serverErrors.length) problems.push(`HTTP>=500 (${serverErrors.length}): ${serverErrors.join(' | ')}`);
      if (problems.length) {
        throw new Error(`Browser health guard failed:\n${problems.join('\n')}`);
      }
    },
  };
}

function decodeHexRgb(hex) {
  if (typeof hex !== 'string' || hex.length % 6 !== 0) {
    throw new Error(`Invalid hex RGB string (len=${hex && hex.length}): ${hex}`);
  }
  const out = [];
  for (let i = 0; i < hex.length; i += 6) {
    out.push([
      parseInt(hex.slice(i, i + 2), 16),
      parseInt(hex.slice(i + 2, i + 4), 16),
      parseInt(hex.slice(i + 4, i + 6), 16),
    ]);
  }
  return out;
}

function deterministicSettings(overrides = {}) {
  return {
    power: true,
    master: 100,
    gamma: 1.0,
    saturation: 100,
    wb_r: 100,
    wb_g: 100,
    wb_b: 100,
    smoothing: 0,
    transition_ms: 0,
    ...overrides,
  };
}

function buildV111SeedState(overrides = {}) {
  return {
    settings: {
      power: true,
      master: 100,
      fps: 30,
      smoothing: 0.4,
      auto_update: true,
      transition_ms: 400,
      gamma: 1.0,
      saturation: 100,
      wb_r: 100,
      wb_g: 100,
      wb_b: 100,
      active_scene: 'custom_v1',
      openrgb_host: '127.0.0.1',
      openrgb_port: 6742,
      openrgb_path: '',
      openrgb_autostart: false,
      openrgb_admin: false,
      tray: true,
      start_minimized: false,
      audio_gain: 100,
      ...(overrides.settings || {}),
    },
    devices: {
      'demo:mb': {
        enabled: true,
        brightness: 85,
        control: 'prisma',
        alias: 'Mein Board',
        zones: {
          '0': {
            layout: 'fans',
            fans: 3,
            reverse: false,
            offset: 0,
            enabled: true,
          },
        },
      },
      ...(overrides.devices || {}),
    },
    scenes: overrides.scenes || [
      {
        id: 'custom_v1',
        name: 'Old Custom',
        category: 'Eigene',
        desc: 'v1',
        builtin: false,
        layers: [
          {
            id: 'l1',
            target: { type: 'all' },
            effect: 'static',
            params: { color: '#112233', brightness: 100 },
            span: 'zone',
            enabled: true,
          },
          {
            id: 'l2',
            target: { type: 'devtype', dtype: 'dram' },
            effect: 'static',
            params: { color: '#445566', brightness: 100 },
            span: 'zone',
            enabled: true,
          },
        ],
      },
    ],
    favorites: overrides.favorites || ['neon', 'custom_v1'],
    schedule: overrides.schedule || [
      {
        enabled: true,
        time: '22:00',
        days: [0, 1, 2, 3, 4],
        action: 'scene',
        scene: 'night',
        value: 100,
      },
    ],
  };
}

function readStateJson(prismaHome) {
  const p = path.join(prismaHome, 'state.json');
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

async function waitForWsFrame(ws, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rem = Math.max(100, deadline - Date.now());
    const frame = await ws.nextFrame(predicate, rem);
    if (!predicate || predicate(frame)) return frame;
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for matching WS frame`);
}

const test = base.extend({
  prismaSeed: [null, { option: true }],
  prismaApp: async ({ prismaSeed }, use) => {
    const app = await startPrisma({ seedState: prismaSeed });
    try {
      await use(app);
    } finally {
      await app.stop();
    }
  },
  guardedPage: async ({ page }, use) => {
    const guard = attachErrorGuard(page);
    page.errorGuard = guard;
    try {
      await use(page);
    } finally {
      guard.assertNoErrors();
    }
  },
});

module.exports = {
  test,
  expect,
  REPO_ROOT,
  createTempHome,
  resolvePython,
  startPrisma,
  attachErrorGuard,
  decodeHexRgb,
  deterministicSettings,
  buildV111SeedState,
  readStateJson,
  waitForWsFrame,
};
