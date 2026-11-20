const {
  test,
  expect,
  startPrisma,
  decodeHexRgb,
  deterministicSettings,
  buildV111SeedState,
  readStateJson,
} = require('./helpers/prisma');

const V111_EFFECTS = [
  'static', 'white', 'gradient', 'breathing', 'cycle', 'rainbow', 'wave',
  'plasma', 'flow', 'aurora', 'ripple', 'comet', 'rotor', 'spiral', 'halo',
  'fanwheel', 'chase', 'scanner', 'wipe', 'meteor', 'fire', 'candle',
  'twinkle', 'galaxy', 'matrix', 'daylight', 'heartbeat', 'police', 'strobe',
  'glitch', 'confetti', 'music_spectrum', 'music_pulse', 'music_wave', 'cpu',
];

function expectRgbNear(actual, expected, tol = 3) {
  expect(Math.abs(actual[0] - expected[0])).toBeLessThanOrEqual(tol);
  expect(Math.abs(actual[1] - expected[1])).toBeLessThanOrEqual(tol);
  expect(Math.abs(actual[2] - expected[2])).toBeLessThanOrEqual(tol);
}

test.describe('F1: 2D Spatial Canvas, Blend Modes, Matrix & Legacy Compat', () => {
  test('E2E-F1-T1-01: demo:kb 6x15 matrix device, None holes & matrix UI rendering', async ({
    prismaApp,
    guardedPage,
  }) => {
    const st = await prismaApp.rpc('state');
    const kb = st.devices.find((d) => d.key === 'demo:kb');
    expect(kb).toBeTruthy();
    expect(kb.type).toBe('keyboard');

    const z0 = kb.zones[0];
    expect(z0.kind).toBe('matrix');
    expect(z0.rows).toBe(6);
    expect(z0.cols).toBe(15);
    expect(Array.isArray(z0.matrix_map)).toBe(true);
    expect(z0.matrix_map.length).toBe(6);

    const indices = [];
    let holes = 0;
    for (const row of z0.matrix_map) {
      expect(row.length).toBe(15);
      for (const cell of row) {
        if (cell === null) {
          holes += 1;
        } else {
          expect(Number.isInteger(cell)).toBe(true);
          indices.push(cell);
        }
      }
    }
    expect(holes).toBeGreaterThan(0);
    expect(kb.leds).toBe(90 - holes);
    expect(kb.leds).toBeLessThan(90);
    const sorted = [...indices].sort((a, b) => a - b);
    expect(sorted).toEqual(Array.from({ length: kb.leds }, (_, i) => i));

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const frames = await ws.collectFrames(3);
    for (const f of frames) {
      expect(typeof f.devices['demo:kb']).toBe('string');
      expect(f.devices['demo:kb'].length).toBe(kb.leds * 6);
    }

    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    await expect(guardedPage.locator('[data-testid="spatial-canvas"]')).toBeVisible();
    const kbCanvas = guardedPage.locator('canvas[data-dev="demo:kb"]').first();
    await expect(kbCanvas).toBeVisible();
    const box = await kbCanvas.boundingBox();
    expect(box.width).toBeGreaterThan(0);
    expect(box.height).toBeGreaterThan(0);

    await guardedPage.locator('[data-testid="nav-devices"]').click();
    await expect(guardedPage.locator('.dev[data-dev="demo:kb"] canvas[data-dev="demo:kb"]').first()).toBeVisible();
  });

  test('E2E-F1-T1-02: 2D Spatial Canvas geometry (set_device_layout), spatial phase & persistence', async ({
    guardedPage,
  }) => {
    const app = await startPrisma();
    const home = app.prismaHome;
    try {
      await app.rpc('set_settings', deterministicSettings());
      const st0 = await app.rpc('state');
      for (const dev of st0.devices) {
        expect(dev.cfg.canvas).toBeTruthy();
        for (const k of ['x', 'y', 'w', 'h', 'rotation']) {
          expect(typeof dev.cfg.canvas[k]).toBe('number');
        }
        expect(dev.cfg.canvas.x).toBeGreaterThanOrEqual(0);
        expect(dev.cfg.canvas.x).toBeLessThanOrEqual(1);
        expect(dev.cfg.canvas.y).toBeGreaterThanOrEqual(0);
        expect(dev.cfg.canvas.y).toBeLessThanOrEqual(1);
      }

      const scene = {
        id: 'spatial_phase_test',
        name: 'Spatial Phase',
        category: 'Eigene',
        desc: '',
        builtin: false,
        layers: [
          {
            id: 'l0',
            target: { type: 'all' },
            effect: 'gradient',
            params: { palette: ['#ff0000', '#0000ff'], scale: 1, speed: 0 },
            span: 'group',
            blend: 'normal',
            opacity: 1.0,
            enabled: true,
          },
        ],
      };
      await app.rpc('save_scene', scene);
      await app.rpc('set_scene', 'spatial_phase_test');

      const ws = await app.connectWs();
      await ws.ready;

      const r1 = await app.rpc('set_device_layout', 'demo:kb', { x: 0.0, y: 0.0, w: 0.2, h: 0.2, rotation: 0 });
      expect(r1).toBeTruthy();
      await new Promise((r) => setTimeout(r, 150));
      const f1 = await ws.nextFrame((f) => typeof f.devices['demo:kb'] === 'string');

      const r2 = await app.rpc('set_device_layout', 'demo:kb', { x: 0.75, y: 0.5, w: 0.25, h: 0.25, rotation: 45 });
      expect(r2).toBeTruthy();
      await new Promise((r) => setTimeout(r, 150));
      const f2 = await ws.nextFrame((f) => f.devices['demo:kb'] && f.devices['demo:kb'] !== f1.devices['demo:kb']);
      expect(f2.devices['demo:kb']).not.toBe(f1.devices['demo:kb']);

      await guardedPage.goto(app.url);
      await guardedPage.locator('[data-testid="nav-studio"]').click();
      await expect(guardedPage.locator('[data-testid="spatial-canvas"]')).toBeVisible();

      await new Promise((r) => setTimeout(r, 1000));
      await app.stop({ keepHome: true });

      const restarted = await startPrisma({ prismaHome: home });
      try {
        const st1 = await restarted.rpc('state');
        const kb1 = st1.devices.find((d) => d.key === 'demo:kb');
        expect(kb1.cfg.canvas).toEqual({ x: 0.75, y: 0.5, w: 0.25, h: 0.25, rotation: 45 });
        const disk = readStateJson(home);
        expect(disk.devices['demo:kb'].canvas).toEqual({ x: 0.75, y: 0.5, w: 0.25, h: 0.25, rotation: 45 });
      } finally {
        await restarted.stop({ keepHome: false });
      }
    } catch (err) {
      await app.stop({ keepHome: false });
      throw err;
    }
  });

  test('E2E-F1-T1-03: All 5 blend modes (normal, add, screen, multiply, alpha) deterministic RGB', async ({
    prismaApp,
    guardedPage,
  }) => {
    await prismaApp.rpc('set_settings', deterministicSettings());
    await prismaApp.rpc('set_device', 'demo:mouse', { enabled: true, brightness: 100 });

    const baseLayer = {
      id: 'l0',
      target: { type: 'all' },
      effect: 'static',
      params: { color: '#804020', brightness: 100 },
      span: 'zone',
      blend: 'normal',
      opacity: 1.0,
      enabled: true,
    };
    const makeScene = (blend, topColor = '#4080c0') => ({
      id: 'blend_test',
      name: 'Blend Test',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        baseLayer,
        {
          id: 'l1',
          target: { type: 'all' },
          effect: 'static',
          params: { color: topColor, brightness: 100 },
          span: 'zone',
          blend,
          opacity: 1.0,
          enabled: true,
        },
      ],
    });

    await prismaApp.rpc('save_scene', makeScene('normal'));
    await prismaApp.rpc('set_scene', 'blend_test');

    const ws = await prismaApp.connectWs();
    await ws.ready;

    const expectations = [
      ['normal', [64, 128, 192]],
      ['add', [192, 192, 224]],
      ['screen', [160, 160, 200]],
      ['multiply', [32, 32, 24]],
      ['alpha', [80, 112, 152]],
    ];

    for (const [mode, expectedRgb] of expectations) {
      await prismaApp.rpc('save_scene', makeScene(mode));
      const frame = await ws.nextFrame((f) => {
        if (f.scene !== 'blend_test' || !f.devices['demo:mouse']) return false;
        const [r, g, b] = decodeHexRgb(f.devices['demo:mouse'])[0];
        return (
          Math.abs(r - expectedRgb[0]) <= 3 &&
          Math.abs(g - expectedRgb[1]) <= 3 &&
          Math.abs(b - expectedRgb[2]) <= 3
        );
      });
      const rgb = decodeHexRgb(frame.devices['demo:mouse'])[0];
      expectRgbNear(rgb, expectedRgb, 3);
    }

    // Alpha with black (#000000) top layer -> transparent, reveals Layer 0 (#804020 = 128, 64, 32)
    await prismaApp.rpc('save_scene', makeScene('alpha', '#000000'));
    const alphaBlackFrame = await ws.nextFrame((f) => {
      if (!f.devices['demo:mouse']) return false;
      const [r, g, b] = decodeHexRgb(f.devices['demo:mouse'])[0];
      return Math.abs(r - 128) <= 3 && Math.abs(g - 64) <= 3 && Math.abs(b - 32) <= 3;
    });
    expectRgbNear(decodeHexRgb(alphaBlackFrame.devices['demo:mouse'])[0], [128, 64, 32], 3);

    // Also verify Studio UI blend selector switches blend cleanly
    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    await guardedPage.locator('[data-testid="layer-item"]').nth(1).click();
    const blendSel = guardedPage.locator('[data-testid="layer-blend-select"]');
    await expect(blendSel).toBeVisible();
    await blendSel.selectOption('add');
    await expect
      .poll(async () => {
        const st = await prismaApp.rpc('state');
        const sc = st.scenes.find((s) => s.id === 'blend_test');
        return sc && sc.layers[1].blend;
      })
      .toBe('add');
  });

  test('E2E-F1-T1-04: Per-layer opacity scaling & layer-opacity-slider UI control', async ({
    prismaApp,
    guardedPage,
  }) => {
    await prismaApp.rpc('set_settings', deterministicSettings());
    await prismaApp.rpc('set_device', 'demo:mouse', { enabled: true, brightness: 100 });

    await prismaApp.rpc('save_scene', {
      id: 'opacity_test',
      name: 'Opacity Test',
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
          effect: 'static',
          params: { color: '#0000ff', brightness: 100 },
          span: 'zone',
          blend: 'normal',
          opacity: 0.5,
          enabled: true,
        },
      ],
    });
    await prismaApp.rpc('set_scene', 'opacity_test');

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const fHalf = await ws.nextFrame((f) => {
      if (f.scene !== 'opacity_test' || !f.devices['demo:mouse']) return false;
      const [r, g, b] = decodeHexRgb(f.devices['demo:mouse'])[0];
      return Math.abs(r - 128) <= 3 && g <= 3 && Math.abs(b - 128) <= 3;
    });
    expectRgbNear(decodeHexRgb(fHalf.devices['demo:mouse'])[0], [128, 0, 128], 3);

    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    await guardedPage.locator('[data-testid="layer-item"]').nth(1).click();

    const slider = guardedPage.locator('[data-testid="layer-opacity-slider"]');
    await expect(slider).toBeVisible();
    const maxAttr = Number((await slider.getAttribute('max')) || '1');
    const setSliderVal = async (normalized) => {
      const val = maxAttr > 1 ? String(Math.round(normalized * maxAttr)) : String(normalized);
      await slider.fill(val);
      await slider.dispatchEvent('input');
      await slider.dispatchEvent('change');
    };

    await setSliderVal(0);
    const fZero = await ws.nextFrame((f) => {
      if (!f.devices['demo:mouse']) return false;
      const [r, g, b] = decodeHexRgb(f.devices['demo:mouse'])[0];
      return Math.abs(r - 255) <= 2 && g <= 2 && b <= 2;
    });
    expectRgbNear(decodeHexRgb(fZero.devices['demo:mouse'])[0], [255, 0, 0], 2);

    await setSliderVal(1);
    const fOne = await ws.nextFrame((f) => {
      if (!f.devices['demo:mouse']) return false;
      const [r, g, b] = decodeHexRgb(f.devices['demo:mouse'])[0];
      return r <= 2 && g <= 2 && Math.abs(b - 255) <= 2;
    });
    expectRgbNear(decodeHexRgb(fOne.devices['demo:mouse'])[0], [0, 0, 255], 2);

    await expect
      .poll(async () => {
        const st = await prismaApp.rpc('state');
        const sc = st.scenes.find((s) => s.id === 'opacity_test');
        return sc && sc.layers[1].opacity;
      })
      .toBeCloseTo(1.0, 2);
  });

  test('E2E-F1-T1-05: Preservation of all 35 v1.1.1 1D effects', async ({ prismaApp }) => {
    const st = await prismaApp.rpc('state');
    const effectIds = st.effects.map((e) => e.id);
    for (const eid of V111_EFFECTS) {
      expect(effectIds).toContain(eid);
    }

    const ws = await prismaApp.connectWs();
    await ws.ready;

    for (const eid of V111_EFFECTS) {
      const defaults = await prismaApp.rpc('effect_defaults', eid);
      const saved = await prismaApp.rpc('save_scene', {
        id: 'fx_smoke',
        name: 'FX Smoke',
        category: 'Eigene',
        desc: '',
        builtin: false,
        layers: [
          {
            id: 'l0',
            target: { type: 'all' },
            effect: eid,
            params: defaults || {},
            span: 'zone',
            blend: 'normal',
            opacity: 1.0,
            enabled: true,
          },
        ],
      });
      expect(saved.layers[0].effect).toBe(eid);
      await prismaApp.rpc('set_scene', 'fx_smoke');
      const frame = await ws.nextFrame((f) => f.scene === 'fx_smoke');
      expect(frame.fps).toBeGreaterThan(0);
      for (const dev of st.devices) {
        expect(typeof frame.devices[dev.key]).toBe('string');
        expect(frame.devices[dev.key].length).toBe(dev.leds * 6);
      }
    }
  });

  test('E2E-F1-T1-06: Per-LED paint layer/effect & Studio Paint Tool (tab-paint)', async ({
    guardedPage,
  }) => {
    const app = await startPrisma();
    const home = app.prismaHome;
    try {
      await app.rpc('set_settings', deterministicSettings());
      await guardedPage.goto(app.url);
      await guardedPage.locator('[data-testid="nav-studio"]').click();
      await guardedPage.locator('button[data-act="new-scene"]').click().catch(async () => {
        await guardedPage.locator('[data-testid="nav-scenes"]').click();
        await guardedPage.locator('button[data-act="new-scene"]').click();
      });

      await guardedPage.locator('[data-testid="tab-paint"]').click();
      const colorInput = guardedPage.locator('[data-testid="paint-color"]');
      await colorInput.fill('#00ff00');
      await colorInput.dispatchEvent('input');
      await colorInput.dispatchEvent('change');

      const paintCanvas = guardedPage.locator('[data-testid="paint-canvas"]');
      await expect(paintCanvas).toBeVisible();
      await guardedPage.locator('[data-testid="paint-fill"]').click();

      const ws = await app.connectWs();
      await ws.ready;
      await ws.nextFrame((f) => {
        const vals = Object.values(f.devices).filter(Boolean);
        return vals.some((hex) => hex.includes('00ff00'));
      });

      // Erase a cell via paint-eraser click on paint-canvas
      await guardedPage.locator('[data-testid="paint-eraser"]').click();
      const box = await paintCanvas.boundingBox();
      await guardedPage.mouse.click(box.x + box.width * 0.25, box.y + box.height * 0.25);

      await ws.nextFrame((f) => {
        const vals = Object.values(f.devices).filter(Boolean);
        return vals.some((hex) => hex.includes('000000'));
      });

      await new Promise((r) => setTimeout(r, 1000));
      const stBefore = await app.rpc('state');
      const activeId = stBefore.settings.active_scene;
      const activeScene = stBefore.scenes.find((s) => s.id === activeId);
      expect(
        activeScene.layers.some((l) => l.effect === 'paint' || (l.paint && Object.keys(l.paint).length > 0))
      ).toBe(true);

      await guardedPage.reload();
      // let the reloaded page finish its WebSocket handshake before the server is killed;
      // a handshake cut off mid-way is logged by the browser itself as a console error
      await expect(guardedPage.locator('[data-testid="ws-status"]')).toContainText('Live');
      await app.stop({ keepHome: true });

      const restarted = await startPrisma({ prismaHome: home });
      try {
        const stAfter = await restarted.rpc('state');
        const restoredScene = stAfter.scenes.find((s) => s.id === activeId);
        expect(restoredScene).toBeTruthy();
        expect(
          restoredScene.layers.some((l) => l.effect === 'paint' || (l.paint && Object.keys(l.paint).length > 0))
        ).toBe(true);
      } finally {
        await restarted.stop({ keepHome: false });
      }
    } catch (err) {
      await app.stop({ keepHome: false });
      throw err;
    }
  });

  test('E2E-F1-T1-07: Backward compatibility with seeded v1.1.1 state.json', async ({ guardedPage }) => {
    const seed = buildV111SeedState();
    const app = await startPrisma({ seedState: seed });
    try {
      const st = await app.rpc('state');
      expect(st.settings.active_scene).toBe('custom_v1');
      expect(st.favorites).toEqual(['neon', 'custom_v1']);
      expect(st.schedule.length).toBe(1);

      const mb = st.devices.find((d) => d.key === 'demo:mb');
      expect(mb.cfg.alias).toBe('Mein Board');
      expect(mb.cfg.brightness).toBe(85);
      expect(mb.cfg.canvas).toBeTruthy();

      const custom = st.scenes.find((s) => s.id === 'custom_v1');
      expect(custom).toBeTruthy();
      expect(custom.layers[0].blend || 'normal').toBe('normal');
      expect(custom.layers[0].opacity ?? 1.0).toBe(1.0);

      const ws = await app.connectWs();
      await ws.ready;
      const fCustom = await ws.nextFrame((f) => f.scene === 'custom_v1' && f.devices['demo:ram'] && f.devices['demo:mouse']);
      expectRgbNear(decodeHexRgb(fCustom.devices['demo:ram'])[0], [0x44, 0x55, 0x66], 3);
      expectRgbNear(decodeHexRgb(fCustom.devices['demo:mouse'])[0], [0x11, 0x22, 0x33], 3);

      for (const scId of ['neon', 'cpu']) {
        await app.rpc('set_scene', scId);
        const f = await ws.nextFrame((fr) => fr.scene === scId);
        expect(f.fps).toBeGreaterThan(0);
      }

      await guardedPage.goto(app.url);
      await guardedPage.locator('[data-testid="nav-scenes"]').click();
      await expect(guardedPage.locator('.scene[data-scene="custom_v1"]')).toBeVisible();
      await guardedPage.locator('[data-testid="nav-studio"]').click();
      await expect(guardedPage.locator('[data-testid="layer-list"]')).toBeVisible();
    } finally {
      await app.stop();
    }
  });

  test('E2E-F1-T2-01: Corrupted / truncated seeded state.json recovery', async ({ guardedPage }) => {
    const app = await startPrisma({ seedState: '{corrupted_json!!!' });
    try {
      const st = await app.rpc('state');
      expect(st.settings).toBeTruthy();
      expect(st.scenes.length).toBeGreaterThanOrEqual(37);
      expect(st.devices.some((d) => d.key === 'demo:kb')).toBe(true);

      await app.rpc('set_settings', { master: 95 });
      await new Promise((r) => setTimeout(r, 750));
      const disk = readStateJson(app.prismaHome);
      expect(disk.settings.master).toBe(95);

      const ws = await app.connectWs();
      await ws.ready;
      const f = await ws.nextFrame();
      expect(f.fps).toBeGreaterThan(0);

      await guardedPage.goto(app.url);
      await expect(guardedPage.locator('[data-testid="nav-scenes"]')).toBeVisible();
    } finally {
      await app.stop();
    }
  });

  test('E2E-F1-T2-02: Out-of-range opacity (-0.5, 2.5) & unknown blend mode', async ({ prismaApp }) => {
    await prismaApp.rpc('set_settings', deterministicSettings());
    await prismaApp.rpc('set_device', 'demo:mouse', { enabled: true, brightness: 100 });

    const makeScene = (blend, opacity) => ({
      id: 'clamp_test',
      name: 'Clamp Test',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        {
          id: 'l0',
          target: { type: 'all' },
          effect: 'static',
          params: { color: '#808080', brightness: 100 },
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: true,
        },
        {
          id: 'l1',
          target: { type: 'all' },
          effect: 'static',
          params: { color: '#ffffff', brightness: 100 },
          span: 'zone',
          blend,
          opacity,
          enabled: true,
        },
      ],
    });

    await prismaApp.rpc('save_scene', makeScene('normal', 2.5));
    await prismaApp.rpc('set_scene', 'clamp_test');

    const ws = await prismaApp.connectWs();
    await ws.ready;

    const fHigh = await ws.nextFrame((f) => {
      if (f.scene !== 'clamp_test' || !f.devices['demo:mouse']) return false;
      const [r, g, b] = decodeHexRgb(f.devices['demo:mouse'])[0];
      return r >= 252 && g >= 252 && b >= 252;
    });
    expectRgbNear(decodeHexRgb(fHigh.devices['demo:mouse'])[0], [255, 255, 255], 3);

    await prismaApp.rpc('save_scene', makeScene('normal', -0.5));
    const fLow = await ws.nextFrame((f) => {
      if (!f.devices['demo:mouse']) return false;
      const [r, g, b] = decodeHexRgb(f.devices['demo:mouse'])[0];
      return Math.abs(r - 128) <= 3 && Math.abs(g - 128) <= 3 && Math.abs(b - 128) <= 3;
    });
    expectRgbNear(decodeHexRgb(fLow.devices['demo:mouse'])[0], [128, 128, 128], 3);

    await prismaApp.rpc('save_scene', makeScene('unknown_blend_xyz', 1.0));
    const fFallback = await ws.nextFrame((f) => {
      if (!f.devices['demo:mouse']) return false;
      const [r, g, b] = decodeHexRgb(f.devices['demo:mouse'])[0];
      return r >= 252 && g >= 252 && b >= 252;
    });
    expectRgbNear(decodeHexRgb(fFallback.devices['demo:mouse'])[0], [255, 255, 255], 3);
  });

  test('E2E-F1-T2-03: Blend extremes (add clamping, multiply zeroing & all layers disabled)', async ({
    prismaApp,
  }) => {
    await prismaApp.rpc('set_settings', deterministicSettings());
    await prismaApp.rpc('set_device', 'demo:mouse', { enabled: true, brightness: 100 });

    const ws = await prismaApp.connectWs();
    await ws.ready;

    await prismaApp.rpc('save_scene', {
      id: 'extreme_blend',
      name: 'Extreme Blend',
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
        {
          id: 'l1',
          target: { type: 'all' },
          effect: 'static',
          params: { color: '#ffffff', brightness: 100 },
          span: 'zone',
          blend: 'add',
          opacity: 1.0,
          enabled: true,
        },
      ],
    });
    await prismaApp.rpc('set_scene', 'extreme_blend');
    const fAdd = await ws.nextFrame((f) => f.scene === 'extreme_blend' && f.devices['demo:mouse'] === 'ffffffffffff');
    expect(fAdd.devices['demo:mouse']).toBe('ffffffffffff');

    await prismaApp.rpc('save_scene', {
      id: 'extreme_blend',
      name: 'Extreme Blend',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        {
          id: 'l0',
          target: { type: 'all' },
          effect: 'static',
          params: { color: '#ff8040', brightness: 100 },
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: true,
        },
        {
          id: 'l1',
          target: { type: 'all' },
          effect: 'static',
          params: { color: '#000000', brightness: 100 },
          span: 'zone',
          blend: 'multiply',
          opacity: 1.0,
          enabled: true,
        },
      ],
    });
    const fMul = await ws.nextFrame((f) => f.devices['demo:mouse'] === '000000000000');
    expect(fMul.devices['demo:mouse']).toBe('000000000000');

    await prismaApp.rpc('save_scene', {
      id: 'extreme_blend',
      name: 'Extreme Blend',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        {
          id: 'l0',
          target: { type: 'all' },
          effect: 'static',
          params: { color: '#ff8040', brightness: 100 },
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: false,
        },
        {
          id: 'l1',
          target: { type: 'all' },
          effect: 'static',
          params: { color: '#ffffff', brightness: 100 },
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: false,
        },
      ],
    });
    const fOff = await ws.nextFrame((f) => f.devices['demo:kb'] && /^0+$/.test(f.devices['demo:kb']));
    expect(/^0+$/.test(fOff.devices['demo:mouse'])).toBe(true);
    expect(/^0+$/.test(fOff.devices['demo:kb'])).toBe(true);
    expect(fOff.fps).toBeGreaterThan(0);
  });

  test('E2E-F1-T2-04: Out-of-bounds set_device_layout & nonexistent device key', async ({
    prismaApp,
    guardedPage,
  }) => {
    await prismaApp.rpc('set_device_layout', 'demo:kb', { x: -2.0, y: 3.5, w: 0.0, h: -0.5, rotation: 725 });
    const resUnknown = await prismaApp.rawPost(
      '/api/set_device_layout',
      JSON.stringify(['does:not_exist', { x: 0.1, y: 0.1, w: 0.2, h: 0.2, rotation: 0 }]),
      { 'X-Prisma-Token': prismaApp.token }
    );
    expect(resUnknown.status).toBeLessThan(500);

    await prismaApp.rpc('set_scene', 'ocean');
    const ws = await prismaApp.connectWs();
    await ws.ready;
    const frames = await ws.collectFrames(5);
    for (const f of frames) {
      expect(f.fps).toBeGreaterThan(0);
      expect(typeof f.devices['demo:kb']).toBe('string');
    }

    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    await expect(guardedPage.locator('[data-testid="spatial-canvas"]')).toBeVisible();
  });

  test('E2E-F1-T2-05: demo:kb None holes do not shift pixel offsets in Per-LED Paint', async ({ prismaApp }) => {
    await prismaApp.rpc('set_settings', deterministicSettings());
    const st = await prismaApp.rpc('state');
    const kb = st.devices.find((d) => d.key === 'demo:kb');
    const mmap = kb.zones[0].matrix_map;

    let seenNull = false;
    let idxAfter = -1;
    for (const row of mmap) {
      for (const cell of row) {
        if (cell === null) {
          seenNull = true;
        } else if (seenNull) {
          idxAfter = cell;
          break;
        }
      }
      if (idxAfter !== -1) break;
    }
    expect(idxAfter).toBeGreaterThan(0);

    const pixels = Array.from({ length: kb.leds }, (_, i) => (i === idxAfter ? '#00ff00' : '#000000'));
    await prismaApp.rpc('save_scene', {
      id: 'paint_hole_offset',
      name: 'Paint Hole Offset',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        {
          id: 'l0',
          target: { type: 'device', key: 'demo:kb' },
          effect: 'paint',
          params: {},
          paint: { 'demo:kb:0': pixels },
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: true,
        },
      ],
    });
    await prismaApp.rpc('set_scene', 'paint_hole_offset');

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const frame = await ws.nextFrame(
      (f) =>
        f.scene === 'paint_hole_offset' &&
        typeof f.devices['demo:kb'] === 'string' &&
        f.devices['demo:kb'].slice(idxAfter * 6, (idxAfter + 1) * 6) === '00ff00'
    );
    const kbHex = frame.devices['demo:kb'];
    expect(kbHex.length).toBe(kb.leds * 6);
    expect(kbHex.length).not.toBe(90 * 6);
    expect(kbHex.slice(idxAfter * 6, (idxAfter + 1) * 6)).toBe('00ff00');
    expect(kbHex.slice((idxAfter - 1) * 6, idxAfter * 6)).toBe('000000');
    if (idxAfter + 1 < kb.leds) {
      expect(kbHex.slice((idxAfter + 1) * 6, (idxAfter + 2) * 6)).toBe('000000');
    }
  });

  test('E2E-F1-T2-06: Legacy state.json with unknown effect ID & invalid active_scene', async ({ guardedPage }) => {
    const seed = buildV111SeedState({
      settings: { active_scene: 'missing_scene_99' },
      scenes: [
        {
          id: 'broken_fx',
          name: 'Broken FX',
          category: 'Eigene',
          desc: '',
          builtin: false,
          layers: [
            {
              target: { type: 'all' },
              effect: 'removed_fx_v0',
              enabled: true,
            },
          ],
        },
      ],
    });
    const app = await startPrisma({ seedState: seed });
    try {
      const st = await app.rpc('state');
      const broken = st.scenes.find((s) => s.id === 'broken_fx');
      expect(broken).toBeTruthy();
      expect(broken.layers[0].effect).toBe('static');
      expect(broken.layers[0].id).toBeTruthy();
      expect(broken.layers[0].span).toBeTruthy();
      expect(broken.layers[0].blend || 'normal').toBe('normal');
      expect(broken.layers[0].opacity ?? 1.0).toBe(1.0);
      expect(broken.layers[0].params).toBeTruthy();

      const ws = await app.connectWs();
      await ws.ready;
      const frame = await ws.nextFrame();
      expect(frame.fps).toBeGreaterThan(0);

      await guardedPage.goto(app.url);
      await guardedPage.locator('[data-testid="nav-studio"]').click();
      await expect(guardedPage.locator('[data-testid="layer-list"]')).toBeVisible();
    } finally {
      await app.stop();
    }
  });
});
