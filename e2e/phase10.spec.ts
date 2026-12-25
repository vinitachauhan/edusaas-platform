import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Route, test } from '@playwright/test';

/**
 * Phase 10 screens: today's live lessons, the live room (whiteboard and chat, with no
 * media server: the board works on its own), recorded-class playback with board zoom,
 * and the managers' storage, quality and settings cards.
 *
 * APIs are stood in for with page.route; the rules (who may host, raw never deleted
 * before QC, retention, auto-attendance) are in tests/integration/test/phase10.test.ts.
 * The pixel-perfect test draws on the live board and compares its canvas, pixel for
 * pixel, with the playback canvas rebuilt from the strokes the host saved.
 */

const WEB = 'http://localhost:3000';
const REGION = 'http://localhost:4000';
const TENANT_ID = '00000000-0000-4000-8000-000000000101';
const GROUP = '00000000-0000-4000-8000-0000000010a2';
const SUBJECT = '00000000-0000-4000-8000-0000000010a3';
const SLOT = '00000000-0000-4000-8000-0000000010a4';
const SLOT2 = '00000000-0000-4000-8000-0000000010a5';
const SESSION = '00000000-0000-4000-8000-0000000010b1';
const TRACK_BOARD = '00000000-0000-4000-8000-0000000010c1';
const TRACK_CAMERA = '00000000-0000-4000-8000-0000000010c2';
const ME = '00000000-0000-4000-8000-0000000010d1';

const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
async function expectAccessible(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(WCAG).analyze();
  expect(results.violations).toEqual([]);
  // WCAG 1.4.10 reflow: nothing pushes the page wider than the screen.
  const width = page.viewportSize()!.width;
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    width,
  );
}

type Handler = (body: unknown, route: Route) => { status?: number; json?: unknown } | undefined;

async function api(page: Page, handlers: Record<string, Handler>) {
  const cors = {
    'access-control-allow-origin': WEB,
    'access-control-allow-credentials': 'true',
    'access-control-allow-headers': 'content-type, x-eds-csrf, x-tenant-id, x-file-name',
    'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
  };
  await page.route(`${REGION}/**`, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const path = new URL(req.url()).pathname;
    const handler = handlers[`${req.method()} ${path}`];
    const type = req.headers()['content-type'] ?? '';
    const body =
      type.includes('json') && req.postData()
        ? (JSON.parse(req.postData()!) as unknown)
        : undefined;
    const res = handler?.(body, route) ?? {
      status: 404,
      json: { error: { code: 'not_found', message: 'Not found' } },
    };
    return route.fulfill({
      status: res.status ?? (res.json === undefined ? 204 : 200),
      headers: cors,
      contentType: 'application/json',
      body: res.json === undefined ? '' : JSON.stringify(res.json),
    });
  });
}

const word = (singular: string, plural: string) => ({ singular, plural });
const tenantView = (permissions: Record<string, string[]>) => ({
  tenant: {
    id: TENANT_ID,
    name: 'Sunrise School',
    orgType: 'school',
    subscriptionState: 'active',
    country: 'IN',
    timezone: 'Asia/Kolkata',
    currency: 'INR',
    planKey: 'enterprise',
    trialEndsAt: null,
    upgradeRequired: false,
    enabledModules: null,
    terminology: {
      hierarchy: ['class', 'section'],
      kinds: {},
      student: word('Student', 'Students'),
      guardian: word('Parent', 'Parents'),
      staff: word('Staff member', 'Staff'),
      academicYear: word('Academic year', 'Academic years'),
      term: word('Term', 'Terms'),
      lite: false,
    },
  },
  permissions,
  features: {},
  impersonation: null,
});

const TEACHER = {
  'live_classes.join': ['own_classes'],
  'live_classes.host': ['own_classes'],
  'recordings.view': ['own_classes'],
};
const PRINCIPAL = {
  'live_classes.join': ['branch'],
  'live_classes.manage': ['tenant'],
  'recordings.view': ['tenant'],
};
const STUDENT = { 'live_classes.join': ['self'], 'recordings.view': ['self'] };

