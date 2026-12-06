import { test, expect, type Page } from '@playwright/test';
import * as fs from 'node:fs';

test.use({ acceptDownloads: true });

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const CAM_A = { id: 'cam-a', name: 'Cam A', endpoint: 'http://1.1.1.1/video', observed_state: 'STREAMING', stream_epoch: 1 };
const CAM_B = { id: 'cam-b', name: 'Cam B', endpoint: 'http://1.1.1.2/video', observed_state: 'STREAMING', stream_epoch: 1 };

async function mockBase(page: Page): Promise<void> {
  await page.route('**/api/v1/events/acknowledge', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'acknowledged' }) }),
  );
  await page.route('**/api/v1/events*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );
  await page.route('**/api/v1/health', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'ok' }) }),
  );
  await page.route('**/api/v1/cameras/*/health', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) }),
  );
  await page.route('**/api/v1/watchlist', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );
  await page.route('**/api/v1/cameras/*/observations', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ tracks: [], detections: [], faces: [] }),
    }),
  );
}

test('revokes object URLs on remove', async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __created: string[] }).__created = [];
    (window as unknown as { __revoked: string[] }).__revoked = [];
    const origCreate = URL.createObjectURL.bind(URL);
    const origRevoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = ((obj: Blob | MediaSource) => {
      const url = origCreate(obj as Blob);
      (window as unknown as { __created: string[] }).__created.push(url);
      return url;
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = ((url: string) => {
      (window as unknown as { __revoked: string[] }).__revoked.push(url);
      origRevoke(url);
    }) as typeof URL.revokeObjectURL;
  });
  await page.route('**/api/v1/cameras', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([CAM_A]) }),
  );
  await mockBase(page);
  await page.goto('/');
  await page.getByTestId('topbar-watchlist-btn').click();
  await page.getByRole('tab', { name: /enroll new target/i }).click();
  await page
    .locator('input[type="file"]')
    .setInputFiles([{ name: 'face.jpg', mimeType: 'image/jpeg', buffer: PNG_1PX }]);
  await expect(page.locator('img[alt^="Selected facial reference"]')).toHaveCount(1);
  const created = await page.evaluate(
    () => (window as unknown as { __created: string[] }).__created,
  );
  expect(created.length).toBeGreaterThanOrEqual(1);
  await page.locator('button[aria-label^="Remove photo"]').first().click({ force: true });
  await expect(page.locator('img[alt^="Selected facial reference"]')).toHaveCount(0);
  const revoked = await page.evaluate(
    () => (window as unknown as { __revoked: string[] }).__revoked,
  );
  expect(revoked).toContain(created[0]);
});

test('calibration uses selected camera after load', async ({ page }) => {
  await page.route('**/api/v1/cameras', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([CAM_A, CAM_B]) }),
  );
  await mockBase(page);
  await page.route('**/api/v1/cameras/*/stream*', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1PX }),
  );
  await page.route('**/api/v1/tactical/radar', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ max_range_m: 100, range_rings_m: [10, 25, 50], cameras: [], blips: [] }),
    }),
  );
  let postedBody: { camera_id?: string } | null = null;
  await page.route('**/api/v1/tactical/radar/calibrate', async (route) => {
    try {
      postedBody = JSON.parse(route.request().postData() || '{}');
    } catch {
      postedBody = null;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ status: 'ok', camera_id: (postedBody as { camera_id?: string } | null)?.camera_id ?? '' }),
    });
  });
  await page.goto('/');
  await expect(page.getByTestId('live-player-cam-b')).toBeVisible();
  // Select camera B on the cockpit, then open calibration for it.
  await page.getByTestId('live-player-cam-b').click();
  await page.getByRole('button', { name: /bev radar/i }).click();
  await page.getByRole('button', { name: /calibrate camera/i }).click();
  const camSelect = page.locator('select', { has: page.locator('option[value="cam-b"]') });
  await expect(camSelect).toBeVisible();
  await expect(camSelect).toHaveValue('cam-b');
  await page.getByRole('button', { name: /apply & save calibration/i }).click();
  await expect.poll(() => postedBody?.camera_id, { timeout: 5000 }).toBe('cam-b');
});

