const { test, expect, startPrisma, buildV111SeedState, readStateJson } = require('./helpers/prisma');

function currentLocalHHMM() {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

test.describe('F4: Smart Automation & Hotkeys', () => {
  test('E2E-F4-T1-01: automation_status, set_automation, nav-schedule UI & persistence', async ({
    guardedPage,
  }) => {
    const app = await startPrisma();
    const home = app.prismaHome;
    try {
      const status = await app.rpc('automation_status');
      expect(typeof status.enabled).toBe('boolean');
      expect(status.active_app === null || typeof status.active_app === 'string').toBe(true);
      expect(typeof status.locked).toBe('boolean');
      expect(typeof status.idle_s).toBe('number');
      expect(Number.isFinite(status.idle_s)).toBe(true);
      expect(status.idle_s).toBeGreaterThanOrEqual(0);

      await guardedPage.goto(app.url);
      await guardedPage.locator('[data-testid="nav-schedule"]').click();
      await expect(guardedPage.locator('[data-testid="automation-add-app"]')).toBeVisible();
      await expect(guardedPage.locator('[data-testid="automation-lock-select"]')).toBeVisible();
      await expect(guardedPage.locator('[data-testid="automation-hotkey-input"]')).toBeVisible();

      await app.rpc('set_automation', {
        enabled: true,
        idle_minutes: 10,
        idle_action: 'dim',
        idle_dim: 25,
        lock_action: 'off',
      });

      await new Promise((r) => setTimeout(r, 900));
      await app.stop({ keepHome: true });

      const restarted = await startPrisma({ prismaHome: home });
      try {
        const st2 = await restarted.rpc('state');
        expect(st2.settings.automation.enabled).toBe(true);
        expect(st2.settings.automation.idle_minutes).toBe(10);
        expect(st2.settings.automation.idle_action).toBe('dim');
        expect(st2.settings.automation.idle_dim).toBe(25);
        expect(st2.settings.automation.lock_action).toBe('off');

        const disk = readStateJson(home);
        expect(disk.settings.automation.idle_action).toBe('dim');
      } finally {
        await restarted.stop({ keepHome: false });
      }
    } catch (err) {
      await app.stop({ keepHome: false });
      throw err;
    }
  });

  test('E2E-F4-T1-02: Time-of-day schedule (set_schedule) trigger & persistence', async ({ guardedPage }) => {
    const app = await startPrisma();
    const home = app.prismaHome;
    try {
      await app.rpc('set_scene', 'neon');
      const hhmm = currentLocalHHMM();
      await app.rpc('set_schedule', [
        {
          enabled: true,
          time: hhmm,
          days: [0, 1, 2, 3, 4, 5, 6],
          action: 'scene',
          scene: 'aurora',
          value: 100,
        },
      ]);

      const ws = await app.connectWs();
      await ws.ready;
      const switched = await ws.nextFrame((f) => f.scene === 'aurora', 7000);
      expect(switched.scene).toBe('aurora');

      const st = await app.rpc('state');
      expect(st.settings.active_scene).toBe('aurora');

      await guardedPage.goto(app.url);
      await guardedPage.locator('[data-testid="nav-schedule"]').click();
      await expect(guardedPage.locator('.sched-item').first()).toBeVisible();

      await new Promise((r) => setTimeout(r, 900));
      await app.stop({ keepHome: true });

      const restarted = await startPrisma({ prismaHome: home });
      try {
        const st2 = await restarted.rpc('state');
        expect(st2.schedule.length).toBe(1);
        expect(st2.schedule[0].scene).toBe('aurora');
        const disk = readStateJson(home);
        expect(disk.schedule[0].time).toBe(hhmm);
      } finally {
        await restarted.stop({ keepHome: false });
      }
    } catch (err) {
      await app.stop({ keepHome: false });
      throw err;
    }
  });

  test('E2E-F4-T1-03: Hotkey registration & programmatic trigger_hotkey execution', async ({
    prismaApp,
    guardedPage,
  }) => {
    await prismaApp.rpc('set_scene', 'neon');
    await prismaApp.rpc('set_power', true);
    await prismaApp.rpc('set_automation', {
      enabled: true,
      hotkeys: [
        { id: 'hk_scene', combo: 'Ctrl+Alt+F9', action: 'scene', scene: 'aurora', enabled: true },
        { id: 'hk_power', combo: 'Ctrl+Alt+F10', action: 'power_toggle', enabled: true },
      ],
    });

    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-schedule"]').click();
    await expect(guardedPage.locator('[data-testid="automation-hotkey-input"]')).toBeVisible();

    const ws = await prismaApp.connectWs();
    await ws.ready;

    await prismaApp.rpc('trigger_hotkey', 'hk_scene');
    const fScene = await ws.nextFrame((f) => f.scene === 'aurora');
    expect(fScene.scene).toBe('aurora');
    expect((await prismaApp.rpc('state')).settings.active_scene).toBe('aurora');

    await prismaApp.rpc('trigger_hotkey', 'hk_power');
    const fOff = await ws.nextFrame((f) => f.power === false);
    expect(fOff.power).toBe(false);

    await prismaApp.rpc('trigger_hotkey', 'hk_power');
    const fOn = await ws.nextFrame((f) => f.power === true);
    expect(fOn.power).toBe(true);
  });

  test('E2E-F4-T1-04: App/process rules via automation-add-app & persistence', async ({ guardedPage }) => {
    const app = await startPrisma();
    const home = app.prismaHome;
    try {
      await guardedPage.goto(app.url);
      await guardedPage.locator('[data-testid="nav-schedule"]').click();

      const procInput = guardedPage.locator('[data-testid="automation-app-process"], input[placeholder*="exe" i], input[data-app-proc]').first();
      if (await procInput.isVisible().catch(() => false)) {
        await procInput.fill('cyberpunk2077.exe');
      }
      await guardedPage.locator('[data-testid="automation-add-app"]').click();

      // Ensure rule exists via UI or commit process name if newly added row holds input
      const rowInput = guardedPage.locator('input[data-app-proc], input[placeholder*="exe" i]').last();
      if (await rowInput.isVisible().catch(() => false)) {
        await rowInput.fill('cyberpunk2077.exe');
        await rowInput.dispatchEvent('change');
      }

      await expect
        .poll(async () => (await app.rpc('state')).settings.automation.app_rules.length, { timeout: 3000 })
        .toBeGreaterThan(0);

      const autoStat = await app.rpc('automation_status');
      expect(autoStat.active_app === null || typeof autoStat.active_app === 'string').toBe(true);

      await new Promise((r) => setTimeout(r, 900));
      await app.stop({ keepHome: true });

      const restarted = await startPrisma({ prismaHome: home });
      try {
        const st2 = await restarted.rpc('state');
        expect(st2.settings.automation.app_rules.length).toBeGreaterThan(0);
        const disk = readStateJson(home);
        expect(disk.settings.automation.app_rules.length).toBeGreaterThan(0);
      } finally {
        await restarted.stop({ keepHome: false });
      }
    } catch (err) {
      await app.stop({ keepHome: false });
      throw err;
    }
  });

  test('E2E-F4-T1-05: Lock-screen behavior (lock_action) via automation-lock-select', async ({
    prismaApp,
    guardedPage,
  }) => {
    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-schedule"]').click();

    const lockSel = guardedPage.locator('[data-testid="automation-lock-select"]');
    await expect(lockSel).toBeVisible();
    await lockSel.selectOption('off');
    await expect
      .poll(async () => (await prismaApp.rpc('state')).settings.automation.lock_action, { timeout: 3000 })
      .toBe('off');

    await lockSel.selectOption('scene');
    await prismaApp.rpc('set_automation', { lock_action: 'scene', lock_scene: 'night' });
    await guardedPage.reload();
    await guardedPage.locator('[data-testid="nav-schedule"]').click();
    await expect(guardedPage.locator('[data-testid="automation-lock-select"]')).toHaveValue('scene');

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const f = await ws.nextFrame();
    expect(typeof f.locked).toBe('boolean');
  });

  test('E2E-F4-T1-06: Idle timeout settings & idle_s telemetry', async ({ guardedPage }) => {
    const app = await startPrisma();
    const home = app.prismaHome;
    try {
      await app.rpc('set_automation', {
        enabled: true,
        idle_minutes: 15,
        idle_action: 'scene',
        idle_dim: 20,
        idle_scene: 'night',
      });

      const autoStat = await app.rpc('automation_status');
      expect(typeof autoStat.idle_s).toBe('number');
      expect(Number.isFinite(autoStat.idle_s)).toBe(true);
      expect(autoStat.idle_s).toBeGreaterThanOrEqual(0);

      await guardedPage.goto(app.url);
      await guardedPage.locator('[data-testid="nav-schedule"]').click();
      await expect(guardedPage.locator('[data-testid="automation-lock-select"]')).toBeVisible();

      await new Promise((r) => setTimeout(r, 900));
      await app.stop({ keepHome: true });

      const restarted = await startPrisma({ prismaHome: home });
      try {
        const st2 = await restarted.rpc('state');
        expect(st2.settings.automation.idle_minutes).toBe(15);
        expect(st2.settings.automation.idle_action).toBe('scene');
        expect(st2.settings.automation.idle_dim).toBe(20);
        expect(st2.settings.automation.idle_scene).toBe('night');
      } finally {
        await restarted.stop({ keepHome: false });
      }
    } catch (err) {
      await app.stop({ keepHome: false });
      throw err;
    }
  });

  test('E2E-F4-T2-01: Disabled & nonexistent hotkey ID via trigger_hotkey', async ({ prismaApp }) => {
    await prismaApp.rpc('set_scene', 'neon');
    await prismaApp.rpc('set_power', true);
    await prismaApp.rpc('set_automation', {
      enabled: true,
      hotkeys: [{ id: 'hk_off', combo: 'Ctrl+Alt+F8', action: 'scene', scene: 'aurora', enabled: false }],
    });

    await prismaApp.rpc('trigger_hotkey', 'hk_off');
    const resUnknown = await prismaApp.rawPost(
      '/api/trigger_hotkey',
      JSON.stringify(['nonexistent_hk_id']),
      { 'X-Prisma-Token': prismaApp.token }
    );
    expect(resUnknown.status).toBeLessThan(500);

    const st = await prismaApp.rpc('state');
    expect(st.settings.active_scene).toBe('neon');
    expect(st.settings.power).toBe(true);
  });

  test('E2E-F4-T2-02: Disabled automation & disabled schedule entry', async ({ prismaApp }) => {
    await prismaApp.rpc('set_scene', 'neon');
    await prismaApp.rpc('set_power', true);
    await prismaApp.rpc('set_automation', {
      enabled: false,
      idle_minutes: 1,
      idle_action: 'off',
      lock_action: 'off',
    });
    await prismaApp.rpc('set_schedule', [
      {
        enabled: false,
        time: currentLocalHHMM(),
        days: [0, 1, 2, 3, 4, 5, 6],
        action: 'scene',
        scene: 'aurora',
        value: 100,
      },
    ]);

    await new Promise((r) => setTimeout(r, 2500));
    const st = await prismaApp.rpc('state');
    expect(st.settings.active_scene).toBe('neon');
    expect(st.settings.power).toBe(true);
  });

  test('E2E-F4-T2-03: Automation rules referencing nonexistent/deleted scene ID', async ({ prismaApp }) => {
    await prismaApp.rpc('set_scene', 'neon');
    await prismaApp.rpc('set_automation', {
      enabled: true,
      lock_scene: 'ghost_scene',
      idle_scene: 'ghost_scene',
      hotkeys: [{ id: 'hk_ghost', combo: 'Ctrl+Alt+F7', action: 'scene', scene: 'ghost_scene', enabled: true }],
    });

    const res = await prismaApp.rawPost(
      '/api/trigger_hotkey',
      JSON.stringify(['hk_ghost']),
      { 'X-Prisma-Token': prismaApp.token }
    );
    expect(res.status).toBeLessThan(500);

    const st = await prismaApp.rpc('state');
    expect(st.settings.active_scene).toBe('neon');

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const f = await ws.nextFrame();
    expect(f.fps).toBeGreaterThan(0);
  });

  test('E2E-F4-T2-04: Boundary idle_minutes (0, -5) & idle_dim (-10, 200)', async ({ prismaApp }) => {
    await prismaApp.rpc('set_automation', {
      enabled: true,
      idle_minutes: 0,
      idle_action: 'dim',
      idle_dim: -10,
    });
    await new Promise((r) => setTimeout(r, 1200));

    await prismaApp.rpc('set_automation', {
      idle_minutes: -5,
      idle_dim: 200,
    });
    await new Promise((r) => setTimeout(r, 1200));

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const f = await ws.nextFrame();
    expect(f.master).toBeGreaterThanOrEqual(0);
    expect(f.master).toBeLessThanOrEqual(100);
    const status = await prismaApp.rpc('automation_status');
    expect(typeof status.enabled).toBe('boolean');
  });

  test('E2E-F4-T2-05: Malformed schedule time ("99:99") & empty app_rules / duplicate hotkey combos', async ({
    prismaApp,
    guardedPage,
  }) => {
    await prismaApp.rpc('set_scene', 'aurora');
    await prismaApp.rpc('set_schedule', [
      { enabled: true, time: '99:99', days: [], action: 'scene', scene: 'neon', value: 100 },
    ]);
    await prismaApp.rpc('set_automation', {
      enabled: true,
      app_rules: [{ process: '', scene: 'neon', enabled: true }],
      hotkeys: [
        { id: 'h1', combo: 'Ctrl+Alt+1', action: 'scene', scene: 'neon', enabled: true },
        { id: 'h2', combo: 'Ctrl+Alt+1', action: 'scene', scene: 'aurora', enabled: true },
      ],
    });

    await guardedPage.goto(prismaApp.url);
    await guardedPage.locator('[data-testid="nav-schedule"]').click();
    await new Promise((r) => setTimeout(r, 1500));

    // Empty process "" must NOT wildcard-match active process and switch away from aurora
    const st = await prismaApp.rpc('state');
    expect(st.settings.active_scene).toBe('aurora');

    const ws = await prismaApp.connectWs();
    await ws.ready;
    const f = await ws.nextFrame();
    expect(f.fps).toBeGreaterThan(0);
  });

  test('E2E-F4-T2-06: Seeded v1.1.1 schedule coexistence when adding new automation rules', async ({
    guardedPage,
  }) => {
    const seed = buildV111SeedState({
      schedule: [
        { enabled: true, time: '08:00', days: [0, 1, 2, 3, 4], action: 'scene', scene: 'daylight', value: 100 },
        { enabled: true, time: '22:00', days: [0, 1, 2, 3, 4], action: 'scene', scene: 'night', value: 100 },
      ],
    });
    const app = await startPrisma({ seedState: seed });
    try {
      await guardedPage.goto(app.url);
      await guardedPage.locator('[data-testid="nav-schedule"]').click();

      await guardedPage.locator('[data-testid="automation-add-app"]').click();
      await guardedPage.locator('[data-testid="automation-lock-select"]').selectOption('off');

      await expect
        .poll(async () => (await app.rpc('state')).settings.automation.lock_action, { timeout: 3000 })
        .toBe('off');

      const st = await app.rpc('state');
      expect(st.schedule.length).toBe(2);
      expect(st.schedule[0].time).toBe('08:00');
      expect(st.schedule[1].time).toBe('22:00');
      expect(st.settings.automation.app_rules.length).toBeGreaterThanOrEqual(1);
    } finally {
      await app.stop();
    }
  });
});
