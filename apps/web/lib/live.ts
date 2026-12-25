import './zod-csp';
/**
 * Live classes in the browser (ADR 0012 §2): the API's shapes, and the room connection
 * behind a small interface so the pages never touch LiveKit directly. livekit-client is
 * loaded only when a room opens.
 */
import type { BoardEvent, StrokeEvent } from '@edusaas/media';

export interface LiveSession {
  id: string;
  slotId: string | null;
  groupId: string;
  groupName: string;
  subjectId: string | null;
  subjectName?: string | null;
  date: string;
  scheduledStart: string;
  scheduledEnd: string;
  status: 'live' | 'ended';
  recording: boolean;
  recordingNote: 'off' | 'no_feature' | 'storage_full' | null;
  startedAt: string;
  endedAt: string | null;
  attendanceStatus: 'pending' | 'applied' | 'skipped_locked' | 'off' | 'failed';
  deleteAt: string | null;
  mediaDeletedAt: string | null;
}

export interface Lesson {
  slotId: string;
  groupName: string;
  subjectName: string;
  periodName: string;
  startsAt: string;
  endsAt: string;
  canHost: boolean;
  session: LiveSession | null;
}

export type LiveRole = 'host' | 'staff' | 'student';

export interface JoinInfo {
  url: string;
  provider: 'livekit' | 'local';
  token: string;
  identity: string;
  role: LiveRole;
  session: LiveSession;
}

export interface ChatMessage {
  id: string;
  author: string;
  body: string;
  t: number;
  sentAt: string;
  mine?: boolean;
}

export interface Segment {
  id: string;
  kind: 'board' | 'camera' | 'audio';
  source: string;
  offsetMs: number;
  durationMs: number;
  codec: string | null;
  hls: string;
  dash: string;
}

export interface TrackState {
  id: string;
  kind: 'board' | 'camera' | 'audio';
  source: string;
  status: string;
  qcStatus: 'pending' | 'passed' | 'failed';
  qcReasons: string[];
  encodedBytes: number | null;
  rawBytes?: number | null;
  rawDeleted?: boolean;
  vmaf?: number | null;
  sharpness?: number | null;
  error?: string | null;
}

export interface Playback {
  session: LiveSession;
  canManage: boolean;
  segments: Segment[];
  tracks: TrackState[];
  daysLeft: number | null;
}

export interface QualitySummary {
  samples: number;
  joinMsP50: number | null;
  joinMsP95: number | null;
  joinTargetMs: number;
  joinWithinTarget: boolean | null;
  packetLossAvg: number | null;
  packetLossP95: number | null;
  bitrateKbpsAvg: number | null;
  rttMsP95: number | null;
  participants?: number;
  classes?: number;
  days?: number;
}

export interface QualitySample {
  joinMs?: number | null;
  packetLossPct?: number | null;
  bitrateKbps?: number | null;
  rttMs?: number | null;
  jitterMs?: number | null;
}

/** Messages on the room's data channel. Only a host's board messages are drawn. */
export type DataMessage =
  | { type: 'board'; events: BoardEvent[] }
  | { type: 'ink'; stroke: StrokeEvent }
  | { type: 'chat'; message: ChatMessage };

export interface RecordingRow extends LiveSession {
  state: 'processing' | 'attention' | 'ready' | 'no_media' | 'deleted';
  daysLeft: number | null;
  tier: 'hot' | 'cold';
}

export interface LiveSettings {
  autoAttendance: boolean;
  minPresencePercent: number;
  lateAfterMinutes: number;
  recordByDefault: boolean;
  audioKbps: number;
  canManage: boolean;
}

type PerKind = {
  board: number | null;
  camera: number | null;
  audio: number | null;
  data: number | null;
  total: number | null;
};

export interface StorageReport {
  usedBytes: number;
  quotaBytes: number | null;
  media: { rawBytes: number; encodedBytes: number };
  perLectureHour: {
    hours: number;
    perHour: PerKind;
    target: PerKind;
    withinTarget: boolean | null;
  };
}