test('CSV escapes formulas', async ({ page }) => {
  const evil = '=1+1';
  const evilPadded = ' =1+1';
  const now = Math.floor(Date.now() / 1000);
  await page.route('**/api/v1/cameras', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([CAM_A]) }),
  );
  await mockBase(page);
  await page.route('**/api/v1/events/acknowledge', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'acknowledged' }) }),
  );
  await page.route('**/api/v1/events*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        {
          id: 'e-evil',
          event_type: 'watchlist_match',
          camera_id: 'cam-a',
          zone_id: 'z1',
          track_id: 7,
          confidence: 0.9,
          created_at: now,
          explanation: { suspect_name: evil, threat_level: 'HIGH' },
        },
        {
          id: 'e-evil-padded',
          event_type: 'watchlist_match',
          camera_id: 'cam-a',
          zone_id: 'z1',
          track_id: 8,
          confidence: 0.9,
          created_at: now,
          explanation: { suspect_name: evilPadded, threat_level: 'HIGH' },
        },
      ]),
    }),
  );
  await page.goto('/alerts');
  const exportBtn = page.getByRole('button', { name: /export csv/i });
  await expect(exportBtn).toBeEnabled();
  const [download] = await Promise.all([page.waitForEvent('download'), exportBtn.click()]);
  const filePath = await download.path();
  expect(filePath).toBeTruthy();
  const csv = fs.readFileSync(filePath as string, 'utf8');
  expect(csv).toContain(`"'${evil}"`);
  // Leading whitespace does not bypass the formula guard (Excel trims it).
  expect(csv).toContain(`"'${evilPadded}"`);
});

test('seek commits once on release (debounced)', async ({ page }) => {
  const footage = {
    ...CAM_A,
    id: 'c1',
    name: 'Footage 1',
    source_type: 'video_footage',
    protocol: 'file',
  };
  const seeks: number[] = [];
  await page.route('**/api/v1/cameras', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([footage]) }),
  );
  await mockBase(page);
  await page.route('**/api/v1/cameras/*/stream*', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1PX }),
  );
  await page.route('**/api/v1/cameras/c1/playback', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ state: 'playing', position_seconds: 5, duration_seconds: 100, fps: 25 }),
    }),
  );
  await page.route('**/api/v1/cameras/c1/playback/seek', async (route) => {
    try {
      seeks.push(JSON.parse(route.request().postData() || '{}').position_seconds);
    } catch {
      /* ignore */
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ state: 'playing', position_seconds: 30, duration_seconds: 100, fps: 25 }),
    });
  });
  await page.route('**/api/v1/cameras/c1/playback/pause', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ state: 'paused', position_seconds: 5, duration_seconds: 100, fps: 25 }),
    }),
  );
  await page.route('**/api/v1/cameras/c1/playback/resume', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ state: 'playing', position_seconds: 30, duration_seconds: 100, fps: 25 }),
    }),
  );
  await page.goto('/');
  const slider = page.getByLabel('Seek footage');
  await expect(slider).toBeVisible();
  for (const v of ['10', '20', '30']) {
    await slider.evaluate((el: HTMLInputElement, val: string) => {
      // Bypass React's value tracker so the input event registers as a change.
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!
        .set!.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, v);
  }
  // Release via keyboard commit (trusted, bubbling key events), as a user would
  // after arrow-key seeking. Synthetic mouseup does not reach React 19's
  // root listener, so keyboard is the deterministic release path here.
  await slider.press('Enter');
  await expect.poll(() => seeks.length, { timeout: 8000 }).toBe(1);
  expect(seeks[0]).toBe(30);
});

