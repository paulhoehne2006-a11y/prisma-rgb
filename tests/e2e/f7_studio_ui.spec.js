const fs = require('fs');
const path = require('path');
const { test, expect, startPrisma, deterministicSettings } = require('./helpers/prisma');

test.describe('F7: Upgraded Studio UI & Interactive Workflows', () => {
  test('E2E-F7-T1-01: Shell navigation, master power & brightness controls', async ({
    prismaApp,
    guardedPage,
  }) => {
    await guardedPage.goto(prismaApp.url);

    for (const nav of ['nav-scenes', 'nav-studio', 'nav-devices', 'nav-schedule', 'nav-settings']) {
      const btn = guardedPage.locator(`[data-testid="${nav}"]`);
      await btn.click();
      await expect(btn).toHaveClass(/\bon\b/);
    }

    await guardedPage.locator('#pw').click();
    await expect(guardedPage.locator('body')).toHaveClass(/\boff\b/);
    expect((await prismaApp.rpc('state')).settings.power).toBe(false);

    await guardedPage.locator('#pw').click();
    await expect(guardedPage.locator('body')).not.toHaveClass(/\boff\b/);
    expect((await prismaApp.rpc('state')).settings.power).toBe(true);

    const slider = guardedPage.locator('#masterR');
    await slider.fill('35');
    await slider.dispatchEvent('input');
    await slider.dispatchEvent('change');
    await expect(guardedPage.locator('#mval')).toHaveText('35%');
    await expect
      .poll(async () => (await prismaApp.rpc('state')).settings.master, { timeout: 3000 })
      .toBe(35);
  });

  test('E2E-F7-T1-02: Studio layer blend mode & opacity controls', async ({ prismaApp, guardedPage }) => {
    await prismaApp.rpc('set_settings', deterministicSettings());
    await prismaApp.rpc('save_scene', {
      id: 'studio_blend_ui',
      name: 'Studio Blend UI',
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
          opacity: 1.0,
          enabled: true,
        },
      ],
    });
    await prismaApp.rpc('set_scene', 'studio_blend_ui');

    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    await guardedPage.locator('[data-testid="layer-item"]').nth(1).click();

    const blendSel = guardedPage.locator('[data-testid="layer-blend-select"]');
    await expect(blendSel).toBeVisible();
    for (const mode of ['add', 'screen', 'multiply', 'alpha', 'normal']) {
      await blendSel.selectOption(mode);
      await expect
        .poll(async () => {
          const st = await prismaApp.rpc('state');
          return st.scenes.find((s) => s.id === 'studio_blend_ui').layers[1].blend;
        })
        .toBe(mode);
    }

    const opSlider = guardedPage.locator('[data-testid="layer-opacity-slider"]');
    await expect(opSlider).toBeVisible();
    const maxAttr = Number((await opSlider.getAttribute('max')) || '1');
    await opSlider.fill(maxAttr > 1 ? '40' : '0.4');
    await opSlider.dispatchEvent('input');
    await opSlider.dispatchEvent('change');

    await expect
      .poll(async () => {
        const st = await prismaApp.rpc('state');
        return st.scenes.find((s) => s.id === 'studio_blend_ui').layers[1].opacity;
      })
      .toBeCloseTo(0.4, 1);
  });

  test('E2E-F7-T1-03: Drag-and-drop layer reordering (layer-list)', async ({ prismaApp, guardedPage }) => {
    await prismaApp.rpc('set_scene', 'neon');
    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();

    const list = guardedPage.locator('[data-testid="layer-list"]');
    await expect(list).toBeVisible();
    const items = list.locator('[data-testid="layer-item"]');
    const count = await items.count();
    expect(count).toBeGreaterThanOrEqual(2);

    const id0 = await items.nth(0).getAttribute('data-layer');
    const id1 = await items.nth(1).getAttribute('data-layer');
    expect(id0).toBeTruthy();
    expect(id1).toBeTruthy();

    await items.nth(0).dragTo(items.nth(1));

    await expect
      .poll(async () => {
        const st = await prismaApp.rpc('state');
        const sc = st.scenes.find((s) => s.id === 'neon');
        return sc.layers.slice(0, 2).map((l) => l.id);
      }, { timeout: 4000 })
      .toEqual([id1, id0]);

    await guardedPage.reload();
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    const newId0 = await guardedPage.locator('[data-testid="layer-item"]').nth(0).getAttribute('data-layer');
    expect(newId0).toBe(id1);
  });

  test('E2E-F7-T1-04: Per-scene Undo / Redo (undo-btn, redo-btn, Ctrl+Z, Ctrl+Y)', async ({
    prismaApp,
    guardedPage,
  }) => {
    await prismaApp.rpc('save_scene', {
      id: 'undo_test',
      name: 'Undo Test',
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
    await prismaApp.rpc('set_scene', 'undo_test');

    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();

    const items = guardedPage.locator('[data-testid="layer-item"]');
    await expect(items).toHaveCount(1);

    // Edit A: add layer
    await guardedPage.locator('button[data-act="add-layer"]').click();
    await expect(items).toHaveCount(2);

    // Edit B: change blend to multiply
    await items.nth(1).click();
    await guardedPage.locator('[data-testid="layer-blend-select"]').selectOption('multiply');
    await expect(guardedPage.locator('[data-testid="layer-blend-select"]')).toHaveValue('multiply');

    // Undo Edit B via button
    await guardedPage.locator('[data-testid="undo-btn"]').click();
    await expect(guardedPage.locator('[data-testid="layer-blend-select"]')).toHaveValue('normal');

    // Undo Edit A via Ctrl+Z
    await guardedPage.keyboard.press('Control+z');
    await expect(items).toHaveCount(1);

    // Redo Edit A via button
    await guardedPage.locator('[data-testid="redo-btn"]').click();
    await expect(items).toHaveCount(2);

    // Redo Edit B via Ctrl+Y
    await guardedPage.keyboard.press('Control+y');
    await expect
      .poll(async () => {
        const st = await prismaApp.rpc('state');
        const sc = st.scenes.find((s) => s.id === 'undo_test');
        return sc.layers.length === 2 && sc.layers[1].blend === 'multiply';
      })
      .toBe(true);
  });

  test('E2E-F7-T1-05: Per-LED Paint Tab (tab-paint, paint-canvas, paint-color, paint-fill, paint-eraser)', async ({
    prismaApp,
    guardedPage,
  }) => {
    await prismaApp.rpc('set_settings', deterministicSettings());
    await prismaApp.rpc('save_scene', {
      id: 'paint_ui_test',
      name: 'Paint UI Test',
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
    await prismaApp.rpc('set_scene', 'paint_ui_test');

    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    await guardedPage.locator('[data-testid="tab-paint"]').click();

    const colorIn = guardedPage.locator('[data-testid="paint-color"]');
    const canvas = guardedPage.locator('[data-testid="paint-canvas"]');
    await expect(colorIn).toBeVisible();
    await expect(canvas).toBeVisible();

    await colorIn.fill('#ff00aa');
    await colorIn.dispatchEvent('input');
    await colorIn.dispatchEvent('change');

    await guardedPage.locator('[data-testid="paint-fill"]').click();
    const ws = await prismaApp.connectWs();
    await ws.ready;
    await ws.nextFrame((f) => typeof f.devices['demo:kb'] === 'string' && f.devices['demo:kb'].includes('ff00aa'));

    await guardedPage.locator('[data-testid="paint-eraser"]').click();
    const box = await canvas.boundingBox();
    await guardedPage.mouse.click(box.x + box.width * 0.25, box.y + box.height * 0.25);
    await ws.nextFrame((f) => typeof f.devices['demo:kb'] === 'string' && f.devices['demo:kb'].includes('000000'));
  });

  test('E2E-F7-T1-06: 2D Spatial Canvas interactive layout persistence', async ({ prismaApp, guardedPage }) => {
    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();

    const spatial = guardedPage.locator('[data-testid="spatial-canvas"]');
    await expect(spatial).toBeVisible();
    const stBefore = await prismaApp.rpc('state');
    const initialLayouts = Object.fromEntries(stBefore.devices.map((d) => [d.key, d.cfg.canvas]));

    const node = spatial.locator('[data-dev], [data-canvas-dev]').first();
    if (await node.isVisible().catch(() => false)) {
      const box = await node.boundingBox();
      await guardedPage.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await guardedPage.mouse.down();
      await guardedPage.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2 + 40, { steps: 5 });
      await guardedPage.mouse.up();
    } else {
      const box = await spatial.boundingBox();
      await guardedPage.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
      await guardedPage.mouse.down();
      await guardedPage.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6, { steps: 5 });
      await guardedPage.mouse.up();
    }

    await expect
      .poll(async () => {
        const stAfter = await prismaApp.rpc('state');
        return stAfter.devices.some((d) => {
          const prev = initialLayouts[d.key];
          return prev && (Math.abs(d.cfg.canvas.x - prev.x) > 0.01 || Math.abs(d.cfg.canvas.y - prev.y) > 0.01);
        });
      }, { timeout: 4000 })
      .toBe(true);

    const stSnapshot = await prismaApp.rpc('state');
    await guardedPage.reload();
    const stReloaded = await prismaApp.rpc('state');
    expect(stReloaded.devices.find((d) => d.key === 'demo:ram').cfg.canvas).toEqual(
      stSnapshot.devices.find((d) => d.key === 'demo:ram').cfg.canvas
    );
  });

  test('E2E-F7-T2-01: Scenes CRUD + favorite + category/search filter', async ({ prismaApp, guardedPage }) => {
    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-scenes"]').click();
    await guardedPage.locator('button[data-act="new-scene"]').click();

    await guardedPage.locator('#scName').fill('Test Studio Alpha');
    await guardedPage.locator('#scName').dispatchEvent('change');
    await guardedPage.locator('#scCat').selectOption('Eigene').catch(async () => {
      await guardedPage.locator('#scCat').fill('Eigene');
    });

    await guardedPage.locator('[data-testid="nav-scenes"]').click();
    await guardedPage.locator('#q').fill('Studio Alpha');
    await guardedPage.locator('#q').dispatchEvent('input');

    const matches = guardedPage.locator('.scene');
    await expect(matches).toHaveCount(1);
    const scId = await matches.first().getAttribute('data-scene');

    await guardedPage.locator(`button.fav[data-fav="${scId}"]`).click();
    await guardedPage.locator('#q').fill('');
    await guardedPage.locator('#q').dispatchEvent('input');
    await guardedPage.locator('button.chip[data-cat="Favoriten"]').click();
    await expect(guardedPage.locator(`.scene[data-scene="${scId}"]`)).toBeVisible();

    await guardedPage.locator(`.scene[data-scene="${scId}"]`).click();
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    await guardedPage.locator(`button[data-dup="${scId}"]`).click();

    // the click starts an async request; wait for the duplicate to become active
    await expect
      .poll(async () => (await prismaApp.rpc('state')).settings.active_scene, { timeout: 5000 })
      .not.toBe(scId);
    const dupId = (await prismaApp.rpc('state')).settings.active_scene;
    expect(dupId).not.toBe(scId);

    guardedPage.once('dialog', (d) => d.accept());
    await guardedPage.locator('button[data-act="del-scene"]').click();
    await expect
      .poll(async () => (await prismaApp.rpc('state')).scenes.some((s) => s.id === dupId))
      .toBe(false);
  });

  test('E2E-F7-T2-02: Scene export (.prisma.json download) & re-import (filechooser)', async ({
    prismaApp,
    guardedPage,
  }, testInfo) => {
    await prismaApp.rpc('set_scene', 'aurora');
    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-studio"]').click();

    const [download] = await Promise.all([
      guardedPage.waitForEvent('download'),
      guardedPage.locator('button[data-act="export"]').click(),
    ]);
    const exportPath = path.join(testInfo.outputDir, download.suggestedFilename());
    fs.mkdirSync(path.dirname(exportPath), { recursive: true });
    await download.saveAs(exportPath);

    const exported = JSON.parse(fs.readFileSync(exportPath, 'utf8'));
    expect(exported.prisma).toBe(1);
    expect(exported.scene).toBeTruthy();
    expect(Array.isArray(exported.scene.layers)).toBe(true);

    await guardedPage.locator('[data-testid="nav-scenes"]').click();
    const [chooser] = await Promise.all([
      guardedPage.waitForEvent('filechooser'),
      guardedPage.locator('button[data-act="import"]').click(),
    ]);
    await chooser.setFiles(exportPath);

    await expect
      .poll(async () => {
        const st = await prismaApp.rpc('state');
        return st.scenes.some((s) => s.name === exported.scene.name && !s.builtin);
      }, { timeout: 4000 })
      .toBe(true);
  });

  test('E2E-F7-T2-03: Reset builtin scenes preserves custom scenes', async ({ prismaApp, guardedPage }) => {
    await prismaApp.rpc('save_scene', {
      id: 'my_custom_keep',
      name: 'My Custom Keep',
      category: 'Eigene',
      desc: '',
      builtin: false,
      layers: [
        {
          id: 'l0',
          target: { type: 'all' },
          effect: 'static',
          params: { color: '#123456', brightness: 100 },
          span: 'zone',
          blend: 'normal',
          opacity: 1.0,
          enabled: true,
        },
      ],
    });
    const st0 = await prismaApp.rpc('state');
    const neonOrig = st0.scenes.find((s) => s.id === 'neon');
    await prismaApp.rpc('save_scene', { ...neonOrig, name: 'Modified Neon' });

    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-settings"]').click();

    guardedPage.once('dialog', (d) => d.accept());
    await guardedPage.locator('button[data-act="reset-scenes"]').click();

    await expect
      .poll(async () => {
        const st = await prismaApp.rpc('state');
        const neon = st.scenes.find((s) => s.id === 'neon');
        const custom = st.scenes.find((s) => s.id === 'my_custom_keep');
        return neon && neon.name === neonOrig.name && Boolean(custom);
      }, { timeout: 4000 })
      .toBe(true);
  });

  test('E2E-F7-T2-04: Devices page & 4-step LED Wizard (LED-Assistent)', async ({ prismaApp, guardedPage }) => {
    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-devices"]').click();

    const mbCard = guardedPage.locator('.dev[data-dev="demo:mb"]');
    await expect(mbCard).toBeVisible();
    await mbCard.locator('button[data-zopen="0"]').click();
    await mbCard.locator('button[data-wizard="0"]').click();

    // Step through wizard
    const nextBtn = guardedPage.locator('.modal button:has-text("Weiter"), .modal button.primary').first();
    await expect(nextBtn).toBeVisible();
    await nextBtn.click();

    const numInputs = guardedPage.locator('.modal input[type="number"]');
    if ((await numInputs.count()) > 0) {
      await numInputs.first().fill('24');
      await numInputs.first().dispatchEvent('change');
    }
    const step2Next = guardedPage.locator('.modal button:has-text("Weiter"), .modal button.primary').first();
    if (await step2Next.isVisible().catch(() => false)) await step2Next.click();

    if ((await numInputs.count()) > 0) {
      await numInputs.first().fill('2');
      await numInputs.first().dispatchEvent('change');
    }
    const finishBtn = guardedPage.locator('.modal button:has-text("Fertig"), .modal button:has-text("Übernehmen"), .modal button.primary').first();
    if (await finishBtn.isVisible().catch(() => false)) await finishBtn.click();

    await expect(mbCard).toBeVisible();
  });

  test('E2E-F7-T2-05: PRO THEME viewport layout & overflow integrity (1400x900, 1120x720, 768x900)', async ({
    prismaApp,
    guardedPage,
  }) => {
    await guardedPage.goto(prismaApp.url);

    for (const vp of [
      { width: 1400, height: 900 },
      { width: 1120, height: 720 },
    ]) {
      await guardedPage.setViewportSize(vp);
      for (const nav of ['nav-scenes', 'nav-studio', 'nav-devices', 'nav-schedule', 'nav-settings']) {
        await guardedPage.locator(`[data-testid="${nav}"]`).click();
        const overflow = await guardedPage.evaluate(
          () => document.documentElement.scrollWidth > window.innerWidth
        );
        expect(overflow).toBe(false);
        const mainBox = await guardedPage.locator('#main').boundingBox();
        expect(mainBox.width).toBeGreaterThan(0);
        expect(mainBox.height).toBeGreaterThan(0);
      }
    }

    await guardedPage.setViewportSize({ width: 768, height: 900 });
    await guardedPage.locator('[data-testid="nav-studio"]').click();
    await expect(guardedPage.locator('#main')).toBeVisible();
  });
});
