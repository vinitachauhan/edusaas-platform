import { randomUUID } from 'node:crypto';
import {
  AccessToken,
  DirectFileOutput,
  EgressClient,
  type EgressInfo,
  EgressStatus,
  RoomServiceClient,
  S3Upload,
  TrackSource,
  type VideoGrant,
  WebhookReceiver,
} from 'livekit-server-sdk';
import type { ApiEnv } from '../env';

export const LIVE_GATEWAY = Symbol('LIVE_GATEWAY');

export type PublishedSource = 'camera' | 'microphone' | 'screen_share' | 'other';

/** LiveKit webhook events, reduced to what the live module uses. */
export type LiveEvent =
  | { type: 'participant_joined' | 'participant_left'; room: string; identity: string; at: Date }
  | {
      type: 'track_published';
      room: string;
      identity: string;
      trackSid: string;
      source: PublishedSource;
      name: string;
    }
  | {
      type: 'egress_ended';
      room: string;
      egressId: string;
      ok: boolean;
      error: string | null;
      /** Where egress wrote the file (it may add the extension for the codec). */
      filename: string | null;
      sizeBytes: number | null;
      durationMs: number | null;
      startedAt: Date | null;
      endedAt: Date | null;
    }
  | { type: 'room_finished'; room: string }
  | { type: 'other'; room: string | null };

export interface TokenRequest {
  room: string;
  identity: string;
  name: string;
  role: 'host' | 'student' | 'staff';
  ttlSeconds: number;
}

/**
 * The SFU (ADR 0012 §1, §4). Tokens and webhook checks are the same in both modes:
 * only room and egress calls differ, so tests exercise the real signing paths.
 */
export interface LiveGateway {
  readonly provider: 'livekit' | 'local';
  /** Address browsers connect to. */
  readonly url: string;
  token(r: TokenRequest): Promise<string>;
  createRoom(room: string, maxParticipants: number): Promise<void>;
  closeRoom(room: string): Promise<void>;
  /** Records one published track as it arrived; `key` is the storage key to write. */
  startTrackEgress(room: string, trackSid: string, key: string): Promise<{ egressId: string }>;
  stopEgress(egressId: string): Promise<void>;
  /** Verifies the signature (body hash in a JWT signed with the API secret) and reads the event. */
  parseWebhook(body: string, authorization: string | undefined): Promise<LiveEvent>;
}

const ms = (v: bigint | undefined) => (v && v > 0n ? Number(v / 1_000_000n) : null);

function sourceOf(s: TrackSource | undefined): PublishedSource {
  if (s === TrackSource.CAMERA) return 'camera';
  if (s === TrackSource.MICROPHONE) return 'microphone';
  if (s === TrackSource.SCREEN_SHARE) return 'screen_share';
  return 'other';
}

function egressResult(info: EgressInfo) {
  const file = info.fileResults[0] ?? (info.result.case === 'file' ? info.result.value : undefined);
  const ok = info.status === EgressStatus.EGRESS_COMPLETE && !!file;
  return {
    ok,
    error: ok ? null : info.error || `egress status ${EgressStatus[info.status] ?? info.status}`,
    filename: file?.filename || null,
    sizeBytes: file ? Number(file.size) : null,
    durationMs: file ? ms(file.duration) : null,
    startedAt: file && file.startedAt > 0n ? new Date(ms(file.startedAt)!) : null,
    endedAt: file && file.endedAt > 0n ? new Date(ms(file.endedAt)!) : null,
  };
}

/** Grants: students publish only their microphone; everyone may send data (chat, board). */
export function grantFor(r: TokenRequest): VideoGrant {
  const host = r.role !== 'student';
  return {
    room: r.room,
    roomJoin: true,
    canSubscribe: true,
    canPublish: true,
    canPublishData: true,
    // The web client trusts `role` in the token's metadata to accept board messages
    // only from the host, so nobody may change their own metadata.
    canUpdateOwnMetadata: false,
    canPublishSources: host
      ? [TrackSource.CAMERA, TrackSource.MICROPHONE, TrackSource.SCREEN_SHARE]
      : [TrackSource.MICROPHONE],
    roomAdmin: host,
  };
}

abstract class BaseGateway implements LiveGateway {
  abstract readonly provider: 'livekit' | 'local';
  private readonly receiver: WebhookReceiver;

  constructor(
    readonly url: string,
    protected readonly key: string,
    protected readonly secret: string,
  ) {
    this.receiver = new WebhookReceiver(key, secret);
  }

  async token(r: TokenRequest): Promise<string> {
    const t = new AccessToken(this.key, this.secret, {
      identity: r.identity,
      name: r.name,
      ttl: r.ttlSeconds,
      metadata: JSON.stringify({ role: r.role }),
    });
    t.addGrant(grantFor(r));
    return t.toJwt();
  }

