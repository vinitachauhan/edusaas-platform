'use client';
import '../../../lib/zod-csp';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { use, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import {
  BOARD_H,
  BOARD_W,
  type BoardEvent,
  MAX_ZOOM,
  boardDuration,
  clampView,
  correction,
  segmentAt,
  timelineLength,
} from '@edusaas/media';
import { Alert, Button, Card, PageShell, SelectField } from '@edusaas/ui';
import { describeError } from '../../../lib/errors';
import {
  type ChatMessage,
  type Playback,
  type Segment,
  type TrackState,
  clock,
  sizeOf,
} from '../../../lib/live';
import { useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import { BoardCanvas, type BoardViewState } from '../board-canvas';

/** The whiteboard's canvas track is replaced by the strokes themselves (pixel-perfect). */
const videoBoard = (s: Segment) => s.kind === 'board' && s.source !== 'whiteboard';

/**
 * Plays one HLS stream into an element: hls.js where Media Source Extensions exist,
 * the browser's own HLS (Safari, iOS) otherwise. Reports a fatal error once.
 */
function useHls(el: HTMLMediaElement | null, url: string | null, onFatal: () => void) {
  useEffect(() => {
    if (!el || !url) return;
    let destroyed = false;
    let hls: { destroy(): void } | null = null;
    const nativeHls = el.canPlayType('application/vnd.apple.mpegurl') !== '';
    void import('hls.js').then(({ default: Hls }) => {
      if (destroyed) return;
      if (Hls.isSupported()) {
        const h = new Hls({ maxBufferLength: 30 });
        h.on(Hls.Events.ERROR, (_e, data) => {
          if (data.fatal) onFatal();
        });
        h.loadSource(url);
        h.attachMedia(el);
        hls = h;
      } else if (nativeHls) {
        el.src = url;
      } else onFatal();
    });
    const err = () => onFatal();
    el.addEventListener('error', err);
    return () => {
      destroyed = true;
      el.removeEventListener('error', err);
      hls?.destroy();
      el.removeAttribute('src');
      el.load();
    };
  }, [el, url, onFatal]);
}

/** Recorded class player (ADR 0012 §6): every track on one class clock, led by the audio. */
export function WatchView() {
  use(browser('Recordings play in the browser tab that opened them.'));
  const id = useSearchParams().get('id');
  const { tenant } = useTenant();
  const playback = useResource<Playback>(tenant, id ? `/v1/live/sessions/${id}/playback` : null);
  const chat = useResource<{ messages: ChatMessage[] }>(
    tenant,
    id ? `/v1/live/sessions/${id}/chat` : null,
  );
  const [events, setEvents] = useState<BoardEvent[] | null>(null);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [tMs, setTMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState(1);
  const [view, setView] = useState<BoardViewState>({ zoom: 1, panX: 0, panY: 0 });
  const [unplayable, setUnplayable] = useState(false);
  const [audioEl, setAudioEl] = useState<HTMLAudioElement | null>(null);
  const [cameraEl, setCameraEl] = useState<HTMLVideoElement | null>(null);
  const [boardEl, setBoardEl] = useState<HTMLVideoElement | null>(null);
  const clockRef = useRef({ wall: 0, t: 0 });
  const tRef = useRef(0);

  useEffect(() => {
    if (!tenant || !id) return;
    let cancelled = false;
    void (async () => {
      const all: BoardEvent[] = [];
      let after = -1;
      for (let i = 0; i < 50; i++) {
        const r = await regionApi<{ events: BoardEvent[]; more: boolean }>(
          tenant,
          `/v1/live/sessions/${id}/board?after=${after}`,
        );
        all.push(...r.events);
        if (!r.more || !r.events.length) break;
        after = r.events[r.events.length - 1]!.seq;
      }
      if (!cancelled) setEvents(all);
    })().catch((e: unknown) => {
      if (!cancelled) setBoardError(describeError(e));
    });
    return () => {
      cancelled = true;
    };
  }, [tenant, id]);

  const segments = useMemo(() => playback.data?.segments ?? [], [playback.data]);
  const boardVideos = useMemo(() => segments.filter(videoBoard), [segments]);
  const length = useMemo(
    () => timelineLength(segments, events ? boardDuration(events) : 0),
    [segments, events],
  );
  const audioSeg = segmentAt(segments, 'audio', tMs);
  const cameraSeg = segmentAt(segments, 'camera', tMs);
  const boardSeg = segmentAt(boardVideos, 'board', tMs);
  const fatal = useCallback(() => setUnplayable(true), []);
  useHls(audioEl, audioSeg?.hls ?? null, fatal);
  useHls(cameraEl, cameraSeg?.hls ?? null, fatal);
  useHls(boardEl, boardSeg?.hls ?? null, fatal);

  // The class clock: the audio leads while it plays in step; otherwise the wall clock.
  // Camera and screen follow, nudged back when more than 150 ms out (ADR 0012 §6).
  useEffect(() => {
    if (!playing) {
      for (const el of [audioEl, cameraEl, boardEl]) el?.pause();
      return;
    }
    clockRef.current = { wall: performance.now(), t: tRef.current };
    let frame = 0;
    const tick = () => {
      const now = performance.now();
      let at = clockRef.current.t + (now - clockRef.current.wall) * rate;
      const a = segmentAt(segments, 'audio', at);
      if (a && audioEl && audioEl.readyState >= 3 && !audioEl.seeking) {
        const fromAudio = a.offsetMs + audioEl.currentTime * 1000;
        if (Math.abs(fromAudio - at) < 1000) {
          at = fromAudio;
          clockRef.current = { wall: now, t: at };
        } else audioEl.currentTime = (at - a.offsetMs) / 1000;
      }
      const follow = (el: HTMLMediaElement | null, s: Segment | null) => {
        if (!el) return;
        if (!s) {
          if (!el.paused) el.pause();
          return;
        }
        el.playbackRate = rate;
        if (el.readyState >= 1) {
          const c = correction(at, s, el.currentTime);
          if (c !== null) el.currentTime = c;
        }
        if (el.paused) void el.play().catch(() => undefined);
      };
      follow(audioEl, a);
      follow(cameraEl, segmentAt(segments, 'camera', at));
      follow(boardEl, segmentAt(boardVideos, 'board', at));
      if (length && at >= length) {
        at = length;
        setPlaying(false);
      }
      tRef.current = at;
      setTMs(Math.round(at));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, rate, segments, boardVideos, length, audioEl, cameraEl, boardEl]);

  // The slider moves in whole seconds; its top step means the very end. Its value is
  // always on a step, or the browser rounds it and reports the rounded value back.
  const sliderMax = Math.max(1000, Math.ceil(length / 1000) * 1000);
  const sliderValue = tMs >= length ? sliderMax : Math.floor(tMs / 1000) * 1000;
  const seek = (ms: number) => {
    const at = ms >= sliderMax ? length : Math.max(0, Math.min(length, ms));
    tRef.current = at;
    clockRef.current = { wall: performance.now(), t: at };
    setTMs(at);
    for (const [el, kind] of [
      [audioEl, 'audio'],
      [cameraEl, 'camera'],
    ] as const) {
      const s = segmentAt(segments, kind, at);
      if (el && s && el.readyState >= 1) el.currentTime = (at - s.offsetMs) / 1000;
    }
  };

  const zoomBy = (f: number) =>
    setView((v) => {
      const z = clampView(v.zoom * f, 0, 0).zoom;
      // Keep the centre of the view where it was.
      const cx = v.panX + BOARD_W / v.zoom / 2;
      const cy = v.panY + BOARD_H / v.zoom / 2;
      return clampView(z, cx - BOARD_W / z / 2, cy - BOARD_H / z / 2);
    });
  const pan = (dx: number, dy: number) =>
    setView((v) => clampView(v.zoom, v.panX + dx / v.zoom, v.panY + dy / v.zoom));

  const data = playback.data;
  const said = (chat.data?.messages ?? []).filter((m) => m.t <= tMs).slice(-50);
  const strokesShown = !boardSeg;

  if (!id) return <Alert tone="error">{t('live.noSession')}</Alert>;
  return (
    <PageShell title={t('live.watch')}>
      <p>
        <Link href="/live">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 24 }}>
        {data
          ? `${data.session.subjectName ?? t('live.class')} · ${data.session.groupName} · ${data.session.date}`
          : t('live.watch')}
      </h1>
      {(playback.error || boardError || chat.error) && (
        <Alert tone="error">{playback.error ?? boardError ?? chat.error}</Alert>
      )}
      {data?.session.mediaDeletedAt && <Alert tone="warning">{t('live.mediaDeleted')}</Alert>}
      {data?.daysLeft !== null && data?.daysLeft !== undefined && (
        <Alert tone={data.daysLeft <= 10 ? 'warning' : 'info'}>
          {t('live.deletesIn', { days: data.daysLeft })}
        </Alert>
      )}
      {unplayable && <Alert tone="warning">{t('live.unplayable')}</Alert>}
      {data && !data.segments.length && !data.session.mediaDeletedAt && (
        <Alert tone="info">{t('live.noMediaYet')}</Alert>
      )}

      {data && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'flex-start' }}>
          <section
            aria-label={t('live.board')}
            style={{ flex: '3 1 min(560px, 100%)', minWidth: 0 }}
          >
            {strokesShown ? (
              <BoardCanvas
                events={events ?? []}
                atMs={tMs}
                view={view}
                label={t('live.boardAt', { time: clock(tMs) })}
                onPointerPan={view.zoom > 1 ? pan : undefined}
              />
            ) : (
              <div
                style={{
                  overflow: 'hidden',
                  aspectRatio: '16 / 9',
                  background: '#000',
                  borderRadius: 4,
                }}
              >
                <video
                  ref={setBoardEl}
                  muted
                  playsInline
                  aria-label={t('live.kind.board')}
                  style={{
                    width: '100%',
                    height: '100%',
                    display: 'block',
                    transformOrigin: '0 0',
                    transform: `scale(${view.zoom}) translate(${(-view.panX / BOARD_W) * 100}%, ${(-view.panY / BOARD_H) * 100}%)`,
                  }}
                />
              </div>
            )}
            <div
              role="group"
              aria-label={t('live.zoom')}
              style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}
            >
              <Button
                variant="secondary"
                disabled={view.zoom >= MAX_ZOOM}
                onClick={() => zoomBy(1.5)}
              >
                {t('live.zoomIn')}
              </Button>
              <Button variant="secondary" disabled={view.zoom <= 1} onClick={() => zoomBy(1 / 1.5)}>
                {t('live.zoomOut')}
              </Button>
              <Button
                variant="secondary"
                disabled={view.zoom === 1}
                onClick={() => setView({ zoom: 1, panX: 0, panY: 0 })}
              >
                {t('live.zoomReset')}
              </Button>
              {view.zoom > 1 && (
                <>
                  <Button variant="secondary" onClick={() => pan(-BOARD_W / 8, 0)}>
                    {t('live.panLeft')}
                  </Button>
                  <Button variant="secondary" onClick={() => pan(BOARD_W / 8, 0)}>
                    {t('live.panRight')}
                  </Button>
                  <Button variant="secondary" onClick={() => pan(0, -BOARD_H / 8)}>
                    {t('live.panUp')}
                  </Button>
                  <Button variant="secondary" onClick={() => pan(0, BOARD_H / 8)}>
                    {t('live.panDown')}
                  </Button>
                </>
              )}
              <span style={{ alignSelf: 'center' }}>
                {t('live.zoomLevel', { zoom: Math.round(view.zoom * 100) })}
              </span>
            </div>

            <div
              role="group"
              aria-label={t('live.controls')}
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: 8,
                alignItems: 'center',
                marginTop: 12,
              }}
            >
              <Button onClick={() => setPlaying(!playing)} disabled={!length}>
                {playing ? t('live.pause') : t('live.play')}
              </Button>
              <label style={{ flex: '1 1 200px', display: 'flex', gap: 8, alignItems: 'center' }}>
                <span>{t('live.position')}</span>
                <input
                  type="range"
                  min={0}
                  max={sliderMax}
                  step={1000}
                  value={sliderValue}
                  aria-valuetext={`${clock(tMs)} / ${clock(length)}`}
                  onChange={(e) => seek(Number(e.target.value))}
                  style={{ flex: 1, minHeight: 44 }}
                />
              </label>
              <span aria-hidden>
                {clock(tMs)} / {clock(length)}
              </span>
              <SelectField
                label={t('live.speed')}
                value={String(rate)}
                onChange={(e) => setRate(Number(e.target.value))}
                options={[1, 1.25, 1.5, 2].map((r) => ({ value: String(r), label: `${r}×` }))}
              />
            </div>
            <audio ref={setAudioEl} preload="auto" />
          </section>

          <aside aria-label={t('live.side')} style={{ flex: '1 1 min(280px, 100%)', minWidth: 0 }}>
            {cameraSeg && (
              <video
                ref={setCameraEl}
                muted
                playsInline
                aria-label={t('live.kind.camera')}
                style={{ width: '100%', display: 'block', background: '#000', borderRadius: 4 }}
              />
            )}
            <h2 style={{ fontSize: 18 }}>{t('live.chat')}</h2>
            {!said.length && <p>{t('live.noChatYet')}</p>}
            <div
              role="log"
              tabIndex={0}
              aria-label={t('live.chat')}
              style={{ listStyle: 'none', padding: 0, maxHeight: 320, overflowY: 'auto' }}
            >
              <ol style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                {said.map((m) => (
                  <li key={m.id} style={{ padding: '4px 0' }}>
                    <small>{clock(m.t)}</small> <strong>{m.author}:</strong> {m.body}
                  </li>
                ))}
              </ol>
            </div>
          </aside>
        </div>
      )}

      {data?.canManage && id && (
        <Tracks sessionId={id} tracks={data.tracks} reload={playback.reload} />
      )}
    </PageShell>
  );
}

