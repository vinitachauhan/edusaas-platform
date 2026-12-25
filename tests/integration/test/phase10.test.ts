import { createHash } from 'node:crypto';
import { AccessToken, TokenVerifier } from 'livekit-server-sdk';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type RegionDatabase } from '@edusaas/db';
import { type ObjectStorage } from '@edusaas/storage';
import { LiveClockService } from '../../../apps/api/src/live/live-clock.service';
import { LIVE_GATEWAY, type LocalLiveGateway } from '../../../apps/api/src/live/live-gateway';
import { STORAGE } from '../../../apps/api/src/infra/storage';
import { MediaPipeline } from '../../../apps/media-worker/src/pipeline';
import { SimulatedTranscoder } from '../../../apps/media-worker/src/transcoder';
import {
  api,
  mfaSession,
  otpLogin,
  regionSession,
  type SchoolFixture,
  seedSchool,
  startWorld,
  type World,
} from '../src/harness';

type Client = ReturnType<typeof api>;

const TZ = 'Asia/Kolkata';
const DAY = 86_400_000;
const todayIn = (tz: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const weekdayOf = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay() || 7;

/**
 * Phase 10 (ADR 0012): live classes on timetable lessons, signed LiveKit webhooks and
 * per-track egress, the whiteboard, auto-attendance, the encode/QC pipeline (a raw
 * file is never deleted before QC passes), playback links, quality and storage
 * figures, and the retention timeline.
 */
describe('Phase 10: live classes and the video pipeline', () => {
  let world: World;
  let school: SchoolFixture;
  let other: SchoolFixture;
  let owner: Client;
  let ownerOther: Client;
  let meera: Client; // subject teacher, 8A maths: hosts
  let sunil: Client; // subject teacher, 8B maths: may not host 8A
  let child: Client; // student in 8A with an account
  let gateway: LocalLiveGateway;
  let storage: ObjectStorage;
  let pipelineDb: ReturnType<typeof createDb<RegionDatabase>>;
  const today = todayIn(TZ);
  const weekday = weekdayOf(today);
  type Known =
    | 'meera'
    | 'sunil'
    | 'childMember'
    | 'meeraMember'
    | 'slot1'
    | 'slot2'
    | 's1'
    | 's2'
    | 'cameraTrack'
    | 'boardTrack'
    | 'audioTrack';
  // Filled in by the setup and earlier steps; egress ids are keyed by track sid.
  const ids = {} as Record<Known, string> & Record<string, string>;

  const clock = () => world.regions.in.app.get(LiveClockService);
  const sys = <T>(fn: Parameters<World['regions']['in']['asSystem']>[1]) =>
    world.regions.in.asSystem(school.tenantId, fn) as Promise<T>;

  /** A LiveKit webhook, signed the way LiveKit signs it (a JWT carrying the body's SHA-256). */
  async function webhook(event: Record<string, unknown>, status = 200, secret = 'secret') {
    const body = JSON.stringify({
      id: `EV_${Math.random()}`,
      createdAt: String(Math.floor(Date.now() / 1000)),
      ...event,
    });
    const at = new AccessToken('devkey', secret);
    at.sha256 = createHash('sha256').update(body).digest('base64');
    return request(world.regions.in.url)
      .post('/v1/live-webhook')
      .set('authorization', await at.toJwt())
      .set('content-type', 'application/webhook+json')
      .send(body)
      .expect(status);
  }

  const track = (sid: string, source: string, name = '') => ({
    sid,
    source,
    name,
    type: source === 'MICROPHONE' ? 'AUDIO' : 'VIDEO',
  });

  function pipeline(transcoder = new SimulatedTranscoder()) {
    return new MediaPipeline({
      db: pipelineDb,
      storage,
      transcoder,
      profile: { encoder: 'svt', cameraCodec: 'av1', audioKbps: 40 },
      workDir: `${process.env.TEMP ?? '/tmp'}/edusaas-media-test`,
      workerId: 'test',
    });
  }

  async function member(email: string, staffId: string, roleId: string, scope: object) {
    await owner
      .post(`/v1/staff/${staffId}/invite`, { roleId, scope, identifier: email })
      .expect(201);
    return api(
      world,
      'in',
      await regionSession(world, await otpLogin(world, email), 'in'),
      school.tenantId,
    );
  }

  beforeAll(async () => {
    world = await startWorld();
    school = await seedSchool(world.regions.in, 'p10school', 'owner@p10school.test');
    other = await seedSchool(world.regions.in, 'p10other', 'owner@p10other.test');
    owner = api(
      world,
      'in',
      (await mfaSession(world, school.ownerEmail, 'in')).token,
      school.tenantId,
    );
    ownerOther = api(
      world,
      'in',
      (await mfaSession(world, other.ownerEmail, 'in')).token,
      other.tenantId,
    );
    gateway = world.regions.in.app.get(LIVE_GATEWAY);
    storage = world.regions.in.app.get(STORAGE);
    pipelineDb = createDb<RegionDatabase>({
      connectionString: world.regions.in.db.url('edusaas_app'),
      datesAsText: true,
    });
    await sys((trx) =>
      trx
        .updateTable('app.branch')
        .set({ working_days: [1, 2, 3, 4, 5, 6, 7] })
        .execute(),
    );
    await owner
      .post('/v1/academic-years', {
        name: 'This year',
        startsOn: addDays(today, -200),
        endsOn: addDays(today, 200),
        isCurrent: true,
      })
      .expect(201);
    await owner
      .patch('/v1/attendance/settings', { dailyLockTime: '23:59', periodLockMinutes: 10080 })
      .expect(200);
    const bells = await owner
      .post('/v1/bell-schedules', {
        branchId: school.mainBranch,
        name: 'Every day',
        days: [1, 2, 3, 4, 5, 6, 7],
      })
      .expect(201);
    await owner
      .put(`/v1/bell-schedules/${bells.body.id}/periods`, {
        periods: [
          { name: 'Period 1', startsAt: '08:00', endsAt: '08:45' },
          { name: 'Period 2', startsAt: '08:45', endsAt: '09:30' },
        ],
      })
      .expect(200);
    const sched = await owner.get(`/v1/bell-schedules?branchId=${school.mainBranch}`).expect(200);
    const periods = sched.body[0].periods as { id: string; name: string }[];
    const staff = async (fullName: string, email: string) =>
      (
        await owner
          .post('/v1/staff', {
            fullName,
            email,
            branchId: school.mainBranch,
            subjectIds: [school.maths],
          })
          .expect(201)
      ).body.id as string;
    ids.meera = await staff('Meera Iyer', 'meera@p10school.test');
    ids.sunil = await staff('Sunil Das', 'sunil@p10school.test');
    meera = await member('meera@p10school.test', ids.meera, school.roleIds.subject_teacher!, {
      type: 'subject_in_group',
      groupId: school.section8A,
      subjectId: school.maths,
    });
    sunil = await member('sunil@p10school.test', ids.sunil, school.roleIds.subject_teacher!, {
      type: 'subject_in_group',
      groupId: school.section8B,
      subjectId: school.maths,
    });
    for (const [key, period] of [
      ['slot1', 'Period 1'],
      ['slot2', 'Period 2'],
    ] as const)
      ids[key] = (
        await owner
          .post('/v1/timetable/slots', {
            groupId: school.section8A,
            weekday,
            periodId: periods.find((p) => p.name === period)!.id,
            subjectId: school.maths,
            staffId: ids.meera,
          })
          .expect(201)
      ).body.id;
    await owner
      .post(`/v1/students/${school.child}/invite`, { identifier: 'aarav@p10school.test' })
      .expect(201);
    child = api(
      world,
      'in',
      await regionSession(world, await otpLogin(world, 'aarav@p10school.test'), 'in'),
      school.tenantId,
    );
    ids.childMember = (
      await sys<{ membership_id: string }>((trx) =>
        trx
          .selectFrom('app.student')
          .select('membership_id')
          .where('id', '=', school.child)
          .executeTakeFirstOrThrow(),
      )
    ).membership_id;
    ids.meeraMember = (
      await sys<{ membership_id: string }>((trx) =>
        trx
          .selectFrom('app.staff')
          .select('membership_id')
          .where('id', '=', ids.meera)
          .executeTakeFirstOrThrow(),
      )
    ).membership_id;
  });
  afterAll(async () => {
    await pipelineDb?.destroy();
    await world?.close();
  });

  describe('system lookups', () => {
    it('the tenant-finding functions see past forced RLS (they returned nothing before Phase 10)', async () => {
      await sys((trx) =>
        trx
          .insertInto('app.notification')
          .values({
            tenant_id: school.tenantId,
            kind: 'notice',
            channel: 'email',
            params: '{}',
            dedupe_key: 'p10-lookup-check',
          })
          .execute(),
      );
      const { sql: q } = await import('kysely');
      const r = await q<{ tenant_id: string }>`select * from app.pending_notifications()`.execute(
        pipelineDb,
      );
      expect(r.rows.map((x) => x.tenant_id)).toContain(school.tenantId);
      await sys((trx) =>
        trx.deleteFrom('app.notification').where('dedupe_key', '=', 'p10-lookup-check').execute(),
      );
      // The application role itself still sees only the tenant it is bound to.
      const direct = await q<{ n: string }>`select count(*) n from app.notification`.execute(
        pipelineDb,
      );
      expect(Number(direct.rows[0]!.n)).toBe(0);
    });
  });

  describe('starting and joining', () => {
    it("lists today's lessons for the teacher and the student", async () => {
      const t = await meera.get('/v1/live/today').expect(200);
      expect(
        t.body.lessons.map((l: { slotId: string; canHost: boolean }) => [l.slotId, l.canHost]),
      ).toEqual([
        [ids.slot1, true],
        [ids.slot2, true],
      ]);
      const s = await child.get('/v1/live/today').expect(200);
      expect(s.body.lessons).toHaveLength(2);
      expect(s.body.lessons[0]).toMatchObject({
        canHost: false,
        session: null,
        subjectName: 'Mathematics',
      });
    });

    it('only the teacher of the lesson (or a host over it) may start it', async () => {
      await child.post('/v1/live/sessions', { slotId: ids.slot1 }).expect(403);
      await sunil.post('/v1/live/sessions', { slotId: ids.slot1 }).expect(403);
      // The other organisation's owner holds no host permission (and the lesson is not theirs).
      await ownerOther.post('/v1/live/sessions', { slotId: ids.slot1 }).expect(403);
    });

    it('the teacher starts the class: a room, a recorded session and a host token', async () => {
      const r = await meera.post('/v1/live/sessions', { slotId: ids.slot1 }).expect(200);
      ids.s1 = r.body.session.id;
      expect(r.body).toMatchObject({ role: 'host', provider: 'local', identity: ids.meeraMember });
      expect(r.body.session).toMatchObject({
        status: 'live',
        recording: true,
        recordingNote: null,
        date: today,
      });
      expect(gateway.rooms.has(ids.s1)).toBe(true);
      const claims = await new TokenVerifier('devkey', 'secret').verify(r.body.token);
      expect(claims.video).toMatchObject({
        room: ids.s1,
        roomJoin: true,
        canPublishData: true,
        roomAdmin: true,
      });
      expect(claims.video!.canPublishSources).toHaveLength(3);
      // Starting again rejoins the same class.
      const again = await meera.post('/v1/live/sessions', { slotId: ids.slot1 }).expect(200);
      expect(again.body.session.id).toBe(ids.s1);
    });

    it('a student joins with a token that may publish only the microphone', async () => {
      const r = await child.post(`/v1/live/sessions/${ids.s1}/join`).expect(200);
      expect(r.body).toMatchObject({ role: 'student', identity: ids.childMember });
      const claims = await new TokenVerifier('devkey', 'secret').verify(r.body.token);
      expect(claims.video).toMatchObject({
        room: ids.s1,
        roomAdmin: false,
        canUpdateOwnMetadata: false,
      });
      expect(claims.video!.canPublishSources).toHaveLength(1);
      await ownerOther.post(`/v1/live/sessions/${ids.s1}/join`).expect(404);
      await sunil.post(`/v1/live/sessions/${ids.s1}/join`).expect(403);
    });

    it("measures the API's share of joining (exit criterion: under 5 s at p95)", async () => {
      const times: number[] = [];
      for (let i = 0; i < 40; i++) {
        const t0 = performance.now();
        await child.post(`/v1/live/sessions/${ids.s1}/join`).expect(200);
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);
      const p95 = times[Math.ceil(times.length * 0.95) - 1]!;
      console.log(
        `[phase10] join API p95 ${p95.toFixed(1)} ms, median ${times[20]!.toFixed(1)} ms`,
      );
      expect(p95).toBeLessThan(1000);
    });
  });

  describe('webhooks and egress', () => {
    it('refuses an unsigned or wrongly signed webhook', async () => {
      const body = JSON.stringify({ event: 'room_finished', room: { name: ids.s1 } });
      await request(world.regions.in.url)
        .post('/v1/live-webhook')
        .set('content-type', 'application/webhook+json')
        .send(body)
        .expect(401);
      await webhook({ event: 'room_finished', room: { name: ids.s1 } }, 401, 'not-the-secret');
      const s = await sys<{ status: string }>((trx) =>
        trx
          .selectFrom('app.live_session')
          .select('status')
          .where('id', '=', ids.s1)
          .executeTakeFirstOrThrow(),
      );
      expect(s.status).toBe('live');
    });

    it('records presence from participant events', async () => {
      await webhook({
        event: 'participant_joined',
        room: { name: ids.s1 },
        participant: { identity: ids.childMember },
      });
      await webhook({
        event: 'participant_joined',
        room: { name: ids.s1 },
        participant: { identity: ids.childMember },
      });
      const rows = await sys<{ role: string; student_id: string }[]>((trx) =>
        trx
          .selectFrom('app.live_presence')
          .select(['role', 'student_id'])
          .where('session_id', '=', ids.s1)
          .execute(),
      );
      expect(rows).toEqual([{ role: 'student', student_id: school.child }]);
    });

    it("starts one Track Egress per host track, never for a student's microphone", async () => {
      await webhook({
        event: 'participant_joined',
        room: { name: ids.s1 },
        participant: { identity: ids.meeraMember },
      });
      const pub = (identity: string, t: object) =>
        webhook({
          event: 'track_published',
          room: { name: ids.s1 },
          participant: { identity },
          track: t,
        });
      await pub(ids.meeraMember, track('TR_board', 'SCREEN_SHARE', 'whiteboard'));
      await pub(ids.meeraMember, track('TR_cam', 'CAMERA'));
      await pub(ids.meeraMember, track('TR_mic', 'MICROPHONE'));
      await pub(ids.meeraMember, track('TR_cam', 'CAMERA')); // delivered twice
      await pub(ids.childMember, track('TR_kid', 'MICROPHONE'));
      const tracks = await sys<
        { kind: string; source: string; egress_id: string; status: string; track_sid: string }[]
      >((trx) =>
        trx
          .selectFrom('app.media_track')
          .select(['kind', 'source', 'egress_id', 'status', 'track_sid'])
          .where('session_id', '=', ids.s1)
          .orderBy('track_sid')
          .execute(),
      );
      expect(tracks.map((t) => [t.track_sid, t.kind, t.source, t.status])).toEqual([
        ['TR_board', 'board', 'whiteboard', 'recording'],
        ['TR_cam', 'camera', 'camera', 'recording'],
        ['TR_mic', 'audio', 'microphone', 'recording'],
      ]);
      expect([...gateway.egress.values()].map((e) => e.trackSid).sort()).toEqual([
        'TR_board',
        'TR_cam',
        'TR_mic',
      ]);
      for (const t of tracks) ids[t.track_sid] = t.egress_id;
    });

    it('a finished egress makes the raw file ready, with its size and length', async () => {
      for (const [sid, bytes] of [
        ['TR_board', 64_000],
        ['TR_cam', 160_000],
        ['TR_mic', 16_000],
      ] as const) {
        const e = gateway.egress.get(ids[sid]!)!;
        const filename = `${e.key}.webm`;
        await storage.put(filename, Buffer.alloc(bytes, 3), { contentType: 'video/webm' });
        const ms = (v: number) => String(BigInt(v) * 1_000_000n);
        await webhook({
          event: 'egress_ended',
          egressInfo: {
            egressId: ids[sid],
            roomName: ids.s1,
            status: 'EGRESS_COMPLETE',
            fileResults: [
              {
                filename,
                size: String(bytes),
                duration: ms(2_400_000),
                startedAt: ms(Date.now() - 2_400_000),
                endedAt: ms(Date.now()),
              },
            ],
          },
        });
      }
      const tracks = await sys<
        { status: string; raw_bytes: string; raw_duration_ms: number; raw_key: string }[]
      >((trx) =>
        trx
          .selectFrom('app.media_track')
          .select(['status', 'raw_bytes', 'raw_duration_ms', 'raw_key'])
          .where('session_id', '=', ids.s1)
          .execute(),
      );
      expect(
        tracks.every(
          (t) =>
            t.status === 'raw_ready' &&
            t.raw_duration_ms === 2_400_000 &&
            t.raw_key.endsWith('.webm'),
        ),
      ).toBe(true);
    });
  });

  describe('whiteboard and chat', () => {
    const stroke = (seq: number, id: string) => ({
      seq,
      t: 1000 * seq,
      kind: 'stroke',
      id,
      page: 0,
      tool: 'pen',
      color: '#111111',
      width: 4,
      points: [10.04, 20.06, 0, 2000, 30, 40],
    });

    it('the host saves strokes in batches; a retried batch writes nothing twice', async () => {
      const a = await meera
        .post(`/v1/live/sessions/${ids.s1}/board`, {
          events: [stroke(0, 'stroke-0'), stroke(1, 'stroke-1')],
        })
        .expect(200);
      expect(a.body).toEqual({ saved: 2, received: 2 });
      const b = await meera
        .post(`/v1/live/sessions/${ids.s1}/board`, {
          events: [
            stroke(1, 'stroke-1'),
            { seq: 2, t: 2500, kind: 'erase', id: 'stroke-0', page: 0 },
          ],
        })
        .expect(200);
      expect(b.body).toEqual({ saved: 1, received: 2 });
      await child
        .post(`/v1/live/sessions/${ids.s1}/board`, { events: [stroke(9, 'stroke-9')] })
        .expect(403);
      await meera
        .post(`/v1/live/sessions/${ids.s1}/board`, {
          events: [{ ...stroke(3, 'x'), color: 'red' }],
        })
        .expect(400);
    });

    it('late joiners read the board, points rounded and clamped into board space', async () => {
      const r = await child.get(`/v1/live/sessions/${ids.s1}/board?after=-1`).expect(200);
      expect(r.body.events.map((e: { seq: number }) => e.seq)).toEqual([0, 1, 2]);
      expect(r.body.events[0].points).toEqual([10, 20.1, 0, 1920, 30, 40]);
      const after = await child.get(`/v1/live/sessions/${ids.s1}/board?after=1`).expect(200);
      expect(after.body.events).toHaveLength(1);
    });

    it('participants chat', async () => {
      await child
        .post(`/v1/live/sessions/${ids.s1}/chat`, { body: 'Can you repeat the last step?' })
        .expect(200);
      const c = await meera.get(`/v1/live/sessions/${ids.s1}/chat`).expect(200);
      expect(c.body.messages).toHaveLength(1);
      expect(c.body.messages[0]).toMatchObject({
        body: 'Can you repeat the last step?',
        mine: false,
      });
      await sunil.post(`/v1/live/sessions/${ids.s1}/chat`, { body: 'hi' }).expect(403);
    });

    it('clients report quality; the summary gives join p95 against the 5 s target', async () => {
      for (const joinMs of [900, 1100, 1300, 6200])
        await child
          .post(`/v1/live/sessions/${ids.s1}/quality`, {
            joinMs,
            packetLossPct: 1.5,
            bitrateKbps: 1200,
            rttMs: 80,
          })
          .expect(204);
      const q = await meera.get(`/v1/live/sessions/${ids.s1}/quality`).expect(200);
      expect(q.body).toMatchObject({
        samples: 4,
        joinMsP50: 1100,
        joinMsP95: 6200,
        joinTargetMs: 5000,
        joinWithinTarget: false,
        participants: 2,
      });
      await child.get(`/v1/live/sessions/${ids.s1}/quality`).expect(403);
    });
  });

  describe('ending and auto-attendance', () => {
    it('ends the class, keeps a manual mark, marks the rest from presence', async () => {
      // A 40-minute class: Aarav was in for 38 minutes; Diya was marked excused by hand.
      const start = new Date(Date.now() - 40 * 60_000);
      await sys((trx) =>
        trx
          .updateTable('app.live_session')
          .set({ started_at: start })
          .where('id', '=', ids.s1)
          .execute(),
      );
      await sys((trx) =>
        trx
          .updateTable('app.live_presence')
          .set({ joined_at: new Date(start.getTime() + 2 * 60_000) })
          .where('session_id', '=', ids.s1)
          .where('student_id', '=', school.child)
          .execute(),
      );
      await meera
        .put('/v1/attendance/sessions', {
          kind: 'period',
          slotId: ids.slot1,
          date: today,
          baseVersion: null,
          records: [{ studentId: school.classmate, status: 'excused' }],
        })
        .expect(200);
      await child.post(`/v1/live/sessions/${ids.s1}/end`).expect(403);
      const r = await meera.post(`/v1/live/sessions/${ids.s1}/end`).expect(200);
      expect(r.body).toEqual({ status: 'ended', attendance: 'applied' });
      expect(gateway.rooms.has(ids.s1)).toBe(false);
      const reg = await meera
        .get(`/v1/attendance/register?kind=period&slotId=${ids.slot1}&date=${today}`)
        .expect(200);
      const by = Object.fromEntries(
        reg.body.students.map((s: { id: string; status: string }) => [s.id, s.status]),
      );
      expect(by).toEqual({ [school.child]: 'present', [school.classmate]: 'excused' });
      const src = await sys<{ student_id: string; source: string }[]>((trx) =>
        trx.selectFrom('app.attendance_record').select(['student_id', 'source']).execute(),
      );
      expect(Object.fromEntries(src.map((s) => [s.student_id, s.source]))).toEqual({
        [school.child]: 'live',
        [school.classmate]: 'manual',
      });
      const s = await sys<{ delete_at: Date; ended_at: Date; attendance_status: string }>((trx) =>
        trx
          .selectFrom('app.live_session')
          .select(['delete_at', 'ended_at', 'attendance_status'])
          .where('id', '=', ids.s1)
          .executeTakeFirstOrThrow(),
      );
      expect(s.delete_at.getTime() - s.ended_at.getTime()).toBe(90 * DAY);
      await child.post(`/v1/live/sessions/${ids.s1}/join`).expect(409);
    });
  });

  describe('encode, QC and raw deletion', () => {
    it('board and audio pass and lose their raw files; the camera fails QC and keeps it', async () => {
      const stats = await pipeline(
        new SimulatedTranscoder({
          vmafMean: 95,
          vmafP5: 90,
          sharpness: 0.97,
          failKinds: ['camera'],
        }),
      ).runOnce();
      expect(stats).toMatchObject({ processed: 3, ready: 2, qcFailed: 1, errors: 0 });
      const tracks = await sys<
        {
          id: string;
          kind: string;
          status: string;
          qc_status: string;
          raw_key: string | null;
          raw_deleted_at: Date | null;
          encoded_key: string | null;
          encoded_bytes: string | null;
          codec: string | null;
          qc_reasons: string[];
        }[]
      >((trx) =>
        trx
          .selectFrom('app.media_track')
          .selectAll()
          .where('session_id', '=', ids.s1)
          .orderBy('kind')
          .execute(),
      );
      const [audio, board, camera] = tracks;
      for (const t of [audio!, board!]) {
        expect(t).toMatchObject({ status: 'ready', qc_status: 'passed', raw_key: null });
        expect(t.raw_deleted_at).not.toBeNull();
        expect(Number(t.encoded_bytes)).toBeGreaterThan(0);
        expect(await storage.size(`${t.encoded_key}master.m3u8`)).toBeGreaterThan(0);
      }
      expect(audio!.codec).toBe('opus/40k');
      expect(board!.codec).toBe('av1/svt');
      expect(camera).toMatchObject({
        status: 'qc_failed',
        qc_status: 'failed',
        raw_deleted_at: null,
      });
      expect(camera!.qc_reasons).toContain('vmaf_low');
      expect(await storage.size(camera!.raw_key!)).toBe(160_000);
      ids.cameraTrack = camera!.id;
      ids.boardTrack = board!.id;
      ids.audioTrack = audio!.id;
      // The raw files that passed are gone from storage.
      const egressKeys = [...gateway.egress.values()].map((e) => `${e.key}.webm`);
      const sizes = await Promise.all(egressKeys.map((k) => storage.size(k)));
      expect(sizes.filter((s) => s !== null)).toEqual([160_000]);
    });

    it('the database refuses to record a raw deletion before QC passes, and keeps track rows', async () => {
      await expect(
        sys((trx) =>
          trx
            .updateTable('app.media_track')
            .set({ raw_deleted_at: new Date() })
            .where('id', '=', ids.cameraTrack!)
            .execute(),
        ),
      ).rejects.toThrow(/media_track_raw_after_qc/);
      await expect(
        sys((trx) =>
          trx
            .updateTable('app.media_track')
            .set({ status: 'ready' })
            .where('id', '=', ids.cameraTrack!)
            .execute(),
        ),
      ).rejects.toThrow(/check constraint/);
      await expect(
        sys((trx) =>
          trx.deleteFrom('app.media_track').where('id', '=', ids.cameraTrack!).execute(),
        ),
      ).rejects.toThrow(/permission denied/);
    });

    it('the live clock alerts once on the failed track; a manager retries it and it passes', async () => {
      const t1 = await clock().tick();
      expect(t1.alerts).toBe(1);
      const t2 = await clock().tick();
      expect(t2.alerts).toBe(0);
      const n = await owner.get('/v1/notifications/mine').expect(200);
      const alert = n.body.notifications.find(
        (i: { kind: string }) => i.kind === 'recording_failed',
      );
      expect(alert).toBeTruthy();
      await meera.post(`/v1/live/sessions/${ids.s1}/tracks/${ids.cameraTrack}/retry`).expect(403);
      await owner.post(`/v1/live/sessions/${ids.s1}/tracks/${ids.cameraTrack}/retry`).expect(200);
      await owner.post(`/v1/live/sessions/${ids.s1}/tracks/${ids.boardTrack}/retry`).expect(409);
      const stats = await pipeline().runOnce();
      expect(stats).toMatchObject({ processed: 1, ready: 1 });
      const cam = await sys<{ status: string; raw_key: string | null }>((trx) =>
        trx
          .selectFrom('app.media_track')
          .select(['status', 'raw_key'])
          .where('id', '=', ids.cameraTrack!)
          .executeTakeFirstOrThrow(),
      );
      expect(cam).toEqual({ status: 'ready', raw_key: null });
    });

    it('a crash between recording the deletion and deleting the object is cleaned up', async () => {
      const key = `media/${school.tenantId}/${ids.s1}/raw/orphan.webm`;
      await storage.put(key, Buffer.alloc(10, 1), { contentType: 'video/webm' });
      await sys((trx) =>
        trx
          .updateTable('app.media_track')
          .set({ raw_key: key })
          .where('id', '=', ids.audioTrack!)
          .execute(),
      );
      const stats = await pipeline().runOnce();
      expect(stats.rawDeleted).toBe(1);
      expect(await storage.size(key)).toBeNull();
    });
  });

  describe('playback, downloads and reports', () => {
    it('a student plays the recording: segments on the timeline and working HLS links', async () => {
      const p = await child.get(`/v1/live/sessions/${ids.s1}/playback`).expect(200);
      expect(p.body.segments.map((s: { kind: string }) => s.kind).sort()).toEqual([
        'audio',
        'board',
        'camera',
      ]);
      expect(p.body.canManage).toBe(false);
      expect(p.body.tracks[0].rawBytes).toBeUndefined();
      expect(p.body.daysLeft).toBe(90);
      const hls = new URL(p.body.segments[0].hls);
      const redirect = await request(world.regions.in.url).get(hls.pathname).expect(302);
      const file = new URL(redirect.headers.location!);
      const body = await request(world.regions.in.url)
        .get(file.pathname + file.search)
        .buffer(true)
        .parse((res, cb) => {
          let d = '';
          res.on('data', (c: Buffer) => (d += c.toString()));
          res.on('end', () => cb(null, d));
        });
      expect(body.status).toBe(200);
      expect(String(body.body)).toContain('#EXTM3U');
      const [token] = hls.pathname.split('/').slice(-2);
      await request(world.regions.in.url).get(`/v1/live-media/${token}x/master.m3u8`).expect(403);
      await request(world.regions.in.url).get(`/v1/live-media/${token}/..%2Fraw`).expect(404);
      const chat = await child.get(`/v1/live/sessions/${ids.s1}/chat`).expect(200);
      expect(chat.body.messages[0].mine).toBe(true);
      await ownerOther.get(`/v1/live/sessions/${ids.s1}/playback`).expect(404);
    });

    it('managers download tracks and the board and chat before deletion; students cannot', async () => {
      const d = await owner
        .get(`/v1/live/sessions/${ids.s1}/tracks/${ids.boardTrack}/download`)
        .expect(200);
      expect(d.body.url).toContain('/v1/files/');
      await child.get(`/v1/live/sessions/${ids.s1}/tracks/${ids.boardTrack}/download`).expect(403);
      const ex = await meera.get(`/v1/live/sessions/${ids.s1}/export`).expect(200);
      expect(ex.body.board).toHaveLength(3);
      expect(ex.body.chat).toHaveLength(1);
      const list = await child.get('/v1/live/recordings').expect(200);
      expect(list.body.recordings[0]).toMatchObject({
        id: ids.s1,
        state: 'ready',
        daysLeft: 90,
        tier: 'hot',
      });
    });

    it('storage: media count towards the plan; storage per lecture hour against 300 MB', async () => {
      const r = await owner.get('/v1/live/storage').expect(200);
      expect(r.body.media.rawBytes).toBe(0);
      expect(r.body.media.encodedBytes).toBeGreaterThan(0);
      expect(r.body.usedBytes).toBeGreaterThanOrEqual(r.body.media.encodedBytes);
      expect(r.body.perLectureHour.hours).toBeGreaterThan(0.6);
      expect(r.body.perLectureHour.target.total).toBe(300_000_000);
      expect(r.body.perLectureHour.withinTarget).toBe(true);
      console.log(
        `[phase10] storage per lecture hour (simulated encodes): ${JSON.stringify(r.body.perLectureHour.perHour)}`,
      );
      await meera.get('/v1/live/storage').expect(403);
    });

    it('settings: organisation-wide managers only', async () => {
      const body = {
        autoAttendance: true,
        minPresencePercent: 60,
        lateAfterMinutes: 5,
        recordByDefault: true,
        audioKbps: 48,
      };
      await meera.put('/v1/live/settings', body).expect(403);
      await owner.put('/v1/live/settings', body).expect(200);
      expect((await meera.get('/v1/live/settings').expect(200)).body).toMatchObject({
        minPresencePercent: 60,
        canManage: false,
      });
      await owner.put('/v1/live/settings', { ...body, audioKbps: 96 }).expect(400);
    });
  });

  describe('room lifecycle', () => {
    it('room_finished ends a class; starting again reopens it; the clock times out a forgotten class', async () => {
      const r = await meera
        .post('/v1/live/sessions', { slotId: ids.slot2, record: false })
        .expect(200);
      ids.s2 = r.body.session.id;
      expect(r.body.session).toMatchObject({ recording: false, recordingNote: 'off' });
      await webhook({ event: 'room_finished', room: { name: ids.s2 } });
      const ended = await sys<{ status: string; end_reason: string }>((trx) =>
        trx
          .selectFrom('app.live_session')
          .select(['status', 'end_reason'])
          .where('id', '=', ids.s2)
          .executeTakeFirstOrThrow(),
      );
      expect(ended).toEqual({ status: 'ended', end_reason: 'room_finished' });
      const again = await meera
        .post('/v1/live/sessions', { slotId: ids.slot2, record: false })
        .expect(200);
      expect(again.body.session).toMatchObject({ id: ids.s2, status: 'live' });
      const end = await sys<{ scheduled_end: Date }>((trx) =>
        trx
          .selectFrom('app.live_session')
          .select('scheduled_end')
          .where('id', '=', ids.s2)
          .executeTakeFirstOrThrow(),
      );
      const t = await clock().tick(
        new Date(Math.max(Date.now(), end.scheduled_end.getTime() + 3 * 3600_000)),
      );
      expect(t.timedOut).toBe(1);
    });
  });

  describe('retention', () => {
    const ended = async () =>
      (
        await sys<{ ended_at: Date }>((trx) =>
          trx
            .selectFrom('app.live_session')
            .select('ended_at')
            .where('id', '=', ids.s1)
            .executeTakeFirstOrThrow(),
        )
      ).ended_at.getTime();
    const features = (f: string[] | null) =>
      sys((trx) =>
        trx
          .updateTable('app.tenant')
          .set({ features: f })
          .where('tenant_id', '=', school.tenantId)
          .execute(),
      );

    it('infrequent tier at 14 days; the add-on postpones deletion; warning before any deletion', async () => {
      const e = await ended();
      expect((await clock().tick(new Date(e + 14 * DAY + 1000))).tiered).toBe(1);
      // With the retention add-on, day 80 is no longer 10 days from deletion.
      await features(['extended_video_retention', 'class_recordings', 'period_attendance']);
      expect((await clock().tick(new Date(e + 80 * DAY + 1000))).warned).toBe(0);
      const ext = await sys<{ delete_at: Date }>((trx) =>
        trx
          .selectFrom('app.live_session')
          .select('delete_at')
          .where('id', '=', ids.s1)
          .executeTakeFirstOrThrow(),
      );
      expect(ext.delete_at.getTime() - e).toBe(180 * DAY);
      // Add-on dropped on day 91: overdue, but it is warned first and kept 10 more days.
      await features(null);
      const t = await clock().tick(new Date(e + 91 * DAY));
      expect(t).toMatchObject({ warned: 1, deleted: 0 });
      const n = await meera.get('/v1/notifications/mine').expect(200);
      expect(
        n.body.notifications.some((i: { kind: string }) => i.kind === 'recording_expiring'),
      ).toBe(true);
      expect((await clock().tick(new Date(e + 100 * DAY))).deleted).toBe(0);
    });

    it('deletes the media, strokes and chat on the date; keeps the class and its attendance', async () => {
      const e = await ended();
      const before = (await owner.get('/v1/live/storage').expect(200)).body.usedBytes;
      expect((await clock().tick(new Date(e + 101 * DAY + 1000))).deleted).toBe(1);
      const tracks = await sys<{ status: string }[]>((trx) =>
        trx
          .selectFrom('app.media_track')
          .select('status')
          .where('session_id', '=', ids.s1)
          .execute(),
      );
      expect(tracks.map((t) => t.status)).toEqual(['deleted', 'deleted', 'deleted']);
      const board = await sys<unknown[]>((trx) =>
        trx.selectFrom('app.board_event').select('seq').where('session_id', '=', ids.s1).execute(),
      );
      expect(board).toHaveLength(0);
      const after = (await owner.get('/v1/live/storage').expect(200)).body.usedBytes;
      expect(after).toBeLessThan(before);
      const p = await child.get(`/v1/live/sessions/${ids.s1}/playback`).expect(200);
      expect(p.body.segments).toEqual([]);
      expect(p.body.session.mediaDeletedAt).not.toBeNull();
      const reg = await meera
        .get(`/v1/attendance/register?kind=period&slotId=${ids.slot1}&date=${today}`)
        .expect(200);
      expect(reg.body.students.find((s: { id: string }) => s.id === school.child).status).toBe(
        'present',
      );
    });
  });
});