async function openTenant(page: Page) {
  await page.addInitScript(
    (tenant) => sessionStorage.setItem('eds.tenant', JSON.stringify(tenant)),
    { tenantId: TENANT_ID, name: 'Sunrise School', region: 'in', apiUrl: REGION },
  );
}

const startedAt = new Date(Date.now() - 5 * 60_000).toISOString();
const session = (over: Record<string, unknown> = {}) => ({
  id: SESSION,
  slotId: SLOT,
  groupId: GROUP,
  groupName: 'Class 7 A',
  subjectId: SUBJECT,
  subjectName: 'Mathematics',
  date: '2026-12-24',
  scheduledStart: '09:00',
  scheduledEnd: '09:45',
  status: 'live',
  recording: true,
  recordingNote: null,
  startedAt,
  endedAt: null,
  attendanceStatus: 'pending',
  deleteAt: null,
  mediaDeletedAt: null,
  ...over,
});

const joinAs = (role: 'host' | 'student') => ({
  url: 'local://',
  provider: 'local',
  token: 'local-token',
  identity: ME,
  role,
  session: session(),
});

const stroke = (seq: number, id: string, points: number[], color = '#d32f2f') => ({
  seq,
  t: 1000 * (seq + 1),
  kind: 'stroke',
  id,
  page: 0,
  tool: 'pen',
  color,
  width: 4,
  points,
});

/** Draws one stroke on a canvas with the mouse, from (x0,y0) to (x1,y1) in canvas fractions. */
async function drawLine(page: Page, from: [number, number], to: [number, number]) {
  const canvas = page.getByRole('img', { name: /Whiteboard/ });
  await canvas.scrollIntoViewIfNeeded();
  const box = (await canvas.boundingBox())!;
  const at = (f: [number, number]) =>
    [box.x + box.width * f[0], box.y + box.height * f[1]] as const;
  await page.mouse.move(...at(from));
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) {
    const p: [number, number] = [
      from[0] + ((to[0] - from[0]) * i) / 10,
      from[1] + ((to[1] - from[1]) * i) / 10 + (i % 2 ? 0.02 : 0),
    ];
    await page.mouse.move(...at(p));
  }
  await page.mouse.up();
}

