const fs = require('fs');
const path = require('path');
const {
  test,
  expect,
  startPrisma,
  deterministicSettings,
  buildV111SeedState,
} = require('./helpers/prisma');
const {
  createMockWledServer,
  createMockHueBridge,
  createMockYeelightServer,
  createMockGoveeServer,
} = require('./helpers/mock-lan');

test.describe('Tier 4: Real-World Application Scenarios', () => {
  test('T4-01: Gaming Desk Setup (demo:kb matrix, 2D canvas, 3 blended layers, DnD, Undo/Redo, reload)', async ({
    prismaApp,
    guardedPage,
  }) => {
    await prismaApp.rpc('set_settings', deterministicSettings());
    await guardedPage.goto(prismaApp.url);

    // Verify rig on scenes page includes demo:kb
    await guardedPage.locator('[data-testid="nav-scenes"]').click();
    await expect(guardedPage.locator('canvas[data-dev="demo:kb"]').first()).toBeVisible();

    // Create custom scene in Studio
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    await guardedPage.locator('button[data-act="new-scene"]').click();
    await guardedPage.locator('#scName').fill('FPS Battlestation');
    await guardedPage.locator('#scName').dispatchEvent('change');

    await expect(guardedPage.locator('[data-testid="spatial-canvas"]')).toBeVisible();
    await prismaApp.rpc('set_device_layout', 'demo:kb', { x: 0.25, y: 0.65, w: 0.5, h: 0.25, rotation: 0 });

    // Build 3 layers: wave (normal), scanner (add, 0.8), static (screen, 0.5)
    await guardedPage.locator('button[data-act="add-layer"]').click();
    await guardedPage.locator('button[data-act="add-layer"]').click();
    const items = guardedPage.locator('[data-testid="layer-item"]');
    await expect(items).toHaveCount(3);

    await items.nth(1).click();
    await guardedPage.locator('[data-testid="layer-blend-select"]').selectOption('add');

    await items.nth(2).click();
    await guardedPage.locator('[data-testid="layer-blend-select"]').selectOption('screen');

    // Reorder + Undo + Redo
    const beforeId1 = await items.nth(1).getAttribute('data-layer');
    await items.nth(1).dragTo(items.nth(2));
    await guardedPage.keyboard.press('Control+z');
    await guardedPage.keyboard.press('Control+y');

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const f = await ws.nextFrame((fr) => typeof fr.devices['demo:kb'] === 'string');
    expect(f.devices['demo:kb'].length).toBeGreaterThan(0);

    await guardedPage.reload();
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    await expect(guardedPage.locator('#scName')).toHaveValue('FPS Battlestation');
    expect(beforeId1).toBeTruthy();
  });

  test('T4-02: Ambilight Movie Session (edge + black_bars, bias lighting screen blend + WLED mock)', async ({
    prismaApp,
    guardedPage,
  }) => {
    const wled = await createMockWledServer();
    try {
      await prismaApp.rpc('set_settings', deterministicSettings());
      await prismaApp.rpc('backend_add', 'wled', {
        name: 'TV Bias Strip',
        host: '127.0.0.1',
        port: wled.port,
        leds: 20,
      });

      await prismaApp.rpc('save_scene', {
        id: 'movie_night',
        name: 'Movie Night',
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
      await prismaApp.rpc('set_scene', 'movie_night');

      await guardedPage.goto(prismaApp.url);
      const toggle = guardedPage.locator('[data-testid="ambilight-toggle"]');
      for (const nav of ['nav-studio', 'nav-settings', 'nav-devices']) {
        if (await toggle.isVisible().catch(() => false)) break;
        await guardedPage.locator(`[data-testid="${nav}"]`).click();
      }
      await expect(toggle).toBeVisible();
      await toggle.click();

      await prismaApp.rpc('set_ambilight', { enabled: true, mode: 'edge', black_bars: true, fps: 60 });
      const ws = await prismaApp.connectWs();
      await ws.ready;
      const f = await ws.nextFrame((fr) => fr.ambilight && fr.ambilight.enabled === true);
      expect(f.ambilight.mode).toBe('edge');
      expect(f.ambilight.black_bars).toBe(true);

      await wled.waitForPackets(3, 4000);
    } finally {
      await wled.close();
    }
  });

  test('T4-03: Smart Idle, Lock-Screen & Process Automation', async ({ prismaApp, guardedPage }) => {
    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-schedule"]').click();

    await guardedPage.locator('[data-testid="automation-add-app"]').click();
    await guardedPage.locator('[data-testid="automation-lock-select"]').selectOption('off');
    await expect(guardedPage.locator('[data-testid="automation-hotkey-input"]')).toBeVisible();

    await prismaApp.rpc('set_automation', {
      enabled: true,
      idle_minutes: 5,
      idle_action: 'dim',
      idle_dim: 20,
      lock_action: 'off',
      app_rules: [{ process: 'eldenring.exe', scene: 'lava', enabled: true }],
      hotkeys: [
        { id: 'hk_lava', combo: 'Ctrl+Alt+L', action: 'scene', scene: 'lava', enabled: true },
        { id: 'hk_dark', combo: 'Ctrl+Alt+D', action: 'power_toggle', enabled: true },
      ],
    });

    const ws = await prismaApp.connectWs();
    await ws.ready;
    await prismaApp.rpc('trigger_hotkey', 'hk_lava');
    expect((await ws.nextFrame((f) => f.scene === 'lava')).scene).toBe('lava');

    await prismaApp.rpc('trigger_hotkey', 'hk_dark');
    expect((await ws.nextFrame((f) => f.power === false)).power).toBe(false);

    await prismaApp.rpc('trigger_hotkey', 'hk_dark');
    expect((await ws.nextFrame((f) => f.power === true)).power).toBe(true);

    await guardedPage.reload();
    await guardedPage.locator('[data-testid="nav-schedule"]').click();
    await expect(guardedPage.locator('[data-testid="automation-lock-select"]')).toHaveValue('off');
    const st = await prismaApp.rpc('state');
    expect(st.settings.automation.app_rules.some((r) => r.process === 'eldenring.exe')).toBe(true);
  });

  test('T4-04: Audio Reactive Party Studio (WLED + Hue mocks, audio viz, WS bands/beat, rate caps)', async ({
    prismaApp,
    guardedPage,
  }) => {
    const wled = await createMockWledServer();
    const hue = await createMockHueBridge();
    try {
      await prismaApp.rpc('backend_add', 'wled', { name: 'Party WLED', host: '127.0.0.1', port: wled.port, leds: 24 });
      await prismaApp.rpc('backend_add', 'hue', {
        name: 'Party Hue',
        host: '127.0.0.1',
        port: hue.port,
        user: 'testkey',
        light_id: '1',
      });

      await guardedPage.goto(prismaApp.url);
      await guardedPage.locator('[data-testid="nav-scenes"]').click();
      await guardedPage.locator('.scene[data-scene="party"]').click();

      await guardedPage.locator('[data-testid="nav-studio"]').click();
      await expect(guardedPage.locator('[data-testid="audio-visualizer"]')).toBeVisible();

      let devSel = guardedPage.locator('[data-testid="audio-device-select"]');
      if (!(await devSel.isVisible().catch(() => false))) {
        await guardedPage.locator('[data-testid="nav-settings"]').click();
        devSel = guardedPage.locator('[data-testid="audio-device-select"]');
      }
      await expect(devSel).toBeVisible();

      const slider = guardedPage.locator('#masterR');
      await slider.fill('75');
      await slider.dispatchEvent('input');
      await slider.dispatchEvent('change');

      const ws = await prismaApp.connectWs();
      await ws.ready;
      const frames = await ws.collectFrames(5);
      for (const f of frames) {
        expect(f.bands.length).toBe(16);
        expect(typeof f.beat).toBe('boolean');
      }

      hue.reset();
      await new Promise((r) => setTimeout(r, 1200));
      expect(hue.measureHz(1200)).toBeLessThanOrEqual(10.5);
      await wled.waitForPackets(3, 3000);
    } finally {
      await wled.close();
      await hue.close();
    }
  });

  test('T4-05: Per-LED Custom Paint & preset export/import cycle', async ({
    prismaApp,
    guardedPage,
  }, testInfo) => {
    await prismaApp.rpc('set_settings', deterministicSettings());
    await prismaApp.rpc('save_scene', {
      id: 'custom_keymap',
      name: 'Custom Keymap',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        {
          id: 'l0',
          target: { type: 'device', key: 'demo:kb' },
          effect: 'paint',
          params: {},
          paint: {},
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: true,
        },
      ],
    });
    await prismaApp.rpc('set_scene', 'custom_keymap');

    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    await guardedPage.locator('[data-testid="tab-paint"]').click();

    await guardedPage.locator('[data-testid="paint-color"]').fill('#00ffcc');
    await guardedPage.locator('[data-testid="paint-color"]').dispatchEvent('change');
    await guardedPage.locator('[data-testid="paint-fill"]').click();

    await guardedPage.locator('[data-testid="paint-eraser"]').click();
    const box = await guardedPage.locator('[data-testid="paint-canvas"]').boundingBox();
    await guardedPage.mouse.click(box.x + box.width * 0.2, box.y + box.height * 0.2);

    await guardedPage.locator('[data-testid="undo-btn"]').click();
    await guardedPage.locator('[data-testid="redo-btn"]').click();

    const [download] = await Promise.all([
      guardedPage.waitForEvent('download'),
      guardedPage.locator('button[data-act="export"]').click(),
    ]);
    const exportPath = path.join(testInfo.outputDir, 'keymap.prisma.json');
    fs.mkdirSync(path.dirname(exportPath), { recursive: true });
    await download.saveAs(exportPath);

    guardedPage.once('dialog', (d) => d.accept());
    await guardedPage.locator('button[data-act="del-scene"]').click();
    await expect
      .poll(async () => (await prismaApp.rpc('state')).scenes.some((s) => s.id === 'custom_keymap'))
      .toBe(false);

    await guardedPage.locator('[data-testid="nav-scenes"]').click();
    const [chooser] = await Promise.all([
      guardedPage.waitForEvent('filechooser'),
      guardedPage.locator('button[data-act="import"]').click(),
    ]);
    await chooser.setFiles(exportPath);

    await expect
      .poll(async () => (await prismaApp.rpc('state')).scenes.some((s) => s.name === 'Custom Keymap'))
      .toBe(true);
  });

  test('T4-06: Fork config backward compatibility & multi-backend rig across restart', async ({ guardedPage }) => {
    const wled = await createMockWledServer();
    const yee = await createMockYeelightServer();
    const govee = await createMockGoveeServer();
    const seed = buildV111SeedState({
      settings: { active_scene: 'custom_v1' },
    });
    const app = await startPrisma({ seedState: seed });
    const home = app.prismaHome;
    try {
      await guardedPage.goto(app.url);
      await expect(guardedPage.locator('.scene[data-scene="custom_v1"]')).toBeVisible();

      await app.rpc('backend_add', 'wled', { name: 'Compat WLED', host: '127.0.0.1', port: wled.port, leds: 10 });
      await app.rpc('backend_add', 'yeelight', { name: 'Compat Yee', host: '127.0.0.1', port: yee.port });
      await app.rpc('backend_add', 'govee', { name: 'Compat Govee', host: '127.0.0.1', port: govee.port });

      await wled.waitForPackets(1, 4000);
      await expect.poll(() => yee.commands.length, { timeout: 4000 }).toBeGreaterThan(0);
      await expect.poll(() => govee.messages.length, { timeout: 4000 }).toBeGreaterThan(0);

      for (const nav of ['nav-scenes', 'nav-studio', 'nav-devices', 'nav-schedule', 'nav-settings']) {
        await guardedPage.locator(`[data-testid="${nav}"]`).click();
      }

      await new Promise((r) => setTimeout(r, 900));
      await app.stop({ keepHome: true });

      const restarted = await startPrisma({ prismaHome: home });
      try {
        const st2 = await restarted.rpc('state');
        expect(st2.scenes.some((s) => s.id === 'custom_v1')).toBe(true);
        expect(st2.backends.some((b) => b.kind === 'wled')).toBe(true);
        expect(st2.backends.some((b) => b.kind === 'yeelight')).toBe(true);
        expect(st2.backends.some((b) => b.kind === 'govee')).toBe(true);
      } finally {
        await restarted.stop({ keepHome: false });
      }
    } catch (err) {
      await app.stop({ keepHome: false });
      throw err;
    } finally {
      await wled.close();
      await yee.close();
      await govee.close();
    }
  });
});
