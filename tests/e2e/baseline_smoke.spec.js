const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  test,
  expect,
  startPrisma,
  resolvePython,
  readStateJson,
  decodeHexRgb,
} = require('./helpers/prisma');

function hasPsutil() {
  try {
    execFileSync(resolvePython(), ['-c', 'import psutil'], { stdio: 'ignore', timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

test.describe('@baseline v1.1.1 Smoke Tests', () => {
  test('@baseline BL-01: --web --port=0 boot, PRISMA_HOME isolation & clean shutdown', async () => {
    const app = await startPrisma();
    const home = app.prismaHome;
    try {
      expect(app.port).toBeGreaterThan(0);
      expect(app.token.length).toBeGreaterThan(8);
      expect(app.url).toBe(`http://127.0.0.1:${app.port}/?token=${app.token}`);

      const st = await app.rpc('state');
      expect(st).toBeTruthy();
      expect(st.backend.demo).toBe(true);

      // Force a state write so state.json exists inside isolated PRISMA_HOME
      await app.rpc('set_settings', { master: 77 });
      await new Promise((r) => setTimeout(r, 750));

      expect(fs.existsSync(path.join(home, 'prisma.log'))).toBe(true);
      expect(fs.existsSync(path.join(home, 'state.json'))).toBe(true);
      expect(fs.existsSync(path.join(home, 'state.tmp'))).toBe(false);

      const saved = readStateJson(home);
      expect(saved.settings.master).toBe(77);

      await app.stop({ keepHome: true });
      expect(app.exited).toBe(true);
      const afterStop = readStateJson(home);
      expect(afterStop.settings.master).toBe(77);
    } finally {
      await app.stop({ keepHome: false });
    }
  });

  test('@baseline BL-02: HTTP state/frame payloads & Connection:close 403/404 auth guards', async ({ prismaApp }) => {
    const st = await prismaApp.rpc('state');
    expect(Array.isArray(st.devices)).toBe(true);
    expect(Array.isArray(st.scenes)).toBe(true);
    expect(Array.isArray(st.effects)).toBe(true);
    expect(st.scenes.length).toBeGreaterThanOrEqual(37);
    expect(st.effects.length).toBeGreaterThanOrEqual(35);

    const devKeys = st.devices.map((d) => d.key);
    for (const k of ['demo:mb', 'demo:ram', 'demo:mouse', 'demo:dock']) {
      expect(devKeys).toContain(k);
    }

    const frame = await prismaApp.rpc('frame');
    expect(typeof frame.power).toBe('boolean');
    expect(typeof frame.fps).toBe('number');
    expect(frame.devices).toBeTruthy();
    const mb = st.devices.find((d) => d.key === 'demo:mb');
    const mbHex = frame.devices['demo:mb'];
    expect(typeof mbHex).toBe('string');
    expect(mbHex.length).toBe(mb.leds * 6);
    expect(decodeHexRgb(mbHex).length).toBe(mb.leds);

    // Negative auth & unknown route checks using Connection: close
    const noTok = await prismaApp.rawPost('/api/state', '[]', {});
    expect(noTok.status).toBe(403);
    expect(noTok.json()).toEqual({ error: 'forbidden' });

    const badTok = await prismaApp.rawPost('/api/state', '[]', { 'X-Prisma-Token': 'wrong-token' });
    expect(badTok.status).toBe(403);

    const unknown = await prismaApp.rawPost('/api/nonexistent_method', '[]', {
      'X-Prisma-Token': prismaApp.token,
    });
    expect(unknown.status).toBe(404);
    expect(unknown.json()).toEqual({ error: 'unknown' });

    // Confirm subsequent RPC succeeds cleanly without keep-alive desync
    const st2 = await prismaApp.rpc('state');
    expect(st2.version).toBe(st.version);
  });

  test('@baseline BL-03: UI 5-tab navigation, power toggle, master slider & zero console/page errors', async ({
    prismaApp,
    guardedPage,
  }) => {
    const psutilAvailable = hasPsutil();
    if (!psutilAvailable) {
      // System Python fallback before M1 .venv completes lacks psutil for /api/conflicts
      guardedPage.errorGuard.optOut();
    }

    await guardedPage.goto(prismaApp.url);
    await expect(guardedPage.locator('#status .txt')).toBeVisible();

    for (const tab of ['scenes', 'studio', 'devices', 'schedule', 'settings']) {
      const btn = guardedPage.locator(`#nav button[data-go="${tab}"]`);
      await btn.click();
      await expect(btn).toHaveClass(/\bon\b/);
      await expect(guardedPage.locator('#main')).toBeVisible();
    }

    // Power toggle
    const pwBtn = guardedPage.locator('#pw');
    await expect(pwBtn).toHaveClass(/\bon\b/);
    await pwBtn.click();
    await expect(guardedPage.locator('body')).toHaveClass(/\boff\b/);
    let st = await prismaApp.rpc('state');
    expect(st.settings.power).toBe(false);

    await pwBtn.click();
    await expect(guardedPage.locator('body')).not.toHaveClass(/\boff\b/);
    st = await prismaApp.rpc('state');
    expect(st.settings.power).toBe(true);

    // Master brightness slider
    const slider = guardedPage.locator('#masterR');
    await slider.fill('40');
    await slider.dispatchEvent('input');
    await slider.dispatchEvent('change');
    await expect(guardedPage.locator('#mval')).toHaveText('40%');
    await expect
      .poll(async () => (await prismaApp.rpc('state')).settings.master, { timeout: 3000 })
      .toBe(40);

    if (!psutilAvailable) {
      const errs = guardedPage.errorGuard.getErrors();
      expect(errs.pageErrors).toEqual([]);
      const nonConflictsServerErrs = errs.serverErrors.filter((e) => !e.includes('/api/conflicts'));
      expect(nonConflictsServerErrs).toEqual([]);
    }
  });

  test('@baseline BL-04: Scene switching & Studio layer/effect live rig rendering', async ({
    prismaApp,
    guardedPage,
  }) => {
    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('#nav button[data-go="scenes"]').click();

    const auroraCard = guardedPage.locator('.scene[data-scene="aurora"]');
    await expect(auroraCard).toBeVisible();
    await auroraCard.click();
    await expect(auroraCard).toHaveClass(/\bon\b/);
    await expect
      .poll(async () => (await prismaApp.rpc('state')).settings.active_scene, { timeout: 3000 })
      .toBe('aurora');

    // Open Studio and verify layers, effects, FPS label, and live rig canvas
    await guardedPage.locator('#nav button[data-go="studio"]').click();
    await expect(guardedPage.locator('.layer-list .layer[data-layer]').first()).toBeVisible();
    await expect(guardedPage.locator('#fpsLbl')).toBeVisible();
    await expect(guardedPage.locator('button[data-tab="effect"]')).toBeVisible();
    await expect(guardedPage.locator('button.fx[data-fx]').first()).toBeVisible();

    const viz = guardedPage.locator('canvas[data-viz]').first();
    await expect(viz).toBeVisible();
    const box = await viz.boundingBox();
    expect(box).not.toBeNull();
    expect(box.width).toBeGreaterThan(0);
    expect(box.height).toBeGreaterThan(0);
  });
});