/** "1.2 GB": decimal units, as storage plans are sold. */
export function sizeOf(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return '–';
  const units = ['B', 'kB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** "12:05" or "1:02:05" for a class time in milliseconds. */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export type RemoteKind = 'board' | 'camera' | 'audio';

export interface ConnectionHandlers {
  /** A remote track to show: attach returns the element to place, detach removes it. */
  onTrack(
    kind: RemoteKind,
    who: { identity: string; name: string },
    attach: () => HTMLMediaElement,
    sid: string,
  ): void;
  onTrackGone(sid: string): void;
  onData(msg: DataMessage, fromIdentity: string, fromRole: LiveRole | null): void;
  onState(state: 'connecting' | 'connected' | 'reconnecting' | 'disconnected'): void;
  /** The browser blocked sound until the user clicks something. */
  onAudioBlocked(blocked: boolean): void;
}

/** What the room page needs from the SFU. */
export interface LiveConnection {
  connect(): Promise<void>;
  /** Call from a click when sound was blocked. */
  startAudio(): Promise<void>;
  setMicrophone(on: boolean): Promise<void>;
  setCamera(on: boolean): Promise<void>;
  setScreenShare(on: boolean): Promise<void>;
  /** Publishes the whiteboard canvas as the board track (recorded like a screen share). */
  publishBoard(canvas: HTMLCanvasElement): Promise<void>;
  send(msg: DataMessage): Promise<void>;
  /** Receive-side numbers for the quality report. */
  sample(): Promise<QualitySample>;
  disconnect(): Promise<void>;
}

const BOARD_TRACK = 'whiteboard';
const enc = new TextEncoder();
const dec = new TextDecoder();

/**
 * The LiveKit connection (ADR 0012 §2): Opus 48 kHz with echo cancellation and noise
 * suppression, DTX and RED, at high priority; the board at up to 1080p 15 fps, high
 * priority, never scaled down; the camera in three simulcast layers at low priority.
 */
export async function liveKitConnection(
  info: JoinInfo,
  h: ConnectionHandlers,
): Promise<LiveConnection> {
  const lk = await import('livekit-client');
  const room = new lk.Room({
    adaptiveStream: true,
    dynacast: true,
    audioCaptureDefaults: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
      sampleRate: 48000,
    },
    publishDefaults: {
      dtx: true,
      red: true,
      audioPreset: { maxBitrate: 32_000, priority: 'high' },
      simulcast: true,
      videoSimulcastLayers: [lk.VideoPresets.h180, lk.VideoPresets.h360],
      videoEncoding: { ...lk.VideoPresets.h720.encoding, priority: 'low' },
      screenShareEncoding: { maxBitrate: 2_500_000, maxFramerate: 15, priority: 'high' },
      degradationPreference: 'balanced',
    },
  });
  const roleOf = (p?: { metadata?: string }): LiveRole | null => {
    try {
      return (JSON.parse(p?.metadata ?? '{}') as { role?: LiveRole }).role ?? null;
    } catch {
      return null;
    }
  };
  const kindOf = (source: string, name: string): RemoteKind | null => {
    if (source === lk.Track.Source.Microphone) return 'audio';
    if (source === lk.Track.Source.ScreenShare) return 'board';
    if (source === lk.Track.Source.Camera) return name === 'board_camera' ? 'board' : 'camera';
    return null;
  };
  room
    .on(lk.RoomEvent.TrackPublished, (pub) => {
      // Viewers draw the board from its strokes (crisper, a few kB/s); the canvas
      // track is for the recording only, which egress takes on the server.
      if (pub.trackName === BOARD_TRACK) pub.setSubscribed(false);
    })
    .on(lk.RoomEvent.TrackSubscribed, (track, pub, participant) => {
      if (pub.trackName === BOARD_TRACK) return;
      const kind = kindOf(track.source, pub.trackName);
      if (kind)
        h.onTrack(
          kind,
          { identity: participant.identity, name: participant.name || participant.identity },
          () => track.attach(),
          pub.trackSid,
        );
    })
    .on(lk.RoomEvent.TrackUnsubscribed, (track, pub) => {
      track.detach();
      h.onTrackGone(pub.trackSid);
    })
    .on(lk.RoomEvent.DataReceived, (payload, participant) => {
      try {
        h.onData(
          JSON.parse(dec.decode(payload)) as DataMessage,
          participant?.identity ?? '',
          roleOf(participant),
        );
      } catch {
        /* not ours */
      }
    })
    .on(lk.RoomEvent.AudioPlaybackStatusChanged, () => {
      h.onAudioBlocked(!room.canPlaybackAudio);
    })
    .on(lk.RoomEvent.ConnectionStateChanged, (s) => {
      h.onState(
        s === lk.ConnectionState.Connected
          ? 'connected'
          : s === lk.ConnectionState.Reconnecting || s === lk.ConnectionState.SignalReconnecting
            ? 'reconnecting'
            : s === lk.ConnectionState.Connecting
              ? 'connecting'
              : 'disconnected',
      );
    });
  // Warm the connection while the page lays out (ADR 0012 §10).
  void room.prepareConnection(info.url, info.token).catch(() => undefined);

  let boardTrack: InstanceType<typeof lk.LocalVideoTrack> | null = null;
  let last: { bytes: number; at: number; lost: number; received: number } | null = null;

  return {
    async connect() {
      h.onState('connecting');
      await room.connect(info.url, info.token);
      h.onAudioBlocked(!room.canPlaybackAudio);
    },
    async startAudio() {
      await room.startAudio();
    },
    async setMicrophone(on) {
      await room.localParticipant.setMicrophoneEnabled(on);
    },
    async setCamera(on) {
      await room.localParticipant.setCameraEnabled(on, {
        resolution: lk.VideoPresets.h720.resolution,
      });
    },
    async setScreenShare(on) {
      await room.localParticipant.setScreenShareEnabled(
        on,
        {
          audio: false,
          contentHint: 'detail',
          resolution: lk.ScreenSharePresets.h1080fps15.resolution,
        },
        {
          simulcast: false,
          degradationPreference: 'maintain-resolution',
          screenShareEncoding: { maxBitrate: 2_500_000, maxFramerate: 15, priority: 'high' },
        },
      );
    },
    async publishBoard(canvas) {
      if (boardTrack) return;
      const media = canvas.captureStream(15).getVideoTracks()[0];
      if (!media) return;
      media.contentHint = 'detail';
      boardTrack = new lk.LocalVideoTrack(media);
      await room.localParticipant.publishTrack(boardTrack, {
        name: BOARD_TRACK,
        source: lk.Track.Source.ScreenShare,
        simulcast: false,
        degradationPreference: 'maintain-resolution',
        videoEncoding: { maxBitrate: 1_500_000, maxFramerate: 15, priority: 'high' },
      });
    },
    async send(msg) {
      await room.localParticipant.publishData(enc.encode(JSON.stringify(msg)), {
        reliable: msg.type !== 'ink',
      });
    },
    async sample() {
      let bytes = 0;
      let lost = 0;
      let received = 0;
      let jitter = 0;
      for (const p of room.remoteParticipants.values())
        for (const pub of p.trackPublications.values()) {
          const tr = pub.track as
            | {
                getReceiverStats?: () => Promise<
                  | {
                      bytesReceived?: number;
                      packetsLost?: number;
                      packetsReceived?: number;
                      jitter?: number;
                    }
                  | undefined
                >;
              }
            | undefined;
          const s = await tr?.getReceiverStats?.().catch(() => undefined);
          if (!s) continue;
          bytes += s.bytesReceived ?? 0;
          lost += s.packetsLost ?? 0;
          received += s.packetsReceived ?? 0;
          jitter = Math.max(jitter, s.jitter ?? 0);
        }
      const now = performance.now();
      const out: QualitySample = { jitterMs: Math.round(jitter * 1000) };
      if (last) {
        const dt = (now - last.at) / 1000;
        if (dt > 0)
          out.bitrateKbps = Math.max(0, Math.round(((bytes - last.bytes) * 8) / dt / 1000));
        const dl = lost - last.lost;
        const dr = received - last.received;
        if (dl + dr > 0) out.packetLossPct = Math.round((Math.max(0, dl) / (dl + dr)) * 1000) / 10;
      }
      const rtt = (room.engine as unknown as { client?: { rtt?: number } })?.client?.rtt;
      if (typeof rtt === 'number' && rtt > 0) out.rttMs = Math.round(rtt);
      last = { bytes, at: now, lost, received };
      return out;
    },
    async disconnect() {
      boardTrack?.stop();
      await room.disconnect();
    },
  };
}
