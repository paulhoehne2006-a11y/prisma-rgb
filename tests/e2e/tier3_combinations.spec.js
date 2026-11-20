const path = require('path');
const {
  test,
  expect,
  startPrisma,
  decodeHexRgb,
  deterministicSettings,
  buildV111SeedState,
} = require('./helpers/prisma');
const {
  createMockWledServer,
  createMockHueBridge,
  createMockYeelightServer,
  createMockGoveeServer,
} = require('./helpers/mock-lan');

function expectRgbNear(actual, expected, tol = 3) {
  expect(Math.abs(actual[0] - expected[0])).toBeLessThanOrEqual(tol);
  expect(Math.abs(actual[1] - expected[1])).toBeLessThanOrEqual(tol);
  expect(Math.abs(actual[2] - expected[2])).toBeLessThanOrEqual(tol);
}

test.describe('Tier 3: Pairwise Cross-Feature Combinations', () => {
  test('T3-01: R1 Matrix (demo:kb) + 5 blend modes + DnD reorder + Undo/Redo', async ({
    prismaApp,
    guardedPage,
  }) => {
    await prismaApp.rpc('set_settings', deterministicSettings());
    await prismaApp.rpc('set_device', 'demo:kb', { enabled: true, brightness: 100 });
    await prismaApp.rpc('save_scene', {
      id: 't3_01',
      name: 'T3-01',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        {
          id: 'l0',
          target: { type: 'device', key: 'demo:kb' },
          effect: 'static',
          params: { color: '#0000ff', brightness: 100 },
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: true,
        },
        {
          id: 'l1',
          target: { type: 'device', key: 'demo:kb' },
          effect: 'static',
          params: { color: '#ff0000', brightness: 100 },
          span: 'zone',
          blend: 'add',
          opacity: 1.0,
          enabled: true,
        },
      ],
    });
    await prismaApp.rpc('set_scene', 't3_01');

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const fAdd = await ws.nextFrame((f) => {
      if (f.scene !== 't3_01' || !f.devices['demo:kb']) return false;
      const [r, g, b] = decodeHexRgb(f.devices['demo:kb'])[0];
      return r >= 250 && g <= 3 && b >= 250;
    });
    expectRgbNear(decodeHexRgb(fAdd.devices['demo:kb'])[0], [255, 0, 255], 3);

    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    const items = guardedPage.locator('[data-testid="layer-item"]');
    await items.nth(1).click();
    await guardedPage.locator('[data-testid="layer-blend-select"]').selectOption('normal');

    const fNorm = await ws.nextFrame((f) => {
      if (!f.devices['demo:kb']) return false;
      const [r, g, b] = decodeHexRgb(f.devices['demo:kb'])[0];
      return r >= 250 && g <= 3 && b <= 3;
    });
    expectRgbNear(decodeHexRgb(fNorm.devices['demo:kb'])[0], [255, 0, 0], 3);

    await items.nth(1).dragTo(items.nth(0));
    const fSwap = await ws.nextFrame((f) => {
      if (!f.devices['demo:kb']) return false;
      const [r, g, b] = decodeHexRgb(f.devices['demo:kb'])[0];
      return r <= 3 && g <= 3 && b >= 250;
    });
    expectRgbNear(decodeHexRgb(fSwap.devices['demo:kb'])[0], [0, 0, 255], 3);

    await guardedPage.keyboard.press('Control+z');
    const fUndo = await ws.nextFrame((f) => {
      if (!f.devices['demo:kb']) return false;
      const [r, g, b] = decodeHexRgb(f.devices['demo:kb'])[0];
      return r >= 250 && g <= 3 && b <= 3;
    });
    expectRgbNear(decodeHexRgb(fUndo.devices['demo:kb'])[0], [255, 0, 0], 3);
  });

  test('T3-02: R1 Per-LED Paint (alpha blend) + base effect + WS live frame', async ({ prismaApp }) => {
    await prismaApp.rpc('set_settings', deterministicSettings());
    await prismaApp.rpc('set_device', 'demo:kb', { enabled: true, brightness: 100 });
    const kb = (await prismaApp.rpc('state')).devices.find((d) => d.key === 'demo:kb');
    const pixels = Array.from({ length: kb.leds }, (_, i) => (i < 2 ? '#ff0000' : '#000000'));

    await prismaApp.rpc('save_scene', {
      id: 't3_02',
      name: 'T3-02',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        {
          id: 'l0',
          target: { type: 'device', key: 'demo:kb' },
          effect: 'static',
          params: { color: '#00ff00', brightness: 100 },
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: true,
        },
        {
          id: 'l1',
          target: { type: 'device', key: 'demo:kb' },
          effect: 'paint',
          params: {},
          paint: { 'demo:kb:0': pixels },
          span: 'zone',
          blend: 'alpha',
          opacity: 1.0,
          enabled: true,
        },
      ],
    });
    await prismaApp.rpc('set_scene', 't3_02');

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const f = await ws.nextFrame((fr) => fr.scene === 't3_02' && fr.devices['demo:kb'].startsWith('ff0000ff0000'));
    const rgbs = decodeHexRgb(f.devices['demo:kb']);
    expectRgbNear(rgbs[0], [255, 0, 0], 3);
    expectRgbNear(rgbs[1], [255, 0, 0], 3);
    expectRgbNear(rgbs[2], [0, 255, 0], 3);
  });

  test('T3-03: R2 Ambilight + R1 2D Spatial Canvas layout', async ({ prismaApp, guardedPage }) => {
    await prismaApp.rpc('set_ambilight', { enabled: true, mode: 'full', fps: 60 });
    await prismaApp.rpc('save_scene', {
      id: 't3_03',
      name: 'T3-03',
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
    await prismaApp.rpc('set_scene', 't3_03');

    await prismaApp.rpc('set_device_layout', 'demo:ram', { x: 0.15, y: 0.5, w: 0.2, h: 0.2, rotation: 0 });
    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    await expect(guardedPage.locator('[data-testid="spatial-canvas"]')).toBeVisible();

    await prismaApp.rpc('set_device_layout', 'demo:ram', { x: 0.85, y: 0.5, w: 0.2, h: 0.2, rotation: 0 });
    const st = await prismaApp.rpc('state');
    expect(st.devices.find((d) => d.key === 'demo:ram').cfg.canvas.x).toBeCloseTo(0.85, 2);

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const f = await ws.nextFrame((fr) => fr.scene === 't3_03');
    expect(f.ambilight.enabled).toBe(true);
    expect(typeof f.devices['demo:ram']).toBe('string');
  });

  test('T3-04: R2 Ambilight + R1 multi-layer bias lighting (screen blend) + pause safety', async ({
    prismaApp,
    guardedPage,
  }) => {
    await prismaApp.rpc('set_settings', deterministicSettings());
    await prismaApp.rpc('set_device', 'demo:mouse', { enabled: true, brightness: 100 });
    await prismaApp.rpc('save_scene', {
      id: 't3_04',
      name: 'T3-04',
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
        {
          id: 'l1',
          target: { type: 'all' },
          effect: 'static',
          params: { color: '#ff8020', brightness: 100 },
          span: 'zone',
          blend: 'screen',
          opacity: 0.25,
          enabled: true,
        },
      ],
    });
    await prismaApp.rpc('set_scene', 't3_04');
    await prismaApp.rpc('set_ambilight', { enabled: true });

    const ws = await prismaApp.connectWs();
    await ws.ready;
    await ws.collectFrames(3);

    await prismaApp.rpc('set_ambilight', { enabled: false });
    const fBias = await ws.nextFrame((f) => {
      if (f.scene !== 't3_04' || !f.devices['demo:mouse']) return false;
      const [r, g, b] = decodeHexRgb(f.devices['demo:mouse'])[0];
      return r >= 55 && g >= 25 && b >= 4;
    });
    const rgb = decodeHexRgb(fBias.devices['demo:mouse'])[0];
    expect(rgb[0]).toBeGreaterThan(rgb[1]);
    expect(rgb[1]).toBeGreaterThan(rgb[2]);

    await guardedPage.goto(prismaApp.url);
    await expect(guardedPage.locator('[data-testid="nav-scenes"]')).toBeVisible();
  });

  test('T3-05: R3 App automation rule + hotkey scene switch & UI sync', async ({ prismaApp, guardedPage }) => {
    await prismaApp.rpc('set_scene', 'aurora');
    await prismaApp.rpc('save_scene', {
      id: 'gaming_red',
      name: 'Gaming Red',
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

    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-schedule"]').click();
    await guardedPage.locator('[data-testid="automation-add-app"]').click();

    await prismaApp.rpc('set_automation', {
      enabled: true,
      app_rules: [{ process: 'valorant.exe', scene: 'gaming_red', enabled: true }],
      hotkeys: [
        { id: 'hk_game', combo: 'Ctrl+Alt+G', action: 'scene', scene: 'gaming_red', enabled: true },
        { id: 'hk_restore', combo: 'Ctrl+Alt+R', action: 'scene', scene: 'aurora', enabled: true },
      ],
    });

    const ws = await prismaApp.connectWs();
    await ws.ready;
    await prismaApp.rpc('trigger_hotkey', 'hk_game');
    const f1 = await ws.nextFrame((f) => f.scene === 'gaming_red');
    expect(f1.scene).toBe('gaming_red');

    await prismaApp.rpc('trigger_hotkey', 'hk_restore');
    const f2 = await ws.nextFrame((f) => f.scene === 'aurora');
    expect(f2.scene).toBe('aurora');
  });

  test('T3-06: R3 Lock/power automation + R4 Multi-backend off & resume', async ({ prismaApp }) => {
    const wled = await createMockWledServer();
    const hue = await createMockHueBridge();
    try {
      await prismaApp.rpc('set_settings', deterministicSettings());
      await prismaApp.rpc('backend_add', 'wled', { name: 'WLED T3', host: '127.0.0.1', port: wled.port, leds: 8 });
      await prismaApp.rpc('backend_add', 'hue', {
        name: 'Hue T3',
        host: '127.0.0.1',
        port: hue.port,
        user: 'testkey',
        light_id: '1',
      });
      await prismaApp.rpc('set_automation', {
        enabled: true,
        lock_action: 'off',
        hotkeys: [{ id: 'hk_pw', combo: 'Ctrl+Alt+P', action: 'power_toggle', enabled: true }],
      });
      await prismaApp.rpc('save_scene', {
        id: 't3_06_white',
        name: 'White',
        category: 'Eigene',
        desc: '',
        builtin: false,
        layers: [
          {
            id: 'l0',
            target: { type: 'all' },
            effect: 'static',
            params: { color: '#ffffff', brightness: 100 },
            span: 'zone',
            blend: 'normal',
            opacity: 1.0,
            enabled: true,
          },
        ],
      });
      await prismaApp.rpc('set_scene', 't3_06_white');

      const ws = await prismaApp.connectWs();
      await ws.ready;
      await wled.waitForPackets(2, 4000);

      hue.reset();
      await prismaApp.rpc('trigger_hotkey', 'hk_pw');
      const fOff = await ws.nextFrame((f) => f.power === false);
      expect(fOff.power).toBe(false);

      await expect
        .poll(() => hue.putRequests().some((r) => r.body && (r.body.on === false || (r.body.on && r.body.on.on === false))), {
          timeout: 3000,
        })
        .toBe(true);
      await expect
        .poll(() => wled.latestFrameLeds(8)[0].every((c) => c === 0), { timeout: 3000 })
        .toBe(true);

      await prismaApp.rpc('trigger_hotkey', 'hk_pw');
      const fOn = await ws.nextFrame((f) => f.power === true);
      expect(fOn.power).toBe(true);
    } finally {
      await wled.close();
      await hue.close();
    }
  });

  test('T3-07: R3 Now-Playing palette + R1 gradient/blend + WS media telemetry', async ({ prismaApp }) => {
    const media = await prismaApp.rpc('media_status');
    expect(Array.isArray(media.colors)).toBe(true);

    await prismaApp.rpc('save_scene', {
      id: 't3_07_media',
      name: 'T3-07 Media',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        {
          id: 'l0',
          target: { type: 'all' },
          effect: 'gradient',
          params: { palette: 'media', speed: 0 },
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: true,
        },
        {
          id: 'l1',
          target: { type: 'all' },
          effect: 'now_playing',
          params: {},
          span: 'zone',
          blend: 'screen',
          opacity: 0.5,
          enabled: true,
        },
      ],
    });
    await prismaApp.rpc('set_scene', 't3_07_media');

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const f = await ws.nextFrame((fr) => fr.scene === 't3_07_media');
    expect(f.media).toBeTruthy();
    expect(Array.isArray(f.media.colors)).toBe(true);
    expect(typeof f.devices['demo:mb']).toBe('string');
  });

  test('T3-08: R3 GPU sensor + R4 WLED/Govee output + WS gpu/gpu_temp', async ({ prismaApp }) => {
    const wled = await createMockWledServer();
    const govee = await createMockGoveeServer();
    try {
      await prismaApp.rpc('backend_add', 'wled', { name: 'WLED GPU', host: '127.0.0.1', port: wled.port, leds: 10 });
      await prismaApp.rpc('backend_add', 'govee', { name: 'Govee GPU', host: '127.0.0.1', port: govee.port });

      const gpu = await prismaApp.rpc('gpu_status');
      const cpuDefaults = await prismaApp.rpc('effect_defaults', 'cpu');
      await prismaApp.rpc('save_scene', {
        id: 't3_08_gpu',
        name: 'T3-08 GPU',
        category: 'Eigene',
        desc: '',
        builtin: false,
        layers: [
          {
            id: 'l0',
            target: { type: 'all' },
            effect: 'cpu',
            params: { ...(cpuDefaults || {}), metric: 'gpu', palette: 'heat' },
            span: 'zone',
            blend: 'normal',
            opacity: 1.0,
            enabled: true,
          },
        ],
      });
      await prismaApp.rpc('set_scene', 't3_08_gpu');

      const ws = await prismaApp.connectWs();
      await ws.ready;
      const f = await ws.nextFrame((fr) => fr.scene === 't3_08_gpu');
      expect(typeof f.gpu).toBe('number');
      expect(f.gpu).toBeGreaterThanOrEqual(0);
      expect(f.gpu_temp === null || typeof f.gpu_temp === 'number').toBe(true);
      expect(typeof gpu.source).toBe('string');

      await wled.waitForPackets(1, 4000);
      await expect.poll(() => govee.messages.length, { timeout: 4000 }).toBeGreaterThan(0);
    } finally {
      await wled.close();
      await govee.close();
    }
  });

  test('T3-09: R5 Audio visualizer (bands/beat) + device selector + audio-reactive blend', async ({
    prismaApp,
    guardedPage,
  }) => {
    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    await expect(guardedPage.locator('[data-testid="audio-visualizer"]')).toBeVisible();

    let sel = guardedPage.locator('[data-testid="audio-device-select"]');
    if (!(await sel.isVisible().catch(() => false))) {
      await guardedPage.locator('[data-testid="nav-settings"]').click();
      sel = guardedPage.locator('[data-testid="audio-device-select"]');
    }
    await expect(sel).toBeVisible();

    await prismaApp.rpc('set_settings', { audio_gain: 150 });
    await prismaApp.rpc('save_scene', {
      id: 't3_09_audio',
      name: 'T3-09 Audio',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        {
          id: 'l0',
          target: { type: 'all' },
          effect: 'music_spectrum',
          params: {},
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: true,
        },
        {
          id: 'l1',
          target: { type: 'all' },
          effect: 'static',
          params: { color: '#200040', brightness: 100 },
          span: 'zone',
          blend: 'add',
          opacity: 0.2,
          enabled: true,
        },
      ],
    });
    await prismaApp.rpc('set_scene', 't3_09_audio');

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const f = await ws.nextFrame((fr) => fr.scene === 't3_09_audio');
    expect(f.bands.length).toBe(16);
    expect(typeof f.beat).toBe('boolean');
    expect((await prismaApp.rpc('state')).settings.audio_gain).toBe(150);
  });

  test('T3-10: R4 All-protocol rig (WLED+Hue+Yeelight+Govee+Demo) + master brightness/power', async ({
    prismaApp,
    guardedPage,
  }) => {
    const wled = await createMockWledServer();
    const hue = await createMockHueBridge();
    const yee = await createMockYeelightServer();
    const govee = await createMockGoveeServer();
    try {
      await prismaApp.rpc('set_settings', deterministicSettings({ fps: 60 }));
      await prismaApp.rpc('backend_add', 'wled', { name: 'WLED All', host: '127.0.0.1', port: wled.port, leds: 10 });
      await prismaApp.rpc('backend_add', 'hue', {
        name: 'Hue All',
        host: '127.0.0.1',
        port: hue.port,
        user: 'testkey',
        light_id: '1',
      });
      await prismaApp.rpc('backend_add', 'yeelight', { name: 'Yee All', host: '127.0.0.1', port: yee.port });
      await prismaApp.rpc('backend_add', 'govee', { name: 'Govee All', host: '127.0.0.1', port: govee.port });

      await prismaApp.rpc('set_scene', 'rainbow');
      await new Promise((r) => setTimeout(r, 1200));

      expect(wled.packets.length).toBeGreaterThan(0);
      expect(hue.putRequests().length).toBeGreaterThan(0);
      expect(hue.measureHz(1200)).toBeLessThanOrEqual(10.5);
      expect(yee.commands.length).toBeGreaterThan(0);
      expect(govee.messages.length).toBeGreaterThan(0);
      expect(govee.measureHz(1200)).toBeLessThanOrEqual(26);

      await guardedPage.goto(prismaApp.url);
      const slider = guardedPage.locator('#masterR');
      await slider.fill('25');
      await slider.dispatchEvent('input');
      await slider.dispatchEvent('change');
      await expect
        .poll(async () => (await prismaApp.rpc('state')).settings.master, { timeout: 3000 })
        .toBe(25);

      await guardedPage.locator('#pw').click();
      await expect(guardedPage.locator('body')).toHaveClass(/\boff\b/);
      await expect
        .poll(() => wled.latestFrameLeds(10)[0].every((c) => c === 0), { timeout: 3000 })
        .toBe(true);
    } finally {
      await wled.close();
      await hue.close();
      await yee.close();
      await govee.close();
    }
  });

  test('T3-11: R5 v1.1.1 seeded state.json + R1 2D layout edit + multiply blend + restart', async ({
    guardedPage,
  }) => {
    const app = await startPrisma({ seedState: buildV111SeedState() });
    const home = app.prismaHome;
    try {
      await app.rpc('set_device_layout', 'demo:mb', { x: 0.2, y: 0.3, w: 0.3, h: 0.3, rotation: 0 });
      const st = await app.rpc('state');
      const custom = st.scenes.find((s) => s.id === 'custom_v1');
      await app.rpc('save_scene', {
        ...custom,
        layers: [
          ...custom.layers,
          {
            id: 'l_mul',
            target: { type: 'all' },
            effect: 'static',
            params: { color: '#808080', brightness: 100 },
            span: 'zone',
            blend: 'multiply',
            opacity: 1.0,
            enabled: true,
          },
        ],
      });

      await guardedPage.goto(app.url);
      await guardedPage.locator('[data-testid="nav-studio"]').click();
      await expect(guardedPage.locator('[data-testid="spatial-canvas"]')).toBeVisible();

      await new Promise((r) => setTimeout(r, 900));
      await app.stop({ keepHome: true });

      const restarted = await startPrisma({ prismaHome: home });
      try {
        const st2 = await restarted.rpc('state');
        expect(st2.devices.find((d) => d.key === 'demo:mb').cfg.canvas.x).toBeCloseTo(0.2, 2);
        const restored = st2.scenes.find((s) => s.id === 'custom_v1');
        expect(restored.layers.some((l) => l.blend === 'multiply')).toBe(true);
      } finally {
        await restarted.stop({ keepHome: false });
      }
    } catch (err) {
      await app.stop({ keepHome: false });
      throw err;
    }
  });

  test('T3-12: R1 Matrix demo:kb + Per-LED paint export/import + backend sync', async ({
    prismaApp,
    guardedPage,
  }, testInfo) => {
    const wled = await createMockWledServer();
    try {
      await prismaApp.rpc('set_settings', deterministicSettings());
      await prismaApp.rpc('backend_add', 'wled', { name: 'WLED Sync', host: '127.0.0.1', port: wled.port, leds: 10 });
      const kb = (await prismaApp.rpc('state')).devices.find((d) => d.key === 'demo:kb');
      const checker = Array.from({ length: kb.leds }, (_, i) => (i % 2 === 0 ? '#ff0000' : '#0000ff'));

      await prismaApp.rpc('save_scene', {
        id: 't3_12_checker',
        name: 'Checker Paint',
        category: 'Eigene',
        desc: '',
        builtin: false,
        layers: [
          {
            id: 'l0',
            target: { type: 'all' },
            effect: 'paint',
            params: {},
            paint: { 'demo:kb:0': checker },
            span: 'zone',
            blend: 'normal',
            opacity: 1.0,
            enabled: true,
          },
        ],
      });
      await prismaApp.rpc('set_scene', 't3_12_checker');

      await guardedPage.goto(prismaApp.url);
      await guardedPage.locator('[data-testid="nav-studio"]').click();

      const [download] = await Promise.all([
        guardedPage.waitForEvent('download'),
        guardedPage.locator('button[data-act="export"]').click(),
      ]);
      const exportPath = path.join(testInfo.outputDir, 'checker.prisma.json');
      await download.saveAs(exportPath);

      guardedPage.once('dialog', (d) => d.accept());
      await guardedPage.locator('button[data-act="del-scene"]').click();
      await expect
        .poll(async () => (await prismaApp.rpc('state')).scenes.some((s) => s.id === 't3_12_checker'))
        .toBe(false);

      await guardedPage.locator('[data-testid="nav-scenes"]').click();
      const [chooser] = await Promise.all([
        guardedPage.waitForEvent('filechooser'),
        guardedPage.locator('button[data-act="import"]').click(),
      ]);
      await chooser.setFiles(exportPath);

      await expect
        .poll(async () => (await prismaApp.rpc('state')).scenes.some((s) => s.name === 'Checker Paint'))
        .toBe(true);

      const ws = await prismaApp.connectWs();
      await ws.ready;
      const f = await ws.nextFrame((fr) => typeof fr.devices['demo:kb'] === 'string' && fr.devices['demo:kb'].startsWith('ff00000000ff'));
      expect(f.devices['demo:kb'].slice(0, 12)).toBe('ff00000000ff');
      await wled.waitForPackets(1, 3000);
    } finally {
      await wled.close();
    }
  });
});