test('MJPEG tile retries with cache-busted URL after error', async ({ page }) => {
  let streamHits = 0;
  await page.route('**/api/v1/cameras', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([CAM_A]) }),
  );
  await mockBase(page);
  await page.route('**/api/v1/cameras/*/stream*', (route) => {
    streamHits += 1;
    return route.abort();
  });
  await page.goto('/');
  await expect(page.getByTestId('live-player-cam-a')).toBeVisible();
  await expect.poll(() => streamHits, { timeout: 12000 }).toBeGreaterThanOrEqual(2);
});

test('alerts render paginated /events envelope', async ({ page }) => {
  const now = Math.floor(Date.now() / 1000);
  await page.route('**/api/v1/cameras', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([CAM_A]) }),
  );
  await mockBase(page);
  await page.route('**/api/v1/events/acknowledge', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'acknowledged' }) }),
  );
  await page.route('**/api/v1/events*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        items: [
          {
            id: 'e1',
            event_type: 'intrusion',
            camera_id: 'cam-a',
            zone_id: 'z1',
            confidence: 0.8,
            created_at: now,
          },
        ],
        total: 1,
      }),
    }),
  );
  await page.goto('/alerts');
  await expect(page.locator('body')).toContainText('Zone: z1');
});

test('tile tolerates missing health telemetry without fabricating', async ({ page }) => {
  await page.route('**/api/v1/cameras', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([CAM_A]) }),
  );
  await mockBase(page);
  await page.route('**/api/v1/cameras/*/stream*', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1PX }),
  );
  await page.goto('/');
  const tile = page.getByTestId('live-player-cam-a');
  await expect(tile).toBeVisible();
  await expect(tile).toContainText('--');
});

test('single Backspace removes exactly one fence point', async ({ page }) => {
  await page.route('**/api/v1/cameras', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([CAM_A]) }),
  );
  await mockBase(page);
  await page.route('**/api/v1/cameras/*/stream*', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1PX }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: /draw fence/i }).click();
  const tile = page.getByTestId('live-player-cam-a');
  for (const fx of [0.35, 0.5, 0.65]) {
    await tile.scrollIntoViewIfNeeded();
    const box = await tile.boundingBox();
    expect(box).toBeTruthy();
    const b = box as { x: number; y: number; width: number; height: number };
    await page.mouse.click(b.x + b.width * fx, b.y + b.height * 0.55);
    await page.waitForTimeout(400);
  }
  await expect(page.getByText('3 pts')).toBeVisible();
  await page.keyboard.press('Backspace');
  await expect(page.getByText('2 pts')).toBeVisible();
});

test('alerts console normalizes RED/MEDIUM threat filters and acknowledges full deduped groups', async ({ page }) => {
  const now = Math.floor(Date.now() / 1000);
  await page.route('**/api/v1/cameras', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([CAM_A]) }),
  );
  await page.route('**/api/v1/health', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'ok' }) }),
  );
  await page.route('**/api/v1/watchlist', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );
  await page.route('**/api/v1/events/acknowledge', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'acknowledged' }) }),
  );
  await page.route('**/api/v1/events*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        {
          id: 'ev-red-1',
          camera_id: 'cam-a',
          zone_id: 'gate',
          track_id: 7,
          event_type: 'zone_intrusion',
          created_at: now - 2,
          explanation: { tier: 'RED', rule: 'Red breach group' },
        },
        {
          id: 'ev-red-2',
          camera_id: 'cam-a',
          zone_id: 'gate',
          track_id: 7,
          event_type: 'zone_intrusion',
          created_at: now - 4,
          explanation: { tier: 'RED', rule: 'Red breach group' },
        },
        {
          id: 'ev-med-1',
          camera_id: 'cam-a',
          zone_id: 'yard',
          track_id: 9,
          event_type: 'suspicious_loitering',
          created_at: now - 8,
          explanation: { threat_level: 'MEDIUM', rule: 'Amber medium dwell' },
        },
      ]),
    }),
  );

  await page.goto('/alerts');

  await expect(page.getByText('Red breach group')).toBeVisible();
  await expect(page.getByText('Amber medium dwell')).toBeVisible();

  const threatSelect = page.getByLabel('Filter by threat priority');
  await threatSelect.selectOption('AMBER');
  await expect(page.getByText('Amber medium dwell')).toBeVisible();
  await expect(page.getByText('Red breach group')).toBeHidden();

  await threatSelect.selectOption('CRITICAL');
  await expect(page.getByText('Red breach group')).toBeVisible();
  await expect(page.getByText('Amber medium dwell')).toBeHidden();

  await threatSelect.selectOption('all');
  // Acknowledge the deduped Red group (2 events coalesced) -> both must vanish.
  await page.getByRole('button', { name: 'Acknowledge' }).first().click();
  await expect(page.getByText('Red breach group')).toBeHidden();
  await expect(page.getByText('Amber medium dwell')).toBeVisible();
});