/** Managers: each recorded track, its checks, and keeping a copy before deletion. */
function Tracks({
  sessionId,
  tracks,
  reload,
}: {
  sessionId: string;
  tracks: TrackState[];
  reload: () => Promise<void>;
}) {
  const { tenant } = useTenant();
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;
  const download = (trackId: string) =>
    void run(
      () =>
        regionApi<{ url: string }>(
          tenant,
          `/v1/live/sessions/${sessionId}/tracks/${trackId}/download`,
        ),
      undefined,
      (r) => {
        window.location.assign(r.url);
      },
    );
  const retry = (trackId: string) =>
    void run(
      () =>
        regionApi(tenant, `/v1/live/sessions/${sessionId}/tracks/${trackId}/retry`, {
          method: 'POST',
        }),
      t('live.retried'),
      () => reload(),
    );
  const exportData = () =>
    void run(
      () => regionApi<unknown>(tenant, `/v1/live/sessions/${sessionId}/export`),
      undefined,
      (r) => {
        const url = URL.createObjectURL(
          new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' }),
        );
        const a = document.createElement('a');
        a.href = url;
        a.download = `class-${sessionId}.json`;
        a.click();
        URL.revokeObjectURL(url);
      },
    );
  return (
    <Card title={t('live.tracks')}>
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      <ul style={{ listStyle: 'none', padding: 0 }}>
        {tracks.map((tr) => (
          <li
            key={tr.id}
            style={{ borderTop: '1px solid var(--eds-color-border)', padding: '10px 0' }}
          >
            <strong>
              {t(`live.kind.${tr.kind}` as 'live.kind.board')} ({tr.source})
            </strong>{' '}
            · {t(`live.track.${tr.status}` as 'live.track.ready')}
            <br />
            <small>
              {t('live.trackSizes', {
                encoded: sizeOf(tr.encodedBytes),
                raw: tr.rawDeleted ? t('live.rawDeleted') : sizeOf(tr.rawBytes),
              })}
              {tr.vmaf !== null && tr.vmaf !== undefined && ` · VMAF ${tr.vmaf.toFixed(1)}`}
              {tr.sharpness !== null &&
                tr.sharpness !== undefined &&
                ` · ${t('live.sharpness', { value: tr.sharpness.toFixed(2) })}`}
            </small>
            {!!tr.qcReasons.length && (
              <>
                <br />
                <small>{t('live.qcReasons', { reasons: tr.qcReasons.join('; ') })}</small>
              </>
            )}
            {tr.error && (
              <>
                <br />
                <small>{tr.error}</small>
              </>
            )}
            <div style={{ display: 'flex', gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
              {tr.status === 'ready' && (
                <Button variant="secondary" disabled={busy} onClick={() => download(tr.id)}>
                  {t('live.download')}
                </Button>
              )}
              {(tr.status === 'qc_failed' || tr.status === 'failed') && !tr.rawDeleted && (
                <Button variant="secondary" disabled={busy} onClick={() => retry(tr.id)}>
                  {t('live.retry')}
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
      <Button variant="secondary" disabled={busy} onClick={exportData}>
        {t('live.export')}
      </Button>
    </Card>
  );
}
