const { test, expect, startPrisma, readStateJson } = require('./helpers/prisma');

test.describe('F3: Sensors (Audio 16-Band/Device, GPU, Now-Playing SMTC)', () => {
  test('E2E-F3-T1-01: audio_devices, state().audio_devices & WS 16-band bands + beat contract', async ({
    prismaApp,
  }) => {
    const st = await prismaApp.rpc('state');
    const devs = await prismaApp.rpc('audio_devices');
    expect(Array.isArray(devs)).toBe(true);
    expect(st.audio_devices).toEqual(devs);
    for (const d of devs) {
      expect(d).toHaveProperty('id');
      expect(d).toHaveProperty('name');
      expect(typeof d.is_default).toBe('boolean');
    }

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const frames = await ws.collectFrames(5);
    for (const f of frames) {
      expect(Array.isArray(f.bands)).toBe(true);
      expect(f.bands.length).toBe(16);
      for (const b of f.bands) {
        expect(typeof b).toBe('number');
        expect(Number.isFinite(b)).toBe(true);
        expect(b).toBeGreaterThanOrEqual(0);
      }
      expect(typeof f.beat).toBe('boolean');
      expect(typeof f.level).toBe('number');
      expect(Number.isFinite(f.level)).toBe(true);
      expect(f.level).toBeGreaterThanOrEqual(0);
    }
  });

  test('E2E-F3-T1-02: Audio device selection (set_audio_device + audio-device-select) & persistence', async ({
    guardedPage,
  }) => {
    const app = await startPrisma();
    const home = app.prismaHome;
    try {
      await guardedPage.goto(app.url);
      let sel = guardedPage.locator('[data-testid="audio-device-select"]');
      for (const nav of ['nav-studio', 'nav-settings']) {
        if (await sel.isVisible().catch(() => false)) break;
        await guardedPage.locator(`[data-testid="${nav}"]`).click();
      }
      await expect(sel).toBeVisible();

      const devs = await app.rpc('audio_devices');
      let chosen = null;
      if (devs.length > 0) {
        chosen = devs[0].id;
        await sel.selectOption(String(chosen)).catch(async () => {
          await app.rpc('set_audio_device', chosen);
        });
      }
      await app.rpc('set_audio_device', chosen);

      const st = await app.rpc('state');
      expect(st.settings.audio_device).toBe(chosen);

      await new Promise((r) => setTimeout(r, 900));
      await app.stop({ keepHome: true });

      const restarted = await startPrisma({ prismaHome: home });
      try {
        const st2 = await restarted.rpc('state');
        expect(st2.settings.audio_device).toBe(chosen);
        const disk = readStateJson(home);
        expect(disk.settings.audio_device).toBe(chosen);
      } finally {
        await restarted.stop({ keepHome: false });
      }
    } catch (err) {
      await app.stop({ keepHome: false });
      throw err;
    }
  });

  test('E2E-F3-T1-03: Live audio visualizer (audio-visualizer) & music reactive scenes', async ({
    prismaApp,
    guardedPage,
  }) => {
    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    const viz = guardedPage.locator('[data-testid="audio-visualizer"]');
    await expect(viz).toBeVisible();
    const box = await viz.boundingBox();
    expect(box.width).toBeGreaterThan(0);
    expect(box.height).toBeGreaterThan(0);

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const st = await prismaApp.rpc('state');

    for (const scId of ['party', 'club']) {
      await prismaApp.rpc('set_scene', scId);
      const frames = await ws.collectFrames(3);
      for (const f of frames) {
        expect(f.bands.length).toBe(16);
        expect(typeof f.beat).toBe('boolean');
        expect(f.fps).toBeGreaterThan(0);
        for (const dev of st.devices) {
          expect(f.devices[dev.key].length).toBe(dev.leds * 6);
        }
      }
    }
  });

  test('E2E-F3-T1-04: gpu_status, WS gpu / gpu_temp telemetry & GPU effect rendering', async ({ prismaApp }) => {
    const gpu = await prismaApp.rpc('gpu_status');
    const st = await prismaApp.rpc('state');

    expect(typeof gpu.available).toBe('boolean');
    expect(typeof gpu.util).toBe('number');
    expect(gpu.temp_c === null || typeof gpu.temp_c === 'number').toBe(true);
    expect(typeof gpu.source).toBe('string');
    expect(st.gpu).toBeTruthy();

    const cpuDefaults = await prismaApp.rpc('effect_defaults', 'cpu');
    const params = { ...(cpuDefaults || {}), metric: 'gpu' };
    await prismaApp.rpc('save_scene', {
      id: 'gpu_metric_test',
      name: 'GPU Metric',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        {
          id: 'l0',
          target: { type: 'all' },
          effect: 'cpu',
          params,
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: true,
        },
      ],
    });
    await prismaApp.rpc('set_scene', 'gpu_metric_test');

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const frames = await ws.collectFrames(5);
    for (const f of frames) {
      expect(typeof f.gpu).toBe('number');
      expect(Number.isFinite(f.gpu)).toBe(true);
      expect(f.gpu).toBeGreaterThanOrEqual(0);
      expect(f.gpu).toBeLessThanOrEqual(100);
      expect(f.gpu_temp === null || Number.isFinite(f.gpu_temp)).toBe(true);
      expect(f.fps).toBeGreaterThan(0);
      for (const dev of st.devices) {
        expect(f.devices[dev.key].length).toBe(dev.leds * 6);
      }
    }
  });

  test('E2E-F3-T1-05: media_status, WS media telemetry & now_playing effect', async ({ prismaApp }) => {
    const media = await prismaApp.rpc('media_status');
    const st = await prismaApp.rpc('state');
    expect(typeof media.available).toBe('boolean');
    expect(typeof media.title).toBe('string');
    expect(typeof media.artist).toBe('string');
    expect(typeof media.status).toBe('string');
    expect(Array.isArray(media.colors)).toBe(true);
    for (const c of media.colors) {
      expect(c).toMatch(/^#[0-9a-fA-F]{6}$/);
    }

    expect(st.effects.map((e) => e.id)).toContain('now_playing');
    await prismaApp.rpc('save_scene', {
      id: 'now_playing_test',
      name: 'Now Playing Test',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        {
          id: 'l0',
          target: { type: 'all' },
          effect: 'now_playing',
          params: {},
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: true,
        },
      ],
    });
    await prismaApp.rpc('set_scene', 'now_playing_test');

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const frames = await ws.collectFrames(5);
    for (const f of frames) {
      expect(f.media).toBeTruthy();
      expect(f.fps).toBeGreaterThan(0);
      for (const dev of st.devices) {
        expect(f.devices[dev.key].length).toBe(dev.leds * 6);
      }
    }
  });

  test('E2E-F3-T1-06: "media" palette resolution in palette-driven effects', async ({ prismaApp, guardedPage }) => {
    const st = await prismaApp.rpc('state');
    expect(Object.keys(st.palettes)).toContain('media');

    for (const eid of ['gradient', 'wave']) {
      const saved = await prismaApp.rpc('save_scene', {
        id: `media_pal_${eid}`,
        name: `Media Pal ${eid}`,
        category: 'Eigene',
        desc: '',
        builtin: false,
        layers: [
          {
            id: 'l0',
            target: { type: 'all' },
            effect: eid,
            params: { palette: 'media' },
            span: 'zone',
            blend: 'normal',
            opacity: 1.0,
            enabled: true,
          },
        ],
      });
      expect(saved.layers[0].params.palette).toBe('media');
      await prismaApp.rpc('set_scene', `media_pal_${eid}`);
    }

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const frames = await ws.collectFrames(5);
    for (const f of frames) {
      expect(f.fps).toBeGreaterThan(0);
      for (const dev of st.devices) {
        expect(f.devices[dev.key].length).toBe(dev.leds * 6);
      }
    }

    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    await expect(guardedPage.locator('[data-testid="layer-list"]')).toBeVisible();
  });

  test('E2E-F3-T2-01: Headless / no-NVML GPU fallback invariants', async ({ prismaApp, guardedPage }) => {
    const gpu = await prismaApp.rpc('gpu_status');
    if (!gpu.available) {
      expect(gpu.util).toBe(0.0);
      expect(gpu.temp_c).toBeNull();
      expect(gpu.name === null || gpu.name === '').toBe(true);
      expect(gpu.source.length).toBeGreaterThan(0);
    } else {
      expect(gpu.util).toBeGreaterThanOrEqual(0);
      expect(gpu.util).toBeLessThanOrEqual(100);
      expect(gpu.temp_c === null || (Number.isFinite(gpu.temp_c) && gpu.temp_c > 0)).toBe(true);
    }

    const ws = await prismaApp.connectWs();
    await ws.ready;
    await ws.collectFrames(5);

    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    const bodyText = await guardedPage.locator('#main').innerText();
    expect(bodyText).not.toContain('NaN');
    expect(bodyText).not.toContain('undefined');
  });

  test('E2E-F3-T2-02: Invalid set_audio_device ID & no-audio-hardware fallback', async ({
    prismaApp,
    guardedPage,
  }) => {
    const res = await prismaApp.rawPost(
      '/api/set_audio_device',
      JSON.stringify(['invalid-audio-dev-9999']),
      { 'X-Prisma-Token': prismaApp.token }
    );
    expect(res.status).toBeLessThan(500);

    await prismaApp.rpc('set_scene', 'party');
    const ws = await prismaApp.connectWs();
    await ws.ready;
    const frames = await ws.collectFrames(5);
    for (const f of frames) {
      expect(f.bands.length).toBe(16);
      expect(typeof f.beat).toBe('boolean');
      for (const b of f.bands) {
        expect(Number.isFinite(b)).toBe(true);
        expect(b).toBeGreaterThanOrEqual(0);
      }
    }

    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    await expect(guardedPage.locator('[data-testid="audio-visualizer"]')).toBeVisible();

    await prismaApp.rpc('set_audio_device', null);
  });

  test('E2E-F3-T2-03: Empty SMTC session (media.colors == []) does not break now_playing or media palette', async ({
    prismaApp,
    guardedPage,
  }) => {
    const media = await prismaApp.rpc('media_status');
    expect(Array.isArray(media.colors)).toBe(true);

    await prismaApp.rpc('save_scene', {
      id: 'empty_media_combo',
      name: 'Empty Media Combo',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        {
          id: 'l0',
          target: { type: 'all' },
          effect: 'now_playing',
          params: {},
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: true,
        },
        {
          id: 'l1',
          target: { type: 'all' },
          effect: 'gradient',
          params: { palette: 'media' },
          span: 'zone',
          blend: 'add',
          opacity: 0.5,
          enabled: true,
        },
      ],
    });
    await prismaApp.rpc('set_scene', 'empty_media_combo');

    const st = await prismaApp.rpc('state');
    const ws = await prismaApp.connectWs();
    await ws.ready;
    const frames = await ws.collectFrames(10);
    for (const f of frames) {
      expect(f.fps).toBeGreaterThan(0);
      for (const dev of st.devices) {
        expect(f.devices[dev.key].length).toBe(dev.leds * 6);
      }
    }

    await guardedPage.goto(prismaApp.url);
    const bodyText = await guardedPage.locator('body').innerText();
    expect(bodyText).not.toContain('undefined');
  });

  test('E2E-F3-T2-04: Seeded state.json with stale unplugged audio_device name', async ({ guardedPage }) => {
    const app = await startPrisma({
      seedState: {
        settings: { audio_device: 'Disconnected Headset (999)' },
      },
    });
    try {
      const st = await app.rpc('state');
      expect(st).toBeTruthy();

      const ws = await app.connectWs();
      await ws.ready;
      const f = await ws.nextFrame();
      expect(f.bands.length).toBe(16);

      await guardedPage.goto(app.url);
      let sel = guardedPage.locator('[data-testid="audio-device-select"]');
      for (const nav of ['nav-studio', 'nav-settings']) {
        if (await sel.isVisible().catch(() => false)) break;
        await guardedPage.locator(`[data-testid="${nav}"]`).click();
      }
      await expect(sel).toBeVisible();
    } finally {
      await app.stop();
    }
  });

  test('E2E-F3-T2-05: audio-visualizer resilience across Studio re-renders & navigation', async ({
    prismaApp,
    guardedPage,
  }) => {
    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    const viz = guardedPage.locator('[data-testid="audio-visualizer"]');
    await expect(viz).toBeVisible();

    for (const tab of ['tab-params', 'tab-target', 'tab-paint', 'tab-effect']) {
      await guardedPage.locator(`[data-testid="${tab}"]`).click();
    }

    const slider = guardedPage.locator('[data-testid="layer-opacity-slider"]');
    if (await slider.isVisible().catch(() => false)) {
      const maxAttr = Number((await slider.getAttribute('max')) || '1');
      await slider.fill(maxAttr > 1 ? '50' : '0.5');
      await slider.dispatchEvent('input');
    }

    await guardedPage.locator('[data-testid="nav-scenes"]').click();
    await guardedPage.locator('[data-testid="nav-studio"]').click();

    await expect(viz).toBeVisible();
    const box = await viz.boundingBox();
    expect(box.width).toBeGreaterThan(0);
    expect(box.height).toBeGreaterThan(0);
  });

  test('E2E-F3-T2-06: Extreme audio_gain (0 and 300) with music effects', async ({ prismaApp }) => {
    await prismaApp.rpc('set_scene', 'party');
    const ws = await prismaApp.connectWs();
    await ws.ready;
    const st = await prismaApp.rpc('state');

    for (const gain of [0, 300]) {
      await prismaApp.rpc('set_settings', { audio_gain: gain });
      const frames = await ws.collectFrames(5);
      for (const f of frames) {
        expect(Number.isFinite(f.level)).toBe(true);
        expect(f.level).toBeGreaterThanOrEqual(0);
        expect(f.bands.length).toBe(16);
        for (const b of f.bands) {
          expect(Number.isFinite(b)).toBe(true);
          expect(b).toBeGreaterThanOrEqual(0);
        }
        for (const dev of st.devices) {
          expect(f.devices[dev.key].length).toBe(dev.leds * 6);
        }
      }
    }
  });
});