test('connect modal preserves partial IPv4 typing without shorthand expansion', async ({ page }) => {
  await page.route('**/api/v1/cameras', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );
  await mockBase(page);

  await page.goto('/connect/phone');
  const hostInput = page.getByPlaceholder('e.g. 192.168.1.50 or 10.106.31.201:8000');
  await expect(hostInput).toBeVisible();

  await hostInput.fill('http://192.168');
  await expect(hostInput).toHaveValue('http://192.168');

  await hostInput.fill('192.168:8080');
  await expect(hostInput).toHaveValue('192.168:8080');
});

test('vehicle ANPR boxes render as "<vehicle> <plate number>"', async ({ page }) => {
  await page.route('**/api/v1/cameras', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([CAM_A]) }),
  );
  await mockBase(page);
  await page.route('**/api/v1/cameras/*/stream*', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1PX }),
  );
  await page.route('**/api/v1/cameras/*/observations', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        runtime: 'DirectML',
        active_model: 'yolo26n',
        tracks: [
          {
            track_id: 11,
            class_name: 'car',
            confidence: 0.92,
            bbox_norm: [0.1, 0.2, 0.45, 0.7],
            plate: 'CTL0304',
            intrusion: false,
          },
          {
            track_id: 12,
            class_name: 'truck',
            confidence: 0.88,
            bbox_norm: [0.55, 0.25, 0.9, 0.8],
            intrusion: false,
          },
        ],
        detections: [],
        faces: [],
        plates: [{ text: 'AP48955', confidence: 0.96, track_id: 12 }],
        plate_detections: [],
      }),
    }),
  );

  await page.goto('/');
  const tile = page.getByTestId('live-player-cam-a');
  await expect(tile).toBeVisible();
  await expect(tile.locator('svg text').filter({ hasText: /Car CTL0304/ })).toBeVisible();
  await expect(tile.locator('svg text').filter({ hasText: /Truck AP48955/ })).toBeVisible();
});

