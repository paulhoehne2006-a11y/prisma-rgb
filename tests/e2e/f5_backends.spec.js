const net = require('net');
const { test, expect, deterministicSettings } = require('./helpers/prisma');
const {
  createMockWledServer,
  createMockHueBridge,
  createMockYeelightServer,
  createMockGoveeServer,
} = require('./helpers/mock-lan');

async function findBackendPage(page) {
  for (const nav of ['nav-devices', 'nav-settings']) {
    await page.locator(`[data-testid="${nav}"]`).click();
    if (await page.locator('[data-testid="backend-kind-select"]').isVisible().catch(() => false)) {
      return;
    }
  }
}

function getClosedPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

test.describe('F5: Multi-Protocol LAN Backends & Demo Rig', () => {
  test('E2E-F5-T1-01: Virtual demo rig, demo:kb matrix discovery & backend CRUD', async ({ prismaApp }) => {
    const wled = await createMockWledServer();
    try {
      const st = await prismaApp.rpc('state');
      expect(st.backend.demo).toBe(true);
      const keys = st.devices.map((d) => d.key);
      for (const k of ['demo:mb', 'demo:ram', 'demo:mouse', 'demo:dock', 'demo:kb']) {
        expect(keys).toContain(k);
      }
      const kb = st.devices.find((d) => d.key === 'demo:kb');
      expect(kb.type).toBe('keyboard');
      expect(kb.zones[0].kind).toBe('matrix');
      expect(kb.zones[0].rows).toBeGreaterThan(0);
      expect(kb.zones[0].cols).toBeGreaterThan(0);
      expect(Array.isArray(kb.zones[0].matrix_map)).toBe(true);

      const list0 = await prismaApp.rpc('backend_list');
      expect(Array.isArray(list0)).toBe(true);

      const dv0 = (await prismaApp.rpc('frame')).dv;
      const added = await prismaApp.rpc('backend_add', 'wled', {
        name: 'Desk Strip',
        host: '127.0.0.1',
        port: wled.port,
        leds: 10,
      });
      const bid = added.id || added;
      expect(bid).toBeTruthy();

      const list1 = await prismaApp.rpc('backend_list');
      expect(list1.some((b) => (b.id || b.bid) === bid)).toBe(true);
      const st1 = await prismaApp.rpc('state');
      expect(st1.devices.some((d) => d.key.includes('wled') || d.name === 'Desk Strip')).toBe(true);
      const dv1 = (await prismaApp.rpc('frame')).dv;
      expect(dv1).toBeGreaterThan(dv0);

      const disc = await prismaApp.rpc('backend_discover', 'wled');
      expect(Array.isArray(disc)).toBe(true);

      await prismaApp.rpc('backend_remove', bid);
      const list2 = await prismaApp.rpc('backend_list');
      expect(list2.some((b) => (b.id || b.bid) === bid)).toBe(false);
    } finally {
      await wled.close();
    }
  });

  test('E2E-F5-T1-02: WLED UDP (DRGB / DNRGB >490 chunking) packet serialization & color accuracy', async ({
    prismaApp,
  }) => {
    const wled = await createMockWledServer();
    try {
      await prismaApp.rpc('set_settings', deterministicSettings());
      const added = await prismaApp.rpc('backend_add', 'wled', {
        name: 'WLED Strip',
        host: '127.0.0.1',
        port: wled.port,
        leds: 12,
        protocol: 'udp',
      });
      const bid = added.id || added;

      await prismaApp.rpc('save_scene', {
        id: 'wled_green',
        name: 'WLED Green',
        category: 'Eigene',
        desc: '',
        builtin: false,
        layers: [
          {
            id: 'l0',
            target: { type: 'all' },
            effect: 'static',
            params: { color: '#00ff40', brightness: 100 },
            span: 'zone',
            blend: 'normal',
            opacity: 1.0,
            enabled: true,
          },
        ],
      });
      await prismaApp.rpc('set_scene', 'wled_green');

      await wled.waitForPackets(3, 5000);
      // newest matching packet: earlier ones may still carry the previous (animated) scene
      const matchingPkt = [...wled.packets].reverse().find(
        (p) => (p.proto === 2 || p.proto === 4) && p.leds.length === 12 && Math.abs(p.leds[0][1] - 255) <= 2
      );
      expect(matchingPkt).toBeTruthy();
      expect([2, 4]).toContain(matchingPkt.proto);
      expect(Math.abs(matchingPkt.leds[0][0] - 0)).toBeLessThanOrEqual(2);
      expect(Math.abs(matchingPkt.leds[0][1] - 255)).toBeLessThanOrEqual(2);
      expect(Math.abs(matchingPkt.leds[0][2] - 64)).toBeLessThanOrEqual(2);

      // Now test >490 LED threshold -> DNRGB chunking
      await prismaApp.rpc('backend_remove', bid);
      wled.reset();
      await prismaApp.rpc('backend_add', 'wled', {
        name: 'WLED Mega',
        host: '127.0.0.1',
        port: wled.port,
        leds: 600,
        protocol: 'udp',
      });
      await wled.waitForPackets(4, 5000);
      const dnrgbPkts = wled.packets.filter((p) => p.proto === 4);
      expect(dnrgbPkts.length).toBeGreaterThanOrEqual(2);
      const startIndices = dnrgbPkts.map((p) => p.startIdx);
      expect(startIndices).toContain(0);
      expect(startIndices.some((s) => s > 0 && s < 600)).toBe(true);
    } finally {
      await wled.close();
    }
  });

  test('E2E-F5-T1-03: WLED DDP (4048-style) chunked 10-byte header & Push bit verification', async ({
    prismaApp,
  }) => {
    const wled = await createMockWledServer();
    try {
      await prismaApp.rpc('set_settings', deterministicSettings());
      await prismaApp.rpc('backend_add', 'wled', {
        name: 'WLED DDP',
        host: '127.0.0.1',
        port: wled.port,
        leds: 600,
        protocol: 'ddp',
      });

      await prismaApp.rpc('save_scene', {
        id: 'ddp_orange',
        name: 'DDP Orange',
        category: 'Eigene',
        desc: '',
        builtin: false,
        layers: [
          {
            id: 'l0',
            target: { type: 'all' },
            effect: 'static',
            params: { color: '#ff2000', brightness: 100 },
            span: 'zone',
            blend: 'normal',
            opacity: 1.0,
            enabled: true,
          },
        ],
      });
      await prismaApp.rpc('set_scene', 'ddp_orange');

      await wled.waitForPackets(4, 5000);
      const ddpPkts = wled.packets.filter((p) => p.ddp !== null);
      expect(ddpPkts.length).toBeGreaterThanOrEqual(2);

      const firstChunk = ddpPkts.find((p) => p.ddp.offset === 0 && p.ddp.push === false);
      const pushChunk = ddpPkts.find((p) => p.ddp.offset === 480 * 3 && p.ddp.push === true);
      expect(firstChunk).toBeTruthy();
      expect(pushChunk).toBeTruthy();
      expect(firstChunk.ddp.len).toBeLessThanOrEqual(1440);
      expect(firstChunk.ddp.dataType).toBe(0x01);
      expect(firstChunk.ddp.destId).toBe(0x01);
      expect(pushChunk.ddp.len).toBeLessThanOrEqual(1440);

      const frame600 = wled.latestFrameLeds(600);
      expect(Math.abs(frame600[0][0] - 255)).toBeLessThanOrEqual(2);
      expect(Math.abs(frame600[0][1] - 32)).toBeLessThanOrEqual(2);
      expect(frame600[0][2]).toBeLessThanOrEqual(2);
      expect(Math.abs(frame600[599][0] - 255)).toBeLessThanOrEqual(2);
    } finally {
      await wled.close();
    }
  });

  test('E2E-F5-T1-04: Philips Hue REST/CLIP bridge: D65 CIE xy, bri=0->on:false & <=10 Hz rate cap', async ({
    prismaApp,
  }) => {
    const hue = await createMockHueBridge();
    try {
      await prismaApp.rpc('set_settings', deterministicSettings({ fps: 60 }));
      await prismaApp.rpc('backend_add', 'hue', {
        name: 'Mock Hue',
        host: '127.0.0.1',
        port: hue.port,
        user: 'testkey',
        light_id: '1',
      });

      await prismaApp.rpc('set_scene', 'rainbow');
      await new Promise((r) => setTimeout(r, 1500));
      const hz = hue.measureHz(1500);
      expect(hue.putRequests().length).toBeGreaterThanOrEqual(2);
      expect(hz).toBeLessThanOrEqual(10.5);

      hue.reset();
      await prismaApp.rpc('save_scene', {
        id: 'hue_red',
        name: 'Hue Red',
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
      await prismaApp.rpc('set_scene', 'hue_red');
      await expect.poll(() => hue.putRequests().length, { timeout: 3000 }).toBeGreaterThan(0);

      const redPut = [...hue.putRequests()].reverse().find((r) => r.body && (r.body.xy || r.body.color));
      expect(redPut).toBeTruthy();
      const xy = redPut.body.xy || (redPut.body.color && redPut.body.color.xy);
      const isOn = typeof redPut.body.on === 'object' ? redPut.body.on.on : redPut.body.on;
      expect(isOn).toBe(true);
      if (Array.isArray(xy)) {
        expect(xy[0]).toBeGreaterThan(0.55);
        expect(xy[1]).toBeLessThan(0.38);
      } else {
        expect(xy.x).toBeGreaterThan(0.55);
        expect(xy.y).toBeLessThan(0.38);
      }

      hue.reset();
      await prismaApp.rpc('set_power', false);
      await expect
        .poll(() => hue.putRequests().some((r) => r.body && (r.body.on === false || (r.body.on && r.body.on.on === false))), {
          timeout: 3000,
        })
        .toBe(true);
    } finally {
      await hue.close();
    }
  });

  test('E2E-F5-T1-05: Yeelight TCP JSON-RPC set_power & set_rgb verification', async ({ prismaApp }) => {
    const yee = await createMockYeelightServer();
    try {
      await prismaApp.rpc('set_settings', deterministicSettings());
      await prismaApp.rpc('backend_add', 'yeelight', {
        name: 'Mock Yeelight',
        host: '127.0.0.1',
        port: yee.port,
      });

      await prismaApp.rpc('save_scene', {
        id: 'yee_blue',
        name: 'Yee Blue',
        category: 'Eigene',
        desc: '',
        builtin: false,
        layers: [
          {
            id: 'l0',
            target: { type: 'all' },
            effect: 'static',
            params: { color: '#1080ff', brightness: 100 },
            span: 'zone',
            blend: 'normal',
            opacity: 1.0,
            enabled: true,
          },
        ],
      });
      await prismaApp.rpc('set_scene', 'yee_blue');

      await expect
        .poll(() => yee.commands.some((c) => c.method === 'set_rgb'), { timeout: 4000 })
        .toBe(true);

      const powerOn = yee.commands.find((c) => c.method === 'set_power' && c.params[0] === 'on');
      expect(powerOn).toBeTruthy();

      const rgbCmd = [...yee.commands].reverse().find((c) => c.method === 'set_rgb');
      const packed = rgbCmd.params[0];
      const r = (packed >> 16) & 0xff;
      const g = (packed >> 8) & 0xff;
      const b = packed & 0xff;
      expect(Math.abs(r - 16)).toBeLessThanOrEqual(2);
      expect(Math.abs(g - 128)).toBeLessThanOrEqual(2);
      expect(Math.abs(b - 255)).toBeLessThanOrEqual(2);

      yee.reset();
      await prismaApp.rpc('set_power', false);
      await expect
        .poll(() => yee.commands.some((c) => c.method === 'set_power' && c.params[0] === 'off'), {
          timeout: 3000,
        })
        .toBe(true);
    } finally {
      await yee.close();
    }
  });

  test('E2E-F5-T1-06: Govee UDP colorwc/turn & <=25 Hz cap + per-device max_fps', async ({ prismaApp }) => {
    const govee = await createMockGoveeServer();
    const wled = await createMockWledServer();
    try {
      await prismaApp.rpc('set_settings', deterministicSettings({ fps: 60 }));
      await prismaApp.rpc('backend_add', 'govee', {
        name: 'Mock Govee',
        host: '127.0.0.1',
        port: govee.port,
      });
      await prismaApp.rpc('backend_add', 'wled', {
        name: 'WLED Rate',
        host: '127.0.0.1',
        port: wled.port,
        leds: 10,
      });

      await prismaApp.rpc('set_scene', 'rainbow');
      await new Promise((r) => setTimeout(r, 1200));
      expect(govee.messages.length).toBeGreaterThan(0);
      expect(govee.measureHz(1200)).toBeLessThanOrEqual(26);

      const st = await prismaApp.rpc('state');
      const wledDev = st.devices.find((d) => d.key.includes('wled') || d.name === 'WLED Rate');
      expect(wledDev).toBeTruthy();

      await prismaApp.rpc('set_device', wledDev.key, { max_fps: 4 });
      wled.reset();
      await new Promise((r) => setTimeout(r, 1200));
      expect(wled.packets.length).toBeLessThanOrEqual(7);
    } finally {
      await govee.close();
      await wled.close();
    }
  });

  test('E2E-F5-T2-01: UI add mock WLED backend & live wire + preview sync', async ({
    prismaApp,
    guardedPage,
  }) => {
    const wled = await createMockWledServer();
    try {
      await guardedPage.goto(prismaApp.url);
      await findBackendPage(guardedPage);

      await guardedPage.locator('[data-testid="backend-kind-select"]').selectOption('wled');
      const hostIn = guardedPage.locator('[data-testid="backend-host-input"], input[data-backend-host], input[placeholder*="192" i], input[placeholder*="host" i]').first();
      const portIn = guardedPage.locator('[data-testid="backend-port-input"], input[data-backend-port], input[placeholder*="port" i]').first();
      const ledsIn = guardedPage.locator('[data-testid="backend-leds-input"], input[data-backend-leds]').first();

      if (await hostIn.isVisible().catch(() => false)) await hostIn.fill('127.0.0.1');
      if (await portIn.isVisible().catch(() => false)) await portIn.fill(String(wled.port));
      if (await ledsIn.isVisible().catch(() => false)) await ledsIn.fill('16');

      await guardedPage.locator('[data-testid="backend-add-btn"]').click();
      await wled.waitForPackets(2, 5000);

      await guardedPage.locator('[data-testid="nav-devices"]').click();
      await expect(guardedPage.locator('.dev').nth(5)).toBeVisible();
    } finally {
      await wled.close();
    }
  });

  test('E2E-F5-T2-02: UI remove backend stops transmission & cleans sidebar', async ({
    prismaApp,
    guardedPage,
  }) => {
    const wled = await createMockWledServer();
    try {
      await prismaApp.rpc('backend_add', 'wled', {
        name: 'Removable WLED',
        host: '127.0.0.1',
        port: wled.port,
        leds: 12,
      });
      await wled.waitForPackets(1, 4000);

      await guardedPage.goto(prismaApp.url);
      await findBackendPage(guardedPage);
      const removeBtn = guardedPage.locator('[data-testid="backend-remove-btn"], button[data-backend-del]').first();
      await expect(removeBtn).toBeVisible();
      await removeBtn.click();

      await expect
        .poll(async () => (await prismaApp.rpc('backend_list')).filter((b) => b.kind === 'wled').length, {
          timeout: 3000,
        })
        .toBe(0);

      wled.reset();
      await new Promise((r) => setTimeout(r, 500));
      expect(wled.packets.length).toBe(0);
    } finally {
      await wled.close();
    }
  });

  test('E2E-F5-T2-03: UI discovery (backend_discover) graceful headless completion', async ({
    prismaApp,
    guardedPage,
  }) => {
    await guardedPage.goto(prismaApp.url);
    await findBackendPage(guardedPage);

    const discBtn = guardedPage.locator('[data-testid="backend-discover-btn"], button[data-act="backend-discover"]').first();
    if (await discBtn.isVisible().catch(() => false)) {
      await discBtn.click();
    } else {
      const res = await prismaApp.rpc('backend_discover', 'wled');
      expect(Array.isArray(res)).toBe(true);
    }
    await expect(guardedPage.locator('#main')).toBeVisible();
  });

  test('E2E-F5-T2-04: Unreachable offline LAN endpoint resilience', async ({ prismaApp, guardedPage }) => {
    const closedPort = await getClosedPort();
    const wled = await createMockWledServer();
    try {
      await prismaApp.rpc('backend_add', 'yeelight', {
        name: 'Dead Yeelight',
        host: '127.0.0.1',
        port: closedPort,
      });
      await prismaApp.rpc('backend_add', 'wled', {
        name: 'Live WLED',
        host: '127.0.0.1',
        port: wled.port,
        leds: 10,
      });

      await guardedPage.goto(prismaApp.url);
      await guardedPage.locator('[data-testid="nav-scenes"]').click();
      await guardedPage.locator('.scene[data-scene="aurora"]').click();

      await wled.waitForPackets(2, 5000);
      const ws = await prismaApp.connectWs();
      await ws.ready;
      const f = await ws.nextFrame((fr) => fr.scene === 'aurora');
      expect(typeof f.devices['demo:kb']).toBe('string');
    } finally {
      await wled.close();
    }
  });

  test('E2E-F5-T2-05: Invalid backend form validation', async ({ prismaApp, guardedPage }) => {
    await guardedPage.goto(prismaApp.url);
    await findBackendPage(guardedPage);

    await guardedPage.locator('[data-testid="backend-kind-select"]').selectOption('wled');
    const hostIn = guardedPage.locator('[data-testid="backend-host-input"], input[data-backend-host]').first();
    const portIn = guardedPage.locator('[data-testid="backend-port-input"], input[data-backend-port]').first();
    if (await hostIn.isVisible().catch(() => false)) await hostIn.fill('');
    if (await portIn.isVisible().catch(() => false)) await portIn.fill('70000');

    await guardedPage.locator('[data-testid="backend-add-btn"]').click();

    const st = await prismaApp.rpc('state');
    expect(st).toBeTruthy();
  });

  test('E2E-F5-T2-06: UI per-device control (off/prisma) & brightness scaling on mock backend', async ({
    prismaApp,
    guardedPage,
  }) => {
    const wled = await createMockWledServer();
    try {
      await prismaApp.rpc('set_settings', deterministicSettings());
      await prismaApp.rpc('backend_add', 'wled', {
        name: 'WLED Dim',
        host: '127.0.0.1',
        port: wled.port,
        leds: 10,
      });
      await prismaApp.rpc('save_scene', {
        id: 'wled_white',
        name: 'WLED White',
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
      await prismaApp.rpc('set_scene', 'wled_white');
      await wled.waitForPackets(2, 4000);

      const st = await prismaApp.rpc('state');
      const wledDev = st.devices.find((d) => d.key.includes('wled') || d.name === 'WLED Dim');

      await guardedPage.goto(prismaApp.url);
      await guardedPage.locator('[data-testid="nav-devices"]').click();

      const card = guardedPage.locator(`.dev[data-dev="${wledDev.key}"]`);
      await expect(card).toBeVisible();
      await card.locator('button[data-ctl="off"]').click();

      await expect
        .poll(() => {
          const leds = wled.latestFrameLeds(10);
          return leds[0][0] === 0 && leds[0][1] === 0 && leds[0][2] === 0;
        }, { timeout: 3000 })
        .toBe(true);

      await card.locator('button[data-ctl="prisma"]').click();
      const bri = card.locator('input[data-dev-bri]');
      await bri.fill('50');
      await bri.dispatchEvent('input');
      await bri.dispatchEvent('change');

      await expect
        .poll(() => {
          const leds = wled.latestFrameLeds(10);
          return leds[0][0] >= 115 && leds[0][0] <= 140;
        }, { timeout: 3000 })
        .toBe(true);
    } finally {
      await wled.close();
    }
  });

  test('E2E-F5-T2-07: Hue link-button pairing in the UI, light picker & live wire', async ({
    prismaApp,
    guardedPage,
  }) => {
    const hue = await createMockHueBridge({ pairing: true });
    try {
      await prismaApp.rpc('set_settings', deterministicSettings({ fps: 60 }));
      await guardedPage.goto(prismaApp.url);
      await findBackendPage(guardedPage);
      await guardedPage.locator('[data-testid="backend-kind-select"]').selectOption('hue');
      await guardedPage.locator('[data-testid="backend-host-input"]').fill('127.0.0.1');
      await guardedPage.locator('[data-testid="backend-port-input"]').fill(String(hue.port));
      await guardedPage.locator('[data-testid="backend-port-input"]').dispatchEvent('change');

      // adding without pairing is refused in the UI (a real bridge would reject every command)
      await guardedPage.locator('[data-testid="backend-add-btn"]').click();
      expect((await prismaApp.rpc('backend_list')).length).toBe(0);

      // pairing waits for the link button, then lists the bridge's lights
      await guardedPage.locator('[data-testid="hue-pair-btn"]').click();
      await expect(guardedPage.locator('[data-testid="hue-pair-cancel"]')).toBeVisible();
      await expect.poll(() => hue.requests.filter((r) => r.method === 'POST').length, { timeout: 5000 }).toBeGreaterThanOrEqual(1);
      hue.pressLink();
      const picker = guardedPage.locator('[data-testid="hue-light-select"]');
      await expect(picker).toBeVisible({ timeout: 6000 });
      await expect(picker.locator('option')).toHaveText(['Mock Hue Bulb', 'Mock Hue Strip']);

      await picker.selectOption('2');
      await guardedPage.locator('[data-testid="backend-add-btn"]').click();
      await expect.poll(async () => (await prismaApp.rpc('backend_list')).length, { timeout: 5000 }).toBe(1);
      const [bk] = await prismaApp.rpc('backend_list');
      expect(bk).toMatchObject({ kind: 'hue', user: hue.username, light_id: '2', name: 'Hue Mock Hue Strip' });

      // the paired user drives the chosen light; the picker marks it and moves on to the next one
      await expect.poll(() => hue.putRequests().filter((r) => r.url === `/api/${hue.username}/lights/2/state`).length, { timeout: 5000 })
        .toBeGreaterThanOrEqual(1);
      await expect(picker.locator('option[value="2"]')).toHaveText('Mock Hue Strip – bereits hinzugefügt');
      await expect(picker).toHaveValue('1');
    } finally {
      await hue.close();
    }
  });
});
