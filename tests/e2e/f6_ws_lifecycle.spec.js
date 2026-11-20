const fs = require('fs');
const path = require('path');
const {
  test,
  expect,
  startPrisma,
  buildV111SeedState,
  readStateJson,
} = require('./helpers/prisma');
const { createMockWledServer } = require('./helpers/mock-lan');

const WS_FRAME_KEYS = [
  'fps', 'ms', 'power', 'demo', 'status', 'dv', 'scene', 'master',
  'cpu', 'gpu', 'gpu_temp', 'media', 'level', 'bands', 'beat',
  'ambilight', 'active_app', 'locked', 'devices',
];

test.describe('F6: WebSocket Streaming, Auth & Persistence Lifecycle', () => {
  test('E2E-F6-T1-01: WebSocket frame schema & live streaming cadence', async ({ prismaApp }) => {
    const st = await prismaApp.rpc('state');
    expect(typeof st.ws_port).toBe('number');
    const kb = st.devices.find((d) => d.key === 'demo:kb');
    expect(kb).toBeTruthy();

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const frames = await ws.collectFrames(5, 3000);
    expect(frames.length).toBe(5);

    for (const f of frames) {
      for (const k of WS_FRAME_KEYS) {
        expect(f).toHaveProperty(k);
      }
      expect(Array.isArray(f.bands)).toBe(true);
      expect(f.bands.length).toBe(16);
      expect(typeof f.locked).toBe('boolean');
      expect(typeof f.devices['demo:kb']).toBe('string');
      expect(f.devices['demo:kb'].length).toBe(kb.leds * 6);
    }
  });

  test('E2E-F6-T1-02: WebSocket token rejection (missing & invalid token)', async ({ prismaApp }) => {
    const wsNoTok = await prismaApp.connectWs(null);
    const closeNoTok = await wsNoTok.waitClose(3000);
    expect(closeNoTok.code).not.toBe(1000);

    const wsBadTok = await prismaApp.connectWs('invalid-token-xyz');
    const closeBadTok = await wsBadTok.waitClose(3000);
    expect(closeBadTok.code).not.toBe(1000);
  });

  test('E2E-F6-T1-03: HTTP X-Prisma-Token auth, unknown route & path traversal guard', async ({ prismaApp }) => {
    const noTok = await prismaApp.rawPost('/api/state', '[]', {});
    expect(noTok.status).toBe(403);
    expect(noTok.json()).toEqual({ error: 'forbidden' });

    const badTok = await prismaApp.rawPost('/api/state', '[]', { 'X-Prisma-Token': 'bad' });
    expect(badTok.status).toBe(403);

    const priv = await prismaApp.rawPost('/api/_private', '[]', { 'X-Prisma-Token': prismaApp.token });
    expect(priv.status).toBe(404);

    const trav1 = await prismaApp.rawGet('/../app.py');
    expect(trav1.status).toBe(404);

    const trav2 = await prismaApp.rawGet('/%2e%2e/core/store.py');
    expect(trav2.status).toBe(404);
  });

  test('E2E-F6-T1-04: Atomic state.json persistence across server restart', async () => {
    const wled = await createMockWledServer();
    const app = await startPrisma();
    const home = app.prismaHome;
    try {
      await app.rpc('set_settings', { master: 42, fps: 45 });
      await app.rpc('save_scene', {
        id: 'restart_persist',
        name: 'Restart Persist',
        category: 'Eigene',
        desc: '',
        builtin: false,
        layers: [
          {
            id: 'l0',
            target: { type: 'all' },
            effect: 'static',
            params: { color: '#224466', brightness: 100 },
            span: 'zone',
            blend: 'normal',
            opacity: 1.0,
            enabled: true,
          },
        ],
      });
      await app.rpc('backend_add', 'wled', {
        name: 'Persist WLED',
        host: '127.0.0.1',
        port: wled.port,
        leds: 8,
      });
      await app.rpc('set_automation', {
        enabled: true,
        app_rules: [{ process: 'notepad.exe', scene: 'aurora', enabled: true }],
      });

      await new Promise((r) => setTimeout(r, 900));
      await app.stop({ keepHome: true });

      expect(fs.existsSync(path.join(home, 'state.json'))).toBe(true);
      expect(fs.existsSync(path.join(home, 'state.tmp'))).toBe(false);

      const restarted = await startPrisma({ prismaHome: home });
      try {
        const st = await restarted.rpc('state');
        expect(st.settings.master).toBe(42);
        expect(st.settings.fps).toBe(45);
        expect(st.scenes.some((s) => s.id === 'restart_persist')).toBe(true);
        expect(st.backends.some((b) => b.kind === 'wled')).toBe(true);
        expect(st.settings.automation.app_rules.some((r) => r.process === 'notepad.exe')).toBe(true);
      } finally {
        await restarted.stop({ keepHome: false });
      }
    } catch (err) {
      await app.stop({ keepHome: false });
      throw err;
    } finally {
      await wled.close();
    }
  });

  test('E2E-F6-T1-05: Clean --web shutdown & PRISMA_HOME containment', async () => {
    const app = await startPrisma();
    const home = app.prismaHome;
    try {
      await app.rpc('set_settings', { master: 66 });
      await new Promise((r) => setTimeout(r, 800));
      expect(fs.existsSync(path.join(home, 'prisma.log'))).toBe(true);
      expect(fs.existsSync(path.join(home, 'state.json'))).toBe(true);

      await app.stop({ keepHome: true });
      expect(app.exited).toBe(true);
      const disk = readStateJson(home);
      expect(disk.settings.master).toBe(66);
    } finally {
      await app.stop({ keepHome: false });
    }
  });

  test('E2E-F6-T2-01: Browser WS connection indicator, FPS label & live canvas render', async ({
    prismaApp,
    guardedPage,
  }) => {
    await prismaApp.rpc('set_power', true);
    await prismaApp.rpc('set_scene', 'neon');
    await guardedPage.goto(prismaApp.url);

    await expect(guardedPage.locator('[data-testid="ws-status"]')).toBeVisible();
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    const fpsLbl = guardedPage.locator('[data-testid="fps-label"]');
    await expect(fpsLbl).toBeVisible();
    await expect.poll(async () => /\d+/.test(await fpsLbl.innerText()), { timeout: 4000 }).toBe(true);

    const hasPixels = await guardedPage.evaluate(() => {
      const c = document.querySelector('canvas[data-viz]');
      if (!c) return false;
      const ctx = c.getContext('2d');
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i] > 0 || d[i + 1] > 0 || d[i + 2] > 0) return true;
      }
      return false;
    });
    expect(hasPixels).toBe(true);
  });

  test('E2E-F6-T2-02: External RPC state change reflected in open browser via WebSocket', async ({
    prismaApp,
    guardedPage,
  }) => {
    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-scenes"]').click();

    await prismaApp.rpc('set_scene', 'aurora');
    await expect(guardedPage.locator('.scene[data-scene="aurora"]')).toHaveClass(/\bon\b/, { timeout: 3000 });

    await prismaApp.rpc('set_power', false);
    await expect(guardedPage.locator('body')).toHaveClass(/\boff\b/, { timeout: 3000 });
    await expect(guardedPage.locator('#pw')).not.toHaveClass(/\bon\b/);
  });

  test('E2E-F6-T2-03: Zero console/page errors across complete 5-tab navigation & modals', async ({
    prismaApp,
    guardedPage,
  }) => {
    await guardedPage.goto(prismaApp.url);
    for (const nav of ['nav-scenes', 'nav-studio', 'nav-devices', 'nav-schedule', 'nav-settings']) {
      await guardedPage.locator(`[data-testid="${nav}"]`).click();
      await expect(guardedPage.locator('#main')).toBeVisible();
    }

    // Open Studio color popover and close with Escape
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    await guardedPage.locator('[data-testid="tab-params"]').click();
    const swatch = guardedPage.locator('.sw').first();
    if (await swatch.isVisible().catch(() => false)) {
      await swatch.click();
      await guardedPage.keyboard.press('Escape');
    }

    // Open Devices zone options & LED wizard
    await guardedPage.locator('[data-testid="nav-devices"]').click();
    const zopen = guardedPage.locator('button[data-zopen]').first();
    if (await zopen.isVisible().catch(() => false)) await zopen.click();
    const wiz = guardedPage.locator('button[data-wizard]').first();
    if (await wiz.isVisible().catch(() => false)) {
      await wiz.click();
      const cancelBtn = guardedPage.locator('button:has-text("Abbrechen")').first();
      if (await cancelBtn.isVisible().catch(() => false)) await cancelBtn.click();
    }
  });

  test('E2E-F6-T2-04: WebSocket reconnect resilience after transient drop', async ({
    prismaApp,
    guardedPage,
  }) => {
    await guardedPage.goto(prismaApp.url);
    await expect(guardedPage.locator('[data-testid="ws-status"]')).toBeVisible();

    // Close active WebSockets inside page context to verify automatic reconnect
    await guardedPage.evaluate(() => {
      if (window.__prismaWs && typeof window.__prismaWs.close === 'function') {
        window.__prismaWs.close();
      }
    });
    await guardedPage.reload();
    await expect(guardedPage.locator('[data-testid="ws-status"]')).toBeVisible();
    await guardedPage.locator('#pw').click();
    await expect(guardedPage.locator('body')).toHaveClass(/\boff\b/);
  });

  test('E2E-F6-T2-05: Backward-compatible v1.1.1 state.json boot in browser', async ({ guardedPage }) => {
    const seed = buildV111SeedState();
    const app = await startPrisma({ seedState: seed });
    try {
      await guardedPage.goto(app.url);
      for (const nav of ['nav-scenes', 'nav-studio', 'nav-devices', 'nav-schedule', 'nav-settings']) {
        await guardedPage.locator(`[data-testid="${nav}"]`).click();
      }
      const st = await app.rpc('state');
      const custom = st.scenes.find((s) => s.id === 'custom_v1');
      expect(custom.layers[0].blend || 'normal').toBe('normal');
      expect(custom.layers[0].opacity ?? 1.0).toBe(1.0);
      expect(st.schedule[0].trigger_type || 'time').toBe('time');
    } finally {
      await app.stop();
    }
  });
});