test('connect modal parses URLs cleanly, manages allowed ports, and recovers via Allow & retry', async ({
  page,
}) => {
  let allowedPorts = [80, 443, 554, 4747, 8000, 8080, 8554];
  const defaultPorts = [...allowedPorts];

  await page.route('**/api/v1/cameras', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );
  await mockBase(page);
  await page.route('**/api/v1/system/settings', async (route) => {
    if (route.request().method() === 'POST') {
      const payload = route.request().postDataJSON() as { allowed_stream_ports?: number[] };
      if (Array.isArray(payload.allowed_stream_ports)) {
        allowedPorts = [...new Set(payload.allowed_stream_ports)].sort((a, b) => a - b);
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'saved',
          settings: {
            allowed_stream_ports: allowedPorts,
            default_allowed_stream_ports: defaultPorts,
          },
        }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        allowed_stream_ports: allowedPorts,
        default_allowed_stream_ports: defaultPorts,
      }),
    });
  });
  await page.route('**/api/v1/cameras/test', (route) => {
    const body = route.request().postDataJSON() as { endpoint: string };
    const m = /:(\d+)/.exec(body.endpoint);
    const port = m ? Number(m[1]) : 80;
    if (!allowedPorts.includes(port)) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          result: 'blocked',
          reason_code: 'blocked_port',
          safe_message: `Port ${port} is not in allowlist`,
          stages: [{ name: 'Validating address', status: 'failed' }],
        }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        result: 'ok',
        safe_message: 'Stream ready (1280×720)',
        stages: [
          { name: 'Validating address', status: 'ok' },
          { name: 'Probing stream', status: 'ok' },
        ],
        probe: { width: 1280, height: 720, fps: 30, codec: 'mjpeg' },
      }),
    });
  });

  await page.goto('/connect/phone');

  // Forced app presets should be gone
  await expect(page.getByRole('button', { name: 'DroidCam' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'IP Webcam' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'RTSP CCTV' })).toHaveCount(0);

  // Full URL parsing works cleanly for rtsps & https custom port
  const urlInput = page.getByTestId('stream-url');
  await urlInput.fill('rtsps://192.0.0.8:8554/live');
  await expect(page.getByTestId('camera-protocol')).toHaveValue('rtsps');
  await expect(page.getByTestId('camera-port')).toHaveValue('8554');
  await expect(page.getByTestId('camera-path')).toHaveValue('live');

  await urlInput.fill('https://192.0.0.8:4444');
  await expect(page.getByTestId('camera-protocol')).toHaveValue('https');
  await expect(page.getByTestId('camera-port')).toHaveValue('4444');
  await expect(page.getByTestId('quick-allow-port-btn')).toContainText('Allow :4444');

  // Allowed ports drawer: remove :4747 and add :9100
  await page.getByTestId('toggle-ports').click();
  await expect(page.getByTestId('port-allowlist-editor')).toBeVisible();
  await page.getByTestId('remove-port-4747').click();
  await expect(page.getByTestId('remove-port-4747')).toHaveCount(0);

  await page.getByTestId('allow-port-input').fill('9100');
  await page.getByTestId('allow-port-btn').click();
  await expect(page.getByTestId('remove-port-9100')).toBeVisible();

  // Test blocked port 4444 -> Step 3 -> Allow :4444 & retry -> succeeds
  await page.getByTestId('test-connection').click();
  await expect(page.getByTestId('test-result')).toContainText('Port 4444 is not in allowlist');
  await expect(page.getByText('Validating address')).toHaveCount(1);

  await page.getByTestId('allow-and-retry-btn').click();
  await expect(page.getByTestId('test-result')).toContainText('Stream ready');
});

test('connect modal switches protocol on TLS mismatch and saves resolved subpath', async ({ page }) => {
  let savedEndpoint = '';
  await page.route('**/api/v1/cameras', async (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as { endpoint: string };
      savedEndpoint = body.endpoint;
      return route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 'cam-discovered',
          name: 'Phone',
          endpoint: body.endpoint,
          observed_state: 'STREAMING',
          stream_epoch: 1,
        }),
      });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  await mockBase(page);
  await page.route('**/api/v1/system/settings', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        allowed_stream_ports: [80, 443, 4444, 8080],
        default_allowed_stream_ports: [80, 443, 8080],
      }),
    }),
  );
  await page.route('**/api/v1/cameras/test', (route) => {
    const body = route.request().postDataJSON() as { endpoint: string };
    if (body.endpoint.startsWith('https://')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          result: 'unreachable',
          reason_code: 'open_failed',
          safe_message: 'TLS/encrypted handshake failed for 192.0.0.8 — try switching Protocol to http:// or verify the camera supports HTTPS.',
          stages: [{ name: 'Connecting', status: 'failed' }],
        }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        result: 'ok',
        safe_message: 'Connection succeeded, preview ready',
        stages: [{ name: 'Connecting', status: 'ok' }, { name: 'Inspecting stream', status: 'ok' }],
        probe: {
          width: 1280,
          height: 720,
          fps: 30,
          codec: 'mjpeg',
          resolved_path: '/video/mjpeg',
        },
      }),
    });
  });

  await page.goto('/connect/phone');
  await page.getByTestId('stream-url').fill('https://192.0.0.8:4444');
  await page.getByTestId('test-connection').click();

  await expect(page.getByTestId('test-result')).toContainText('try switching Protocol to http://');
  await page.getByTestId('switch-protocol-retry-btn').click();

  await expect(page.getByTestId('test-result')).toContainText('Connection succeeded');
  await page.getByTestId('continue').click();
  await expect.poll(() => savedEndpoint).toBe('http://192.0.0.8:4444/video/mjpeg');
});

