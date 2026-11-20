const {
  test,
  expect,
  startPrisma,
  deterministicSettings,
  decodeHexRgb,
  readStateJson,
} = require('./helpers/prisma');

test.describe('F2: 60-FPS Screen Ambilight', () => {
  test('E2E-F2-T1-01: ambilight_status, state().ambilight & WS ambilight initial schema', async ({ prismaApp }) => {
    const st = await prismaApp.rpc('state');
    const ambi = await prismaApp.rpc('ambilight_status');

    for (const obj of [ambi, st.ambilight, st.settings.ambilight]) {
      expect(obj).toBeTruthy();
      expect(typeof obj.enabled).toBe('boolean');
      expect(['edge', 'full']).toContain(obj.mode);
      expect(Number.isInteger(obj.monitor)).toBe(true);
      expect(typeof obj.black_bars).toBe('boolean');
      expect(typeof obj.smoothing).toBe('number');
      expect(Number.isInteger(obj.fps)).toBe(true);
    }
    expect(typeof ambi.available).toBe('boolean');

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const frames = await ws.collectFrames(3);
    for (const f of frames) {
      expect(f.ambilight).toBeTruthy();
      expect(typeof f.ambilight).toBe('object');
    }
  });

  test('E2E-F2-T1-02: set_ambilight parameters & restart persistence', async () => {
    const app = await startPrisma();
    const home = app.prismaHome;
    try {
      const cfg = { enabled: true, monitor: 0, mode: 'full', black_bars: true, smoothing: 0.4, fps: 60 };
      await app.rpc('set_ambilight', cfg);

      const ambi = await app.rpc('ambilight_status');
      expect(ambi.enabled).toBe(true);
      expect(ambi.monitor).toBe(0);
      expect(ambi.mode).toBe('full');
      expect(ambi.black_bars).toBe(true);
      expect(ambi.smoothing).toBeCloseTo(0.4, 2);
      expect(ambi.fps).toBe(60);

      await new Promise((r) => setTimeout(r, 1000));
      await app.stop({ keepHome: true });

      const restarted = await startPrisma({ prismaHome: home });
      try {
        const st2 = await restarted.rpc('state');
        expect(st2.settings.ambilight.enabled).toBe(true);
        expect(st2.settings.ambilight.mode).toBe('full');
        expect(st2.settings.ambilight.black_bars).toBe(true);
        expect(st2.settings.ambilight.smoothing).toBeCloseTo(0.4, 2);
        expect(st2.settings.ambilight.fps).toBe(60);

        const disk = readStateJson(home);
        expect(disk.settings.ambilight.mode).toBe('full');
        expect(disk.settings.ambilight.enabled).toBe(true);
      } finally {
        await restarted.stop({ keepHome: false });
      }
    } catch (err) {
      await app.stop({ keepHome: false });
      throw err;
    }
  });

  test('E2E-F2-T1-03: UI ambilight-toggle bidirectional state sync', async ({ prismaApp, guardedPage }) => {
    await guardedPage.goto(prismaApp.url);

    // Locate ambilight-toggle across Studio / Settings / Devices
    let toggle = guardedPage.locator('[data-testid="ambilight-toggle"]');
    for (const nav of ['nav-studio', 'nav-settings', 'nav-devices']) {
      if (await toggle.isVisible().catch(() => false)) break;
      await guardedPage.locator(`[data-testid="${nav}"]`).click();
    }
    await expect(toggle).toBeVisible();

    await toggle.click();
    await expect
      .poll(async () => (await prismaApp.rpc('ambilight_status')).enabled, { timeout: 3000 })
      .toBe(true);

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const fOn = await ws.nextFrame((f) => f.ambilight && f.ambilight.enabled === true);
    expect(fOn.ambilight.enabled).toBe(true);

    await prismaApp.rpc('set_ambilight', { enabled: false });
    await guardedPage.reload();
    toggle = guardedPage.locator('[data-testid="ambilight-toggle"]');
    for (const nav of ['nav-studio', 'nav-settings', 'nav-devices']) {
      if (await toggle.isVisible().catch(() => false)) break;
      await guardedPage.locator(`[data-testid="${nav}"]`).click();
    }
    await expect(toggle).not.toBeChecked();
  });

  test('E2E-F2-T1-04: ambilight effect in catalog & active scene rendering', async ({ prismaApp }) => {
    const st = await prismaApp.rpc('state');
    expect(st.effects.map((e) => e.id)).toContain('ambilight');

    const saved = await prismaApp.rpc('save_scene', {
      id: 'ambi_test',
      name: 'Ambi Test',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        {
          id: 'l0',
          target: { type: 'all' },
          effect: 'ambilight',
          params: {},
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: true,
        },
      ],
    });
    expect(saved.layers[0].effect).toBe('ambilight');
    await prismaApp.rpc('set_scene', 'ambi_test');
    await prismaApp.rpc('set_ambilight', { enabled: true, mode: 'edge', fps: 60 });

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const frames = await ws.collectFrames(5);
    for (const f of frames) {
      expect(f.fps).toBeGreaterThan(0);
      for (const dev of st.devices) {
        expect(typeof f.devices[dev.key]).toBe('string');
        expect(f.devices[dev.key].length).toBe(dev.leds * 6);
      }
    }
  });

  test('E2E-F2-T1-05: Live edge <-> full & black_bars switching under active stream', async ({ prismaApp }) => {
    await prismaApp.rpc('save_scene', {
      id: 'ambi_live',
      name: 'Ambi Live',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        {
          id: 'l0',
          target: { type: 'all' },
          effect: 'ambilight',
          params: {},
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: true,
        },
      ],
    });
    await prismaApp.rpc('set_scene', 'ambi_live');
    await prismaApp.rpc('set_ambilight', { enabled: true, mode: 'edge', black_bars: false });

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const f1 = await ws.collectFrames(10);
    expect(f1.length).toBe(10);

    await prismaApp.rpc('set_ambilight', { mode: 'full', black_bars: true });
    const f2 = await ws.collectFrames(10);
    expect(ws.closed).toBe(false);
    expect(f2.length).toBe(10);

    const status = await prismaApp.rpc('ambilight_status');
    expect(status.mode).toBe('full');
    expect(status.black_bars).toBe(true);
  });

  test('E2E-F2-T1-06: Disabling Ambilight restores clean non-Ambilight rendering', async ({ prismaApp }) => {
    await prismaApp.rpc('set_settings', deterministicSettings());
    await prismaApp.rpc('set_device', 'demo:mouse', { enabled: true, brightness: 100 });
    await prismaApp.rpc('set_ambilight', { enabled: true });
    await new Promise((r) => setTimeout(r, 400));

    await prismaApp.rpc('set_ambilight', { enabled: false });
    await prismaApp.rpc('save_scene', {
      id: 'post_ambi_red',
      name: 'Post Ambi Red',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        {
          id: 'l0',
          target: { type: 'all' },
          effect: 'static',
          params: { color: '#ff0000', brightness: 100 },
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: true,
        },
      ],
    });
    await prismaApp.rpc('set_scene', 'post_ambi_red');

    const status = await prismaApp.rpc('ambilight_status');
    expect(status.enabled).toBe(false);

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const frame = await ws.nextFrame((f) => f.scene === 'post_ambi_red' && f.devices['demo:mouse'] === 'ff0000ff0000');
    expect(frame.devices['demo:mouse']).toBe('ff0000ff0000');
    expect(frame.fps).toBeGreaterThan(0);
  });

  test('E2E-F2-T2-01: Headless / capture-unavailable & paused graceful degradation', async ({
    prismaApp,
    guardedPage,
  }) => {
    await prismaApp.rpc('save_scene', {
      id: 'ambi_deg',
      name: 'Ambi Deg',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        {
          id: 'l0',
          target: { type: 'all' },
          effect: 'ambilight',
          params: {},
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: true,
        },
      ],
    });
    await prismaApp.rpc('set_scene', 'ambi_deg');
    await prismaApp.rpc('set_ambilight', { enabled: true, fps: 60 });

    const status = await prismaApp.rpc('ambilight_status');
    expect(typeof status.available).toBe('boolean');

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const frames = await ws.collectFrames(10);
    const st = await prismaApp.rpc('state');
    for (const f of frames) {
      expect(f.fps).toBeGreaterThan(0);
      for (const dev of st.devices) {
        expect(typeof f.devices[dev.key]).toBe('string');
        expect(f.devices[dev.key].length).toBe(dev.leds * 6);
      }
    }

    await prismaApp.rpc('set_ambilight', { enabled: false });
    await prismaApp.rpc('set_ambilight', { enabled: true });

    await guardedPage.goto(prismaApp.url);
    await expect(guardedPage.locator('[data-testid="nav-scenes"]')).toBeVisible();
  });

  test('E2E-F2-T2-02: Invalid monitor index (-1, 99)', async ({ prismaApp }) => {
    await prismaApp.rpc('set_ambilight', { enabled: true, monitor: 99 });
    await new Promise((r) => setTimeout(r, 300));
    const s1 = await prismaApp.rpc('ambilight_status');
    expect(typeof s1.available).toBe('boolean');

    await prismaApp.rpc('set_ambilight', { enabled: true, monitor: -1 });
    await new Promise((r) => setTimeout(r, 300));
    const s2 = await prismaApp.rpc('ambilight_status');
    expect(typeof s2.available).toBe('boolean');

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const f = await ws.nextFrame();
    expect(f.fps).toBeGreaterThan(0);
  });

  test('E2E-F2-T2-03: Extreme fps (0, -10, 999) & smoothing (-1.0, 2.0) clamping', async ({ prismaApp }) => {
    await prismaApp.rpc('set_ambilight', { enabled: true, fps: 0, smoothing: -1.0 });
    const s1 = await prismaApp.rpc('ambilight_status');
    expect(s1.fps).toBeGreaterThanOrEqual(1);
    expect(s1.smoothing).toBeGreaterThanOrEqual(0);
    expect(s1.smoothing).toBeLessThanOrEqual(1);

    await prismaApp.rpc('set_ambilight', { fps: 999, smoothing: 2.0 });
    const s2 = await prismaApp.rpc('ambilight_status');
    expect(s2.fps).toBeLessThanOrEqual(240);
    expect(s2.smoothing).toBeGreaterThanOrEqual(0);
    expect(s2.smoothing).toBeLessThanOrEqual(1);

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const f = await ws.nextFrame();
    expect(f.fps).toBeGreaterThan(0);
  });

  test('E2E-F2-T2-04: Invalid mode string in seeded state.json & set_ambilight', async () => {
    const app = await startPrisma({
      seedState: {
        settings: {
          ambilight: { enabled: true, monitor: 0, mode: 'invalid_mode_xyz', black_bars: false, smoothing: 0.3, fps: 60 },
        },
      },
    });
    try {
      const s1 = await app.rpc('ambilight_status');
      expect(['edge', 'full']).toContain(s1.mode);

      await app.rpc('set_ambilight', { mode: 'bogus' });
      const s2 = await app.rpc('ambilight_status');
      expect(['edge', 'full']).toContain(s2.mode);

      const ws = await app.connectWs();
      await ws.ready;
      const f = await ws.nextFrame();
      expect(f.fps).toBeGreaterThan(0);
    } finally {
      await app.stop();
    }
  });

  test('E2E-F2-T2-05: Rapid enable/disable toggle storm (UI + API)', async ({ prismaApp, guardedPage }) => {
    await guardedPage.goto(prismaApp.url);
    const toggle = guardedPage.locator('[data-testid="ambilight-toggle"]');
    for (const nav of ['nav-studio', 'nav-settings', 'nav-devices']) {
      if (await toggle.isVisible().catch(() => false)) break;
      await guardedPage.locator(`[data-testid="${nav}"]`).click();
    }
    await expect(toggle).toBeVisible();

    for (let i = 0; i < 6; i++) {
      await toggle.click();
    }
    for (let i = 0; i < 10; i++) {
      await prismaApp.rpc('set_ambilight', { enabled: i % 2 === 0 });
    }
    await new Promise((r) => setTimeout(r, 400));

    const status = await prismaApp.rpc('ambilight_status');
    expect(status.enabled).toBe(false);

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const f = await ws.nextFrame();
    expect(f.fps).toBeGreaterThan(0);
  });

  test('E2E-F2-T2-06: Ambilight composited via multiply blend with disabled demo:kb', async ({ prismaApp }) => {
    await prismaApp.rpc('set_settings', deterministicSettings());
    await prismaApp.rpc('set_device', 'demo:kb', { enabled: false });
    await prismaApp.rpc('save_scene', {
      id: 'ambi_mul_disabled',
      name: 'Ambi Mul Disabled',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        {
          id: 'l0',
          target: { type: 'all' },
          effect: 'static',
          params: { color: '#ff0000', brightness: 100 },
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: true,
        },
        {
          id: 'l1',
          target: { type: 'all' },
          effect: 'ambilight',
          params: {},
          span: 'zone',
          blend: 'multiply',
          opacity: 0.5,
          enabled: true,
        },
      ],
    });
    await prismaApp.rpc('set_scene', 'ambi_mul_disabled');
    await prismaApp.rpc('set_ambilight', { enabled: true });

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const frames = await ws.collectFrames(5);
    for (const f of frames) {
      expect(f.devices['demo:kb']).toBeNull();
      const mouseRgb = decodeHexRgb(f.devices['demo:mouse']);
      for (const [, g, b] of mouseRgb) {
        expect(g).toBe(0);
        expect(b).toBe(0);
      }
    }
  });
});
