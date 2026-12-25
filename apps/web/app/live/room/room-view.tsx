'use client';
import '../../../lib/zod-csp';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, use, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import {
  type BoardEvent,
  HIGHLIGHT_COLOURS,
  MAX_PAGES,
  PEN_COLOURS,
  type StrokeEvent,
  boardAt,
  normalisePoints,
} from '@edusaas/media';
import { Alert, Button, PageShell, SelectField, TextField } from '@edusaas/ui';
import { describeError } from '../../../lib/errors';
import {
  type ChatMessage,
  type DataMessage,
  type JoinInfo,
  type LiveConnection,
  type RemoteKind,
  liveKitConnection,
} from '../../../lib/live';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import { BoardCanvas, type Pen } from '../board-canvas';

type Status =
  'joining' | 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'board_only';

interface Tile {
  sid: string;
  kind: RemoteKind;
  name: string;
  attach: () => HTMLMediaElement;
}

const COLOUR_NAMES: Record<string, string> = {
  '#111111': 'live.colour.black',
  '#d32f2f': 'live.colour.red',
  '#1565c0': 'live.colour.blue',
  '#2e7d32': 'live.colour.green',
  '#ef6c00': 'live.colour.orange',
  '#6a1b9a': 'live.colour.purple',
  '#fff176': 'live.colour.yellow',
  '#80deea': 'live.colour.cyan',
  '#a5d6a7': 'live.colour.lightGreen',
};

/** A board event before the host numbers it (Omit, distributed over the union). */
type Unsequenced = BoardEvent extends infer E
  ? E extends BoardEvent
    ? Omit<E, 'seq'>
    : never
  : never;

/** Merges board events by sequence number (the same event may come twice). */
function merge(prev: readonly BoardEvent[], more: readonly BoardEvent[]): BoardEvent[] {
  if (!more.length) return prev as BoardEvent[];
  const bySeq = new Map(prev.map((e) => [e.seq, e]));
  let changed = false;
  for (const e of more)
    if (!bySeq.has(e.seq)) {
      bySeq.set(e.seq, e);
      changed = true;
    }
  return changed ? [...bySeq.values()].sort((a, b) => a.seq - b.seq) : (prev as BoardEvent[]);
}

/** A remote camera, screen or microphone, attached by the SDK into this box. */
function MediaTile({ tile }: { tile: Tile }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = tile.attach();
    if (el instanceof HTMLVideoElement) {
      el.style.width = '100%';
      el.style.display = 'block';
      el.muted = true;
    }
    box.current?.appendChild(el);
    return () => el.remove();
  }, [tile]);
  if (tile.kind === 'audio') return <div ref={box} hidden />;
  return (
    <figure style={{ margin: 0 }}>
      <div ref={box} style={{ background: '#000', borderRadius: 4, overflow: 'hidden' }} />
      <figcaption>
        <small>
          {tile.name} · {t(`live.kind.${tile.kind}` as 'live.kind.board')}
        </small>
      </figcaption>
    </figure>
  );
}