test('ConnectModal preserves query tokens, recovers from auth_failed, and toggles password visibility', async ({ page }) => {
  const seenPayloads: Array<{ endpoint: string; username?: string; password?: string }> = [];
  await mockBase(page);
  await page.route('**/api/v1/cameras', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );
  await page.route('**/api/v1/settings', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        c2_webhook_url: null,
        c2_webhook_enabled: false,
        c2_min_severity: 'HIGH',
        detection_confidence_threshold: 0.45,
        loiter_cooldown_seconds: 10,
        allowed_stream_ports: [80, 443, 554, 4444, 8080, 8554],
        default_allowed_stream_ports: [80, 443, 554, 8080, 8554],
      }),
    }),
  );
  await page.route('**/api/v1/cameras/test', (route) => {
    const body = route.request().postDataJSON() as { endpoint: string; username?: string; password?: string };
    seenPayloads.push(body);
    if (!body.username || !body.password) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          result: 'auth_failed',
          reason_code: 'auth_failed',
          safe_message: 'Camera authentication required — open Credentials and enter Username and Password.',
          stages: [
            { name: 'Connecting', status: 'ok' },
            { name: 'Authenticating', status: 'failed' },
          ],
        }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        result: 'ok',
        safe_message: 'Connection succeeded, preview ready',
        stages: [
          { name: 'Connecting', status: 'ok' },
          { name: 'Authenticating', status: 'ok' },
          { name: 'Inspecting stream', status: 'ok' },
        ],
        probe: { width: 1280, height: 720, fps: 30, codec: 'mjpeg' },
      }),
    });
  });

  await page.goto('/connect/phone');
  await page.getByTestId('stream-url').fill('https://192.0.0.8:4444/video?token=abc99');
  await expect(page.getByTestId('camera-path')).toHaveValue('video?token=abc99');
  await page.getByTestId('test-connection').click();

  await expect(page.getByTestId('test-result')).toContainText('authentication required');
  await page.getByTestId('edit-credentials-btn').click();
  await expect(page.getByTestId('username')).toBeVisible();
  await page.getByTestId('username').fill('admin');
  await page.getByTestId('password').fill('camsecret');

  const toggleVis = page.getByTestId('toggle-password-visibility');
  await expect(toggleVis).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('password')).toHaveAttribute('type', 'password');
  await toggleVis.click();
  await expect(toggleVis).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('password')).toHaveAttribute('type', 'text');

  await page.getByTestId('test-connection').click();
  await expect(page.getByTestId('test-result')).toContainText('Connection succeeded');
  expect(seenPayloads[0]?.endpoint).toBe('https://192.0.0.8:4444/video?token=abc99');
  expect(seenPayloads[1]?.username).toBe('admin');
  expect(seenPayloads[1]?.password).toBe('camsecret');
});