test.describe('live classes', () => {
  test('a teacher sees today’s lessons and starts one', async ({ page }) => {
    await openTenant(page);
    let started: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(TEACHER) }),
      'GET /v1/live/today': () => ({
        json: {
          date: '2026-12-24',
          lessons: [
            {
              slotId: SLOT,
              groupName: 'Class 7 A',
              subjectName: 'Mathematics',
              periodName: 'Period 1',
              startsAt: '09:00',
              endsAt: '09:45',
              canHost: true,
              session: null,
            },
            {
              slotId: SLOT2,
              groupName: 'Class 8 B',
              subjectName: 'Science',
              periodName: 'Period 2',
              startsAt: '10:00',
              endsAt: '10:45',
              canHost: false,
              session: session({ slotId: SLOT2 }),
            },
          ],
        },
      }),
      'GET /v1/live/recordings': () => ({
        json: {
          recordings: [
            {
              ...session({ status: 'ended', endedAt: startedAt, deleteAt: '2027-03-24' }),
              state: 'ready',
              daysLeft: 9,
              tier: 'hot',
            },
          ],
        },
      }),
      'GET /v1/live/settings': () => ({
        json: {
          autoAttendance: true,
          minPresencePercent: 50,
          lateAfterMinutes: 10,
          recordByDefault: false,
          audioKbps: 32,
          canManage: false,
        },
      }),
      'POST /v1/live/sessions': (b) => {
        started = b;
        return { json: session() };
      },
    });
    await page.goto(`${WEB}/live`);
    await expect(page.getByRole('heading', { name: "Today's lessons" })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Join class' })).toBeVisible();
    await expect(page.getByText('9 days left')).toBeVisible();
    // The organisation records by default off, so the box starts unticked.
    await expect(page.getByLabel('Record this class')).not.toBeChecked();
    await expectAccessible(page);
    await page.getByLabel('Record this class').check();
    await page.getByRole('button', { name: 'Start class' }).click();
    await expect(page).toHaveURL(new RegExp(`/live/room\\?id=${SESSION}`));
    expect(started).toEqual({ slotId: SLOT, record: true });
  });

  test('managers see storage per lecture hour against the target, quality and settings', async ({
    page,
  }) => {
    await openTenant(page);
    let saved: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(PRINCIPAL) }),
      'GET /v1/live/today': () => ({ json: { date: '2026-12-24', lessons: [] } }),
      'GET /v1/live/recordings': () => ({ json: { recordings: [] } }),
      'GET /v1/live/storage': () => ({
        json: {
          usedBytes: 42_000_000_000,
          quotaBytes: 100 * 1024 ** 3,
          media: { rawBytes: 1_900_000_000, encodedBytes: 30_000_000_000 },
          perLectureHour: {
            hours: 120.5,
            perHour: {
              board: 70_000_000,
              camera: 150_000_000,
              audio: 14_000_000,
              data: 1_000_000,
              total: 235_000_000,
            },
            target: {
              board: 90_000_000,
              camera: 180_000_000,
              audio: 20_000_000,
              data: 10_000_000,
              total: 300_000_000,
            },
            withinTarget: true,
          },
        },
      }),
      'GET /v1/live/quality': () => ({
        json: {
          days: 30,
          classes: 40,
          samples: 900,
          joins: 300,
          joinMsP50: 1800,
          joinMsP95: 3900,
          joinTargetMs: 5000,
          joinWithinTarget: true,
          packetLossAvg: 0.6,
          packetLossP95: 2.1,
          bitrateKbpsAvg: 820,
          rttMsP95: 140,
        },
      }),
      'GET /v1/live/settings': () => ({
        json: {
          autoAttendance: true,
          minPresencePercent: 50,
          lateAfterMinutes: 10,
          recordByDefault: true,
          audioKbps: 32,
          canManage: true,
        },
      }),
      'PUT /v1/live/settings': (b) => {
        saved = b;
        return { json: { ...(b as object), canManage: true } };
      },
    });
    await page.goto(`${WEB}/live`);
    await expect(page.getByText('No lessons for you today.')).toBeVisible();
    const table = page.getByRole('table');
    await expect(table.getByRole('row', { name: /Total 235 MB 300 MB/ })).toBeVisible();
    await expect(page.getByText('Within the target.')).toBeVisible();
    await expect(page.getByText(/95th percentile 3900 ms \(target under 5000 ms\)/)).toBeVisible();
    await expectAccessible(page);
    await page.getByLabel('Present if in the class for at least (%)').fill('60');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Settings saved.')).toBeVisible();
    expect(saved).toEqual({
      autoAttendance: true,
      minPresencePercent: 60,
      lateAfterMinutes: 10,
      recordByDefault: true,
      audioKbps: 32,
    });
  });

  test('a student sees the host’s board and chats, without drawing tools', async ({ page }) => {
    await openTenant(page);
    const chat: unknown[] = [];
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(STUDENT) }),
      [`POST /v1/live/sessions/${SESSION}/join`]: () => ({ json: joinAs('student') }),
      [`POST /v1/live/sessions/${SESSION}/presence`]: () => undefined,
      [`POST /v1/live/sessions/${SESSION}/quality`]: () => undefined,
      [`GET /v1/live/sessions/${SESSION}/board`]: () => ({
        json: {
          events: [
            stroke(0, 'stroke-aaaa01', [200, 200, 0, 600, 400, 50, 900, 300, 90]),
            stroke(1, 'stroke-aaaa02', [300, 700, 0, 1200, 750, 80], '#1565c0'),
          ],
          more: false,
        },
      }),
      [`GET /v1/live/sessions/${SESSION}/chat`]: () => ({ json: { messages: chat } }),
      [`POST /v1/live/sessions/${SESSION}/chat`]: (b) => {
        const m = {
          id: `m${chat.length}`,
          author: 'Aarav Shah',
          body: (b as { body: string }).body,
          t: 1000,
          sentAt: new Date().toISOString(),
        };
        chat.push({ ...m, mine: true });
        return { json: m };
      },
    });
    await page.goto(`${WEB}/live/room?id=${SESSION}`);
    await expect(page.getByRole('heading', { name: 'Mathematics · Class 7 A' })).toBeVisible();
    await expect(page.getByText('Board and chat only', { exact: false }).first()).toBeVisible();
    await expect(page.getByRole('img', { name: 'Whiteboard, page 1, 2 strokes' })).toBeVisible();
    await expect(page.getByRole('toolbar')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'End class' })).toHaveCount(0);
    await page.getByLabel('Message').fill('Is this x squared?');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByRole('log').getByText('Is this x squared?')).toBeVisible();
    await expectAccessible(page);
  });

  test('the board plays back pixel for pixel as it was drawn live', async ({ page }) => {
    await openTenant(page);
    const saved: Array<Record<string, unknown>> = [];
    let ended = false;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(TEACHER) }),
      [`POST /v1/live/sessions/${SESSION}/join`]: () => ({ json: joinAs('host') }),
      [`POST /v1/live/sessions/${SESSION}/presence`]: () => undefined,
      [`POST /v1/live/sessions/${SESSION}/quality`]: () => undefined,
      [`GET /v1/live/sessions/${SESSION}/board`]: () => ({ json: { events: saved, more: false } }),
      [`GET /v1/live/sessions/${SESSION}/chat`]: () => ({ json: { messages: [] } }),
      [`POST /v1/live/sessions/${SESSION}/board`]: (b) => {
        saved.push(...(b as { events: Array<Record<string, unknown>> }).events);
        return { json: { saved: saved.length } };
      },
      [`POST /v1/live/sessions/${SESSION}/end`]: () => {
        ended = true;
        return { json: { status: 'ended', attendance: 'applied' } };
      },
      'GET /v1/live/today': () => ({ json: { date: '2026-12-24', lessons: [] } }),
      'GET /v1/live/recordings': () => ({ json: { recordings: [] } }),
      [`GET /v1/live/sessions/${SESSION}/playback`]: () => ({
        json: {
          session: session({ status: 'ended', endedAt: new Date().toISOString() }),
          canManage: false,
          segments: [],
          tracks: [],
          daysLeft: 89,
        },
      }),
    });
    await page.goto(`${WEB}/live/room?id=${SESSION}`);
    await expect(page.getByRole('toolbar', { name: 'Whiteboard tools' })).toBeVisible();
    await expectAccessible(page);

    await drawLine(page, [0.1, 0.2], [0.6, 0.5]);
    await page.getByLabel('Colour').selectOption({ label: 'Blue' });
    await page.getByLabel('Width').selectOption('8');
    await drawLine(page, [0.2, 0.8], [0.9, 0.3]);
    await page.getByLabel('Tool', { exact: true }).selectOption('highlighter');
    await drawLine(page, [0.15, 0.55], [0.85, 0.6]);
    await drawLine(page, [0.5, 0.1], [0.5, 0.9]);
    // Undo removes the last stroke (an erase event, replayed the same way).
    await page.getByRole('button', { name: 'Undo' }).click();
    const live = page.getByRole('img', { name: 'Whiteboard, page 1, 3 strokes' });
    await expect(live).toBeVisible();

    // Everything drawn reaches the server within one 2-second batch.
    await expect.poll(() => saved.length, { timeout: 6000 }).toBe(5);
    expect(saved.map((e) => e.kind)).toEqual(['stroke', 'stroke', 'stroke', 'stroke', 'erase']);
    expect(saved.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4]);
    const first = saved[0]!.points as number[];
    expect(first.length % 3).toBe(0);
    // Points are kept to a tenth of a board unit.
    for (let i = 0; i < first.length; i += 3)
      expect(Math.round(first[i]! * 10)).toBe(first[i]! * 10);

    const livePixels = await live.evaluate((c) => (c as HTMLCanvasElement).toDataURL('image/png'));

    await page.getByRole('button', { name: 'End class' }).click();
    await expect(page).toHaveURL(/\/live$/);
    expect(ended).toBe(true);

    await page.goto(`${WEB}/live/watch?id=${SESSION}`);
    await expect(page.getByText('This recording is deleted in 89 days.')).toBeVisible();
    const slider = page.getByRole('slider', { name: 'Position' });
    await slider.focus();
    await page.keyboard.press('End');
    const played = page.getByRole('img', { name: /Whiteboard at/ });
    await expect(played).toHaveAttribute('data-strokes', '3');
    const playedPixels = await played.evaluate((c) =>
      (c as HTMLCanvasElement).toDataURL('image/png'),
    );
    expect(playedPixels.length).toBeGreaterThan(5000);
    expect(playedPixels).toBe(livePixels);

    // At the start of the class nothing had been drawn yet.
    await page.keyboard.press('Home');
    await expect(played).toHaveAttribute('data-strokes', '0');
    await expectAccessible(page);
  });

  test('a manager zooms the board, sees each track’s checks and retries a failed one', async ({
    page,
  }) => {
    await openTenant(page);
    let retried = false;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(PRINCIPAL) }),
      [`GET /v1/live/sessions/${SESSION}/board`]: () => ({
        json: {
          events: [stroke(0, 'stroke-bbbb01', [100, 100, 0, 1800, 1000, 500])],
          more: false,
        },
      }),
      [`GET /v1/live/sessions/${SESSION}/chat`]: () => ({
        json: {
          messages: [
            { id: 'c1', author: 'Ms Rao', body: 'Welcome', t: 0, sentAt: startedAt },
            { id: 'c2', author: 'Aarav', body: 'Later question', t: 600_000, sentAt: startedAt },
          ],
        },
      }),
      [`GET /v1/live/sessions/${SESSION}/playback`]: () => ({
        json: {
          session: session({ status: 'ended', endedAt: startedAt }),
          canManage: true,
          segments: [],
          tracks: [
            {
              id: TRACK_BOARD,
              kind: 'board',
              source: 'whiteboard',
              status: 'ready',
              qcStatus: 'passed',
              qcReasons: [],
              encodedBytes: 21_000_000,
              rawBytes: null,
              rawDeleted: true,
              vmaf: 95.2,
              sharpness: 0.97,
              error: null,
            },
            {
              id: TRACK_CAMERA,
              kind: 'camera',
              source: 'camera',
              status: 'qc_failed',
              qcStatus: 'failed',
              qcReasons: ['vmaf mean 61.0 below 80'],
              encodedBytes: null,
              rawBytes: 640_000_000,
              rawDeleted: false,
              vmaf: 61,
              sharpness: null,
              error: null,
            },
          ],
          daysLeft: 5,
        },
      }),
      [`POST /v1/live/sessions/${SESSION}/tracks/${TRACK_CAMERA}/retry`]: () => {
        retried = true;
        return { json: { status: 'raw_ready' } };
      },
    });
    await page.goto(`${WEB}/live/watch?id=${SESSION}`);
    await expect(page.getByText('This recording is deleted in 5 days.')).toBeVisible();
    await expect(page.getByText('Failed the quality check (raw file kept)')).toBeVisible();
    await expect(page.getByText(/raw deleted after the check passed/)).toBeVisible();
    await expect(page.getByText('Check results: vmaf mean 61.0 below 80')).toBeVisible();
    await expect(page.getByRole('log').getByText('Welcome')).toBeVisible();
    await expect(page.getByRole('log').getByText('Later question')).toHaveCount(0);

    await page.getByRole('button', { name: 'Zoom in' }).click();
    await page.getByRole('button', { name: 'Zoom in' }).click();
    await expect(page.getByText('225%')).toBeVisible();
    await page.getByRole('button', { name: 'Move right' }).click();
    for (let i = 0; i < 2; i++) await page.getByRole('button', { name: 'Zoom in' }).click();
    await expect(page.getByText('400%')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Zoom in' })).toBeDisabled();
    await expectAccessible(page);

    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByText('Sent for another encode.')).toBeVisible();
    expect(retried).toBe(true);
    await page.getByRole('button', { name: 'Fit board' }).click();
    await expect(page.getByText('100%')).toBeVisible();
  });
});