/** The live classroom (ADR 0012 §1–§3, §10): media, the whiteboard, chat and quality. */
export function RoomView() {
  use(browser('A live class runs in the browser tab that joined it.'));
  const router = useRouter();
  const id = useSearchParams().get('id');
  const { tenant } = useTenant();
  const [info, setInfo] = useState<JoinInfo | null>(null);
  const [status, setStatus] = useState<Status>('joining');
  const [error, setError] = useState<string | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [events, setEvents] = useState<BoardEvent[]>([]);
  const [preview, setPreview] = useState<StrokeEvent[]>([]);
  const [chat, setChat] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [tiles, setTiles] = useState<Tile[]>([]);
  const [mic, setMic] = useState(false);
  const [cam, setCam] = useState(false);
  const [screen, setScreen] = useState(false);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [pen, setPen] = useState<Pen>({ tool: 'pen', color: PEN_COLOURS[0]!, width: 4 });
  const [busy, setBusy] = useState(false);
  const conn = useRef<LiveConnection | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const seq = useRef(0);
  const lastSeq = useRef(-1);
  const pending = useRef<BoardEvent[]>([]);
  const isHost = info?.role === 'host';
  const startedAt = info ? Date.parse(info.session.startedAt) : 0;

  const loadBoard = useCallback(async () => {
    if (!tenant || !id) return;
    for (let i = 0; i < 50; i++) {
      const r = await regionApi<{ events: BoardEvent[]; more: boolean }>(
        tenant,
        `/v1/live/sessions/${id}/board?after=${lastSeq.current}`,
      );
      if (r.events.length) {
        lastSeq.current = Math.max(lastSeq.current, ...r.events.map((e) => e.seq));
        seq.current = Math.max(seq.current, lastSeq.current + 1);
        setEvents((prev) => merge(prev, r.events));
      }
      if (!r.more) break;
    }
  }, [tenant, id]);

  const loadChat = useCallback(async () => {
    if (!tenant || !id) return;
    const r = await regionApi<{ messages: ChatMessage[] }>(tenant, `/v1/live/sessions/${id}/chat`);
    setChat(r.messages);
  }, [tenant, id]);

  /** Board and ink only from the host (the role is in the server-signed token). */
  const onData = useCallback(
    (msg: DataMessage, role: string | null) => {
      if (msg.type === 'chat') {
        void loadChat().catch(() => undefined);
        return;
      }
      if (role !== 'host') return;
      if (msg.type === 'ink') {
        setPreview((prev) => [...prev.filter((s) => s.id !== msg.stroke.id), msg.stroke]);
        return;
      }
      const ids = new Set(msg.events.map((e) => (e.kind === 'stroke' ? e.id : '')));
      setEvents((prev) => merge(prev, msg.events));
      setPreview((prev) => prev.filter((s) => !ids.has(s.id)));
      lastSeq.current = Math.max(lastSeq.current, ...msg.events.map((e) => e.seq));
    },
    [loadChat],
  );

  // Join: token, board and chat so far, then media (the board works without it).
  useEffect(() => {
    if (!tenant || !id) return;
    let cancelled = false;
    const t0 = performance.now();
    let connection: LiveConnection | null = null;
    const presence = (event: 'joined' | 'left') =>
      regionApi(tenant, `/v1/live/sessions/${id}/presence`, {
        method: 'POST',
        body: { event },
      }).catch(() => undefined);
    void (async () => {
      try {
        const j = await regionApi<JoinInfo>(tenant, `/v1/live/sessions/${id}/join`, {
          method: 'POST',
        });
        if (cancelled) return;
        setInfo(j);
        await Promise.all([loadBoard(), loadChat()]);
        if (cancelled) return;
        void presence('joined');
        if (j.provider === 'livekit') {
          setStatus('connecting');
          try {
            connection = await liveKitConnection(j, {
              onTrack: (kind, who, attach, sid) =>
                setTiles((prev) => [
                  ...prev.filter((x) => x.sid !== sid),
                  { sid, kind, name: who.name, attach },
                ]),
              onTrackGone: (sid) => setTiles((prev) => prev.filter((x) => x.sid !== sid)),
              onData: (msg, _from, role) => onData(msg, role),
              onState: (s) => setStatus(s),
              onAudioBlocked: setAudioBlocked,
            });
            if (cancelled) return;
            conn.current = connection;
            await connection.connect();
            if (j.role !== 'student') {
              await connection.setMicrophone(true);
              setMic(true);
            }
            if (j.role === 'host' && canvas.current) await connection.publishBoard(canvas.current);
          } catch (e) {
            setMediaError(describeError(e));
            setStatus('board_only');
          }
        } else setStatus('board_only');
        const joinMs = Math.round(performance.now() - t0);
        void regionApi(tenant, `/v1/live/sessions/${id}/quality`, {
          method: 'POST',
          body: { joinMs },
        }).catch(() => undefined);
      } catch (e) {
        if (!cancelled) setError(describeError(e));
      }
    })();
    return () => {
      cancelled = true;
      conn.current = null;
      void connection?.disconnect();
      void presence('left');
    };
  }, [tenant, id, loadBoard, loadChat, onData]);

  // Without a media connection, viewers poll the board and chat; with one, a slow
  // safety poll catches anything the data channel dropped.
  useEffect(() => {
    if (!info || isHost) return;
    const every = status === 'board_only' || status === 'reconnecting' ? 2000 : 15_000;
    const h = setInterval(() => {
      void loadBoard().catch(() => undefined);
      if (every === 2000) void loadChat().catch(() => undefined);
    }, every);
    return () => clearInterval(h);
  }, [info, isHost, status, loadBoard, loadChat]);

  // The host saves the board every 2 s (ADR 0012 §3); a failed batch is retried.
  useEffect(() => {
    if (!tenant || !id || !isHost) return;
    const flush = async () => {
      const batch = pending.current.splice(0, 200);
      if (!batch.length) return;
      try {
        await regionApi(tenant, `/v1/live/sessions/${id}/board`, {
          method: 'POST',
          body: { events: batch },
        });
      } catch {
        pending.current.unshift(...batch);
      }
    };
    const h = setInterval(() => void flush(), 2000);
    return () => {
      clearInterval(h);
      void flush();
    };
  }, [tenant, id, isHost]);

  // A quality sample every 30 s (ADR 0012 §10).
  useEffect(() => {
    if (!tenant || !id || status !== 'connected') return;
    const h = setInterval(() => {
      const c = conn.current;
      if (!c) return;
      void c
        .sample()
        .then((q) =>
          regionApi(tenant, `/v1/live/sessions/${id}/quality`, { method: 'POST', body: q }),
        )
        .catch(() => undefined);
    }, 30_000);
    return () => clearInterval(h);
  }, [tenant, id, status]);

  const now = useCallback(() => Math.max(0, Date.now() - startedAt), [startedAt]);

  const add = useCallback((e: Unsequenced) => {
    const ev = { ...e, seq: seq.current++ } as BoardEvent;
    lastSeq.current = Math.max(lastSeq.current, ev.seq);
    setEvents((prev) => merge(prev, [ev]));
    pending.current.push(ev);
    void conn.current?.send({ type: 'board', events: [ev] }).catch(() => undefined);
    return ev;
  }, []);

  const draw = useMemo(
    () =>
      isHost
        ? {
            pen,
            now,
            onInk: (stroke: StrokeEvent, broadcast: boolean) => {
              setPreview([stroke]);
              if (broadcast)
                void conn.current?.send({ type: 'ink', stroke }).catch(() => undefined);
            },
            onStroke: (s: Omit<StrokeEvent, 'seq'>) => {
              setPreview([]);
              if (s.points.length < 3) return;
              add({ ...s, points: normalisePoints(s.points) });
            },
            onErase: (strokeId: string, page: number) =>
              add({ kind: 'erase', id: strokeId, page, t: now() }),
          }
        : undefined,
    [isHost, pen, now, add],
  );

  const board = useMemo(() => boardAt(events), [events]);

  const toggle = async (what: 'mic' | 'cam' | 'screen') => {
    const c = conn.current;
    if (!c) return;
    setBusy(true);
    try {
      if (what === 'mic') {
        await c.setMicrophone(!mic);
        setMic(!mic);
      } else if (what === 'cam') {
        await c.setCamera(!cam);
        setCam(!cam);
      } else {
        await c.setScreenShare(!screen);
        setScreen(!screen);
      }
    } catch (e) {
      setMediaError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!tenant || !id || !draft.trim()) return;
    try {
      const m = await regionApi<ChatMessage>(tenant, `/v1/live/sessions/${id}/chat`, {
        method: 'POST',
        body: { body: draft },
      });
      setChat((prev) => [...prev, { ...m, mine: true }]);
      setDraft('');
      void conn.current?.send({ type: 'chat', message: m }).catch(() => undefined);
    } catch (err) {
      setError(describeError(err));
    }
  };

  const end = async () => {
    if (!tenant || !id) return;
    setBusy(true);
    try {
      const batch = pending.current.splice(0);
      if (batch.length)
        await regionApi(tenant, `/v1/live/sessions/${id}/board`, {
          method: 'POST',
          body: { events: batch },
        });
      await regionApi(tenant, `/v1/live/sessions/${id}/end`, { method: 'POST' });
      router.push('/live');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  if (!id) return <Alert tone="error">{t('live.noSession')}</Alert>;
  const s = info?.session;
  const colours = pen.tool === 'highlighter' ? HIGHLIGHT_COLOURS : PEN_COLOURS;
  const statusText = t(`live.status.${status}` as 'live.status.connected');

  return (
    <PageShell title={t('live.room')}>
      <p>
        <Link href="/live">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 24 }}>
        {s ? `${s.subjectName ?? t('live.class')} · ${s.groupName}` : t('live.room')}
      </h1>
      <p role="status" aria-live="polite">
        {statusText}
        {s?.recording ? ` · ${t('live.recordingOn')}` : ''}
        {s?.recordingNote && s.recordingNote !== 'off'
          ? ` · ${t(`live.note.${s.recordingNote}` as 'live.note.no_feature')}`
          : ''}
      </p>
      {error && <Alert tone="error">{error}</Alert>}
      {mediaError && <Alert tone="warning">{t('live.mediaFailed', { reason: mediaError })}</Alert>}
      {status === 'board_only' && !mediaError && <Alert tone="info">{t('live.boardOnly')}</Alert>}
      {audioBlocked && (
        <Button
          onClick={() =>
            void conn.current
              ?.startAudio()
              .then(() => setAudioBlocked(false))
              .catch(() => undefined)
          }
        >
          {t('live.enableSound')}
        </Button>
      )}

      {info && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'flex-start' }}>
          <section
            aria-label={t('live.board')}
            style={{ flex: '3 1 min(560px, 100%)', minWidth: 0 }}
          >
            {isHost && (
              <div
                role="toolbar"
                aria-label={t('live.boardTools')}
                style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'flex-end' }}
              >
                <SelectField
                  label={t('live.tool')}
                  value={pen.tool}
                  onChange={(e) => {
                    const tool = e.target.value as Pen['tool'];
                    const list = tool === 'highlighter' ? HIGHLIGHT_COLOURS : PEN_COLOURS;
                    setPen({
                      ...pen,
                      tool,
                      color: list.includes(pen.color) ? pen.color : list[0]!,
                      width: tool === 'highlighter' ? 24 : pen.width === 24 ? 4 : pen.width,
                    });
                  }}
                  options={[
                    { value: 'pen', label: t('live.pen') },
                    { value: 'highlighter', label: t('live.highlighter') },
                    { value: 'eraser', label: t('live.eraser') },
                  ]}
                />
                {pen.tool !== 'eraser' && (
                  <SelectField
                    label={t('live.colour')}
                    value={pen.color}
                    onChange={(e) => setPen({ ...pen, color: e.target.value })}
                    options={colours.map((c) => ({
                      value: c,
                      label: t((COLOUR_NAMES[c] ?? 'live.colour.black') as 'live.colour.black'),
                    }))}
                  />
                )}
                {pen.tool === 'pen' && (
                  <SelectField
                    label={t('live.width')}
                    value={String(pen.width)}
                    onChange={(e) => setPen({ ...pen, width: Number(e.target.value) })}
                    options={[2, 4, 8, 16].map((w) => ({ value: String(w), label: String(w) }))}
                  />
                )}
                <Button
                  variant="secondary"
                  disabled={!board.strokes.length}
                  onClick={() => {
                    const last = board.strokes[board.strokes.length - 1];
                    if (last) add({ kind: 'erase', id: last.id, page: board.page, t: now() });
                  }}
                >
                  {t('live.undo')}
                </Button>
                <Button
                  variant="secondary"
                  disabled={!board.strokes.length}
                  onClick={() => add({ kind: 'clear', page: board.page, t: now() })}
                >
                  {t('live.clear')}
                </Button>
                <Button
                  variant="secondary"
                  disabled={board.page === 0}
                  onClick={() => add({ kind: 'page', page: board.page - 1, t: now() })}
                >
                  {t('live.prevPage')}
                </Button>
                <Button
                  variant="secondary"
                  disabled={board.page >= MAX_PAGES - 1}
                  onClick={() => add({ kind: 'page', page: board.page + 1, t: now() })}
                >
                  {t('live.nextPage')}
                </Button>
              </div>
            )}
            <BoardCanvas
              events={events}
              preview={preview}
              label={t('live.boardLabel', { page: board.page + 1, strokes: board.strokes.length })}
              draw={draw}
              canvasRef={(el) => {
                canvas.current = el;
              }}
            />
            <p>
              <small>{t('live.page', { page: board.page + 1 })}</small>
            </p>
            {!!tiles.length && (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(min(240px, 100%), 1fr))',
                  gap: 8,
                }}
              >
                {tiles.map((x) => (
                  <MediaTile key={x.sid} tile={x} />
                ))}
              </div>
            )}
          </section>

          <aside aria-label={t('live.side')} style={{ flex: '1 1 min(280px, 100%)', minWidth: 0 }}>
            {status !== 'board_only' && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
                <Button
                  variant="secondary"
                  aria-pressed={mic}
                  disabled={busy || status !== 'connected'}
                  onClick={() => void toggle('mic')}
                >
                  {mic ? t('live.micOff') : t('live.micOn')}
                </Button>
                {info.role !== 'student' && (
                  <>
                    <Button
                      variant="secondary"
                      aria-pressed={cam}
                      disabled={busy || status !== 'connected'}
                      onClick={() => void toggle('cam')}
                    >
                      {cam ? t('live.camOff') : t('live.camOn')}
                    </Button>
                    <Button
                      variant="secondary"
                      aria-pressed={screen}
                      disabled={busy || status !== 'connected'}
                      onClick={() => void toggle('screen')}
                    >
                      {screen ? t('live.screenOff') : t('live.screenOn')}
                    </Button>
                  </>
                )}
              </div>
            )}
            {isHost ? (
              <Button variant="danger" disabled={busy} onClick={() => void end()}>
                {t('live.end')}
              </Button>
            ) : (
              <Button variant="secondary" onClick={() => router.push('/live')}>
                {t('live.leave')}
              </Button>
            )}
            <h2 style={{ fontSize: 18 }}>{t('live.chat')}</h2>
            <div
              role="log"
              tabIndex={0}
              aria-live="polite"
              aria-label={t('live.chat')}
              style={{ listStyle: 'none', padding: 0, maxHeight: 320, overflowY: 'auto' }}
            >
              <ol style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                {chat.map((m) => (
                  <li key={m.id} style={{ padding: '4px 0' }}>
                    <strong>{m.mine ? t('live.you') : m.author}:</strong> {m.body}
                  </li>
                ))}
              </ol>
            </div>
            {s?.status !== 'ended' && (
              <form onSubmit={(e) => void send(e)}>
                <TextField
                  label={t('live.message')}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  maxLength={500}
                />
                <Button type="submit" disabled={!draft.trim()}>
                  {t('live.send')}
                </Button>
              </form>
            )}
          </aside>
        </div>
      )}
    </PageShell>
  );
}