test('SettingsModal validates webhook URL, supports keyboard tab navigation, and syncs color-scheme meta', async ({ page }) => {
  await mockBase(page);
  await page.route('**/api/v1/cameras', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([CAM_A]) }),
  );
  await page.route('**/api/v1/settings', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        c2_webhook_url: null,
        c2_webhook_enabled: false,
        c2_min_severity: 'HIGH',
        detection_confidence_threshold: 0.45,
        loiter_cooldown_seconds: 10,
        allowed_stream_ports: [80, 443, 554, 8080],
        default_allowed_stream_ports: [80, 443, 554, 8080],
      }),
    }),
  );

  await page.goto('/');
  await page.getByTestId('topbar-settings-btn').click();

  const urlInput = page.getByLabel('C2 Webhook Endpoint');
  await urlInput.fill('not-a-valid-url');
  await page.getByRole('button', { name: 'Save Settings' }).click();
  await expect(urlInput).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('http:// or https://');

  const c2Tab = page.getByRole('tab', { name: /C2 Webhook Relay/i });
  await c2Tab.focus();
  await c2Tab.press('ArrowRight');
  await expect(page.getByRole('tab', { name: /Detection Parameters/i })).toHaveAttribute('aria-selected', 'true');

  await page.getByTestId('theme-pref-dark').click();
  await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute('content', 'dark');
  await page.getByTestId('theme-pref-system').click();
  await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute('content', 'light dark');
  expect(await page.evaluate(() => localStorage.getItem('ibvap-theme'))).toBeNull();
});

test('Topbar has zero horizontal overflow or clipped controls across 1280px, 862px, and 390px viewports', async ({ page }) => {
  await mockBase(page);
  await page.route('**/api/v1/cameras', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );

  for (const vp of [
    { width: 1280, height: 800 },
    { width: 862, height: 800 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(vp);
    await page.goto('/health');
    const metrics = await page.evaluate(() => {
      const modelBtn = document.querySelector('[data-testid="topbar-model-btn"]')?.getBoundingClientRect();
      const addBtn = document.querySelector('[data-testid="cta-connect-phone-topbar"]')?.getBoundingClientRect();
      return {
        scrollW: document.documentElement.scrollWidth,
        clientW: document.documentElement.clientWidth,
        modelLeft: modelBtn?.left ?? 0,
        addRight: addBtn?.right ?? 0,
      };
    });
    expect(metrics.scrollW).toBeLessThanOrEqual(metrics.clientW + 1);
    expect(metrics.modelLeft).toBeGreaterThanOrEqual(0);
    expect(metrics.addRight).toBeLessThanOrEqual(metrics.clientW + 1);
  }
});

test('Stop footage clears tile without 404 polling, scrubber avoids bottom strip overlap, and Alerts tabs do not overflow', async ({ page }) => {
  await mockBase(page);
  let stopped = false;
  const postStopCalls: string[] = [];

  await page.route('**/api/v1/cameras', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(
        stopped
          ? []
          : [
              {
                ...CAM_A,
                name: 'test_upload_face.mp4',
                source_type: 'video_footage',
                protocol: 'file',
              },
            ],
      ),
    }),
  );
  await page.route('**/api/v1/cameras/cam-a/playback/stop', (route) => {
    stopped = true;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ state: 'stopped', position_seconds: 0, duration_seconds: 2, fps: 10 }),
    });
  });
  await page.route(/\/api\/v1\/cameras\/cam-a\/(playback|observations|health)$/, (route) => {
    if (stopped) {
      postStopCalls.push(route.request().url());
      return route.fulfill({ status: 404, contentType: 'application/json', body: '{"detail":"not found"}' });
    }
    if (route.request().url().endsWith('/playback')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ state: 'playing', position_seconds: 1, duration_seconds: 2, fps: 10 }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ last_frame_age_ms: 40, analysis_fps: 10, inference_ms: 15, queue_drops: 0, ocr_timeouts: 0 }),
    });
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  const tile = page.getByTestId('live-player-cam-a');
  await expect(tile).toBeVisible();
  await tile.hover();

  const stopBtn = tile.getByRole('button', { name: 'Stop footage' });
  await expect(stopBtn).toBeVisible();
  const rects = await page.evaluate(() => {
    const strip = document.querySelector('[data-testid="tile-bottom-status-cam-a"]')?.getBoundingClientRect();
    const scrubber = document.querySelector('[data-testid="live-player-cam-a"] button[aria-label="Stop footage"]')?.closest('.z-30')?.getBoundingClientRect();
    return {
      scrubberBottom: scrubber?.bottom ?? 0,
      stripTop: strip?.top ?? 9999,
    };
  });
  expect(rects.scrubberBottom).toBeLessThanOrEqual(rects.stripTop + 1);

  await stopBtn.click();
  await expect(page.getByText('Connect a video source')).toBeVisible();
  await page.waitForTimeout(350);
  expect(postStopCalls).toEqual([]);

  await page.goto('/alerts');
  const tabOverflow = await page.evaluate(() => {
    const el = document.querySelector('[role="tablist"]');
    return el ? el.scrollWidth - el.clientWidth : 0;
  });
  expect(tabOverflow).toBeLessThanOrEqual(1);
});