  async parseWebhook(body: string, authorization: string | undefined): Promise<LiveEvent> {
    const e = await this.receiver.receive(body, authorization);
    const room = e.room?.name ?? e.egressInfo?.roomName ?? null;
    const at = e.createdAt > 0n ? new Date(Number(e.createdAt) * 1000) : new Date();
    switch (e.event) {
      case 'participant_joined':
      case 'participant_left':
        if (!room || !e.participant) break;
        return { type: e.event, room, identity: e.participant.identity, at };
      case 'track_published':
        if (!room || !e.participant || !e.track) break;
        return {
          type: 'track_published',
          room,
          identity: e.participant.identity,
          trackSid: e.track.sid,
          source: sourceOf(e.track.source),
          name: e.track.name,
        };
      case 'egress_ended':
        if (!room || !e.egressInfo) break;
        return {
          type: 'egress_ended',
          room,
          egressId: e.egressInfo.egressId,
          ...egressResult(e.egressInfo),
        };
      case 'room_finished':
        if (!room) break;
        return { type: 'room_finished', room };
    }
    return { type: 'other', room };
  }

  abstract createRoom(room: string, maxParticipants: number): Promise<void>;
  abstract closeRoom(room: string): Promise<void>;
  abstract startTrackEgress(
    room: string,
    trackSid: string,
    key: string,
  ): Promise<{ egressId: string }>;
  abstract stopEgress(egressId: string): Promise<void>;
}

/** A LiveKit deployment in the region. */
export class LiveKitGateway extends BaseGateway {
  readonly provider = 'livekit' as const;
  private readonly rooms: RoomServiceClient;
  private readonly egress: EgressClient;

  constructor(private readonly env: ApiEnv) {
    super(env.LIVEKIT_URL, env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);
    const http = env.LIVEKIT_URL.replace(/^ws/, 'http');
    this.rooms = new RoomServiceClient(http, this.key, this.secret);
    this.egress = new EgressClient(http, this.key, this.secret);
  }

  async createRoom(room: string, maxParticipants: number) {
    // Empty rooms close after 10 minutes; a teacher who drops can rejoin meanwhile.
    await this.rooms.createRoom({
      name: room,
      emptyTimeout: 600,
      departureTimeout: 120,
      maxParticipants,
    });
  }

  async closeRoom(room: string) {
    await this.rooms.deleteRoom(room).catch((e: { status?: number }) => {
      if (e.status !== 404) throw e;
    });
  }

  async startTrackEgress(room: string, trackSid: string, key: string) {
    const out = new DirectFileOutput({ filepath: key });
    if (this.env.LIVE_EGRESS_OUTPUT === 's3')
      out.output = {
        case: 's3',
        value: new S3Upload({
          bucket: this.env.STORAGE_BUCKET ?? '',
          region: this.env.STORAGE_REGION ?? '',
          endpoint: this.env.STORAGE_ENDPOINT ?? '',
          accessKey: this.env.LIVE_EGRESS_S3_ACCESS_KEY ?? '',
          secret: this.env.LIVE_EGRESS_S3_SECRET ?? '',
          forcePathStyle: !!this.env.STORAGE_ENDPOINT,
        }),
      };
    const info = await this.egress.startTrackEgress(room, out, trackSid);
    return { egressId: info.egressId };
  }

  async stopEgress(egressId: string) {
    await this.egress.stopEgress(egressId).catch(() => undefined);
  }
}

/**
 * Development and tests only (refused in staging and production by the env check):
 * rooms and egress are kept in memory and nothing is recorded.
 */
export class LocalLiveGateway extends BaseGateway {
  readonly provider = 'local' as const;
  readonly rooms = new Map<string, { maxParticipants: number }>();
  readonly egress = new Map<
    string,
    { room: string; trackSid: string; key: string; stopped: boolean }
  >();

  async createRoom(room: string, maxParticipants: number) {
    this.rooms.set(room, { maxParticipants });
  }

  async closeRoom(room: string) {
    this.rooms.delete(room);
  }

  async startTrackEgress(room: string, trackSid: string, key: string) {
    const egressId = `EG_local_${randomUUID().slice(0, 12)}`;
    this.egress.set(egressId, { room, trackSid, key, stopped: false });
    return { egressId };
  }

  async stopEgress(egressId: string) {
    const e = this.egress.get(egressId);
    if (e) e.stopped = true;
  }
}

export function liveGatewayFrom(env: ApiEnv): LiveGateway {
  return env.LIVE_PROVIDER === 'livekit'
    ? new LiveKitGateway(env)
    : new LocalLiveGateway(env.LIVEKIT_URL, env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);
}