test('Live camera Stop hides stale overlays and offers Resume and Remove actions', async ({ page }) => {
  await mockBase(page);
  let camState: 'STREAMING' | 'DISABLED' | 'DELETED' = 'STREAMING';
  let disableCount = 0;

  await page.route('**/api/v1/cameras', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(
        camState === 'DELETED'
          ? []
          : [{ ...CAM_A, observed_state: camState }],
      ),
    }),
  );
  await page.route('**/api/v1/cameras/cam-a/observations', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(
        camState === 'DISABLED'
          ? { tracks: [], detections: [], faces: [], plate_detections: [] }
          : {
              runtime: 'directml',
              tracks: [
                {
                  track_id: 144,
                  class_name: 'person',
                  confidence: 0.88,
                  bbox_norm: [0.1, 0.2, 0.3, 0.7],
                },
              ],
              detections: [],
              faces: [{ bbox_norm: [0.15, 0.22, 0.22, 0.33], confidence: 0.75 }],
            },
      ),
    }),
  );
  await page.route('**/api/v1/cameras/cam-a/health', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        last_frame_age_ms: 42,
        analysis_fps: 24.0,
        inference_ms: 11.5,
        queue_drops: 1,
        ocr_timeouts: 0,
      }),
    }),
  );
  await page.route('**/api/v1/cameras/cam-a/disable', (route) => {
    disableCount += 1;
    camState = 'DISABLED';
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...CAM_A, observed_state: 'DISABLED' }),
    });
  });
  await page.route('**/api/v1/cameras/cam-a/enable', (route) => {
    camState = 'STREAMING';
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...CAM_A, observed_state: 'STREAMING' }),
    });
  });
  await page.route('**/api/v1/cameras/cam-a', (route) => {
    if (route.request().method() === 'DELETE') {
      camState = 'DELETED';
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'deleted', id: 'cam-a' }),
      });
    }
    return route.continue();
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  const tile = page.getByTestId('live-player-cam-a');
  await expect(tile).toBeVisible();
  await expect(tile.getByText('2 Targets')).toBeVisible();
  await expect(tile.getByText(/Person/i).first()).toBeVisible();

  await tile.hover();
  await tile.getByRole('button', { name: 'Stop camera' }).click();

  await expect(tile.getByText('Camera feed disabled')).toBeVisible();
  await expect(tile.getByText('Feed stopped')).toBeVisible();
  await expect(tile.getByText('2 Targets')).toHaveCount(0);
  await expect(tile.getByText(/Person/i)).toHaveCount(0);
  await expect(tile.getByText('Unexpected error')).toHaveCount(0);
  await expect(tile.getByRole('button', { name: 'Stop camera' })).toHaveCount(0);
  expect(disableCount).toBe(1);

  await tile.getByRole('button', { name: 'Resume camera' }).click();
  await expect(tile.getByText('Camera feed disabled')).toHaveCount(0);
  await expect(tile.getByText('2 Targets')).toBeVisible();

  await tile.hover();
  await tile.getByRole('button', { name: 'Stop camera' }).click();
  await expect(tile.getByText('Camera feed disabled')).toBeVisible();

  await tile.getByRole('button', { name: 'Remove camera' }).click();
  await expect(page.getByText('Connect a video source')).toBeVisible();
});
