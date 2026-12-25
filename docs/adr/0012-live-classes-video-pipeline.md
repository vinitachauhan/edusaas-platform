# ADR 0012: Live classes and the video pipeline

- Status: accepted (2026-12-24, at the Phase 11 go-ahead)
- Date: 2026-12-24
- Plan reference: IMPLEMENTATION_PLAN Phase 10, §4.7, Q11

## Context

The draft's "Live classes and video storage" section asks for:

- full-quality live classes on a self-hosted SFU in India and the US
- recordings kept as separate, compact tracks that play back sharp

The plan already picked LiveKit (§4.7). Phase 10 has to deliver:

- rooms tied to timetable slots
- a 1080p board/screen track at top priority; a simulcast teacher camera; Opus 48 kHz with echo cancellation and noise suppression; network priority audio > board > camera
- a vector whiteboard (pen events with timestamps)
- per-track egress (board, camera, audio, chat)
- encoding that suits each track, a quality check, and deleting the raw file only after the check passes
- an HLS/DASH player that recombines the tracks in sync, with board zoom
- storage tiers, 90-day retention, a day-80 warning, the retention add-on
- per-tenant storage metering against the plan quota
- online-class auto-attendance, quality metrics, and the encoder benchmark (Q11)

Exit criteria:

1. Joining takes under 5 s at p95.
2. A raw file is never deleted before QC passes.
3. Board playback is pixel-perfect from strokes.
4. Measured storage per lecture hour is reported against a target.

Two facts about this machine shape what can be shown at the gate. LiveKit, ffmpeg and Docker are not installed here, and nothing in this phase installs them. Everything that talks to them sits behind an interface. Each interface has a real adapter and a local stand-in, and the stand-in is refused in staging and production.

## Decision

### 1. Rooms and sessions

- **A live session belongs to one lesson:** a timetable slot on a date, unique per `(slot, date)`. The room name is the session id; the tenant is found from it by a security-definer lookup, so webhooks need no tenant host.
- **Who may host:** a user with `live_classes.host` over the lesson's group and subject, or the lesson's teacher (or that day's substitute) holding `live_classes.host` anywhere. This is the same rule as period attendance. Hosts start, record and end the class.
- **Who may join:** students of the group with `live_classes.join`. Staff who may host also join, as co-hosts.
- **Gates:** joining needs the `live_classes` module, and a live session must be running. A cancelled lesson cannot start.
- **Recording** needs the `class_recordings` feature and room in the storage quota. If either is missing, the class still runs but is not recorded, and the host is told why.
- **Join tokens:**
  - LiveKit access tokens, valid for 2 hours.
  - Students may publish only their microphone (to ask a question); hosts publish camera, microphone and screen share.
  - Everyone may send data messages. The token carries the participant's role in its metadata, and `canUpdateOwnMetadata` is off, so nobody can change their own role. The room page accepts board strokes and ink only from a participant whose role is `host`, so a student cannot draw on the board. A chat message over the data channel only prompts a reload of the chat from the API, so a forged one shows nothing.
  - Viewers do not subscribe to the whiteboard's canvas track: they draw the board from its strokes, at a few kB/s. That track exists for the recording, which egress takes on the server.

### 2. Media settings in the browser

The browser client sits behind a small `LiveConnection` interface over `livekit-client`. Settings:

- **Audio:** Opus 48 kHz with echo cancellation, noise suppression and auto gain; DTX and RED on; sending priority `high`.
- **Board/screen:** up to 1920×1080 at 15 fps; content hint `detail`; degradation preference "maintain resolution"; priority `high`; no simulcast, so text is never scaled down.
- **Camera:** simulcast at 180p, 360p and 720p; priority `low`; adaptive stream and dynacast on the receiving side.

The WebRTC priority field together with LiveKit's congestion control gives the order audio > board > camera on a weak network.

### 3. Whiteboard

- **Strokes as data:** a stroke is a list of points `[x, y, t]` in a fixed 1920×1080 board space, plus a colour, a width and a page. Other events are erase (by stroke id), clear and page change. Each event has a sequence number and a time offset from the start of the class.
- **Live path:** the host's strokes go over the LiveKit reliable data channel at once, for viewers. They are also sent to the API in batches every 2 s. The sequence numbers make the batch writes idempotent.
- **Late joiners** fetch the strokes so far from the API.
- **One renderer:** `@edusaas/media` draws the board deterministically from the strokes (coordinates rounded to a tenth of a board unit, then one transform to the canvas). Every board canvas, live or playback, has a fixed 1920×1080 backing store that CSS scales to the layout, so the same strokes give the same pixels everywhere. Zoom changes the transform and redraws, so zoomed text stays sharp.
- **Board video:** the host publishes the whiteboard canvas as the board video track, so a whiteboard class records a board track like a screen share does.

### 4. Recording: per-track egress

- **One Track Egress per published track** (board/screen, camera, audio), started from the `track_published` webhook while recording is on. Track Egress writes the track as it arrived, without re-encoding, to `media/<tenant>/<session>/raw/...`.
- **Re-publishing:** if a track is published again (sharing stopped and restarted), it becomes a new segment row with its own start offset.
- **Chat and strokes** are captured through the API rather than through egress, as the plan says, and stored as rows.
- **Webhook security:** LiveKit webhooks are checked against the API key and secret (a signed JWT carrying the body's SHA-256) before anything is read.

### 5. Encoding, QC and raw deletion

The media worker claims tracks with `for update skip locked` and moves each through `raw_ready → encoding → qc → packaging → ready`. A failure goes to `qc_failed` or `failed`, which keeps the raw file and raises an alert.

**Encoding profiles** (ffmpeg command lines built by pure, unit-tested functions):

| Track                      | Codec                                                 | Settings                                                    |
| -------------------------- | ----------------------------------------------------- | ----------------------------------------------------------- |
| Screen share or whiteboard | AV1 (SVT-AV1), screen-content mode `scm=1`            | source size up to 1080p, 5 fps, CRF 32, keyframe every 60 s |
| Physical-board camera      | AV1 (SVT-AV1), adaptive screen content `scm=2`        | up to 1080p, 10 fps, CRF 32                                 |
| Teacher camera             | AV1 (SVT-AV1); HEVC (x265) if the profile asks for it | up to 720p, 24 fps, CRF 40 (AV1) or 30 (HEVC)               |
| Audio                      | Opus                                                  | mono, 48 kHz, 40 kbps (setting, 32–48), VoIP mode           |

GPU profiles (`av1_nvenc`, `hevc_nvenc`) exist behind `MEDIA_ENCODER=nvenc`. The default stays CPU SVT-AV1 until the benchmark has run on real lectures (Q11, §10).

**QC thresholds:**

| Track          | Checks                                                                                                                                                                                                            |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Board / screen | VMAF mean ≥ 90 and 5th percentile ≥ 80, against the raw file at the encoded frame rate; text sharpness (variance of the Laplacian on one sampled frame per 10 s, encoded over raw) mean ≥ 0.90 and minimum ≥ 0.80 |
| Camera         | VMAF mean ≥ 80                                                                                                                                                                                                    |
| Audio          | decodes end to end without error                                                                                                                                                                                  |
| All            | duration matches the raw within 1 s or 1%                                                                                                                                                                         |

Thresholds are configuration, so they can be tuned after the benchmark.

**Raw deletion is guarded by the database.** `media_track` has `check (raw_deleted_at is null or qc_status = 'passed')`, so no code path can record a deletion before QC passes. The worker also deletes the object only after the update that sets `raw_deleted_at` has committed; the update must succeed first. A crash between the two leaves an orphan raw object, never a missing one. The next run finds rows marked deleted whose object still exists and removes the object.

**Retention deletion is different.** When a recording reaches `delete_at` (§7), the live clock removes everything under the session's prefix, including the raw file of a track that never passed QC. The QC rule governs replacing raw with encoded; it does not keep a failed raw file past the retention the tenant was warned about. Such a track is marked `deleted`, which the check constraint allows, because it sets `media_deleted_at` on the session rather than `raw_deleted_at` on the track.

**Packaging:** each encoded track becomes CMAF segments of 6 s, with both an HLS playlist and a DASH manifest, under `media/<tenant>/<session>/<track>/`.

**Local stand-in:** `MEDIA_TRANSCODER=simulated` copies the raw file through deterministic stand-in steps and reports configurable QC scores. It is for development and tests only and is refused in staging and production, like the log message sender. Its outputs are not playable video.

### 6. Playback

- **One player, separate tracks:** board, camera and audio play in separate media elements, with hls.js where the browser has no native HLS.
- **Sync:**
  - Each segment's start offset is measured from the class start (the earliest egress start).
  - The audio element is the master clock; if there is no audio, a virtual clock is.
  - Other elements are corrected when they drift by more than 150 ms.
  - Strokes are drawn up to the current time.
- **Board view:** for a whiteboard class, the board is redrawn from the strokes. Zoom (up to 4×, by buttons) and pan (buttons, or dragging when zoomed) redraw rather than scale pixels. For a screen share or board camera, the encoded board video is shown, with the same zoom controls.
- **Older devices:** when a video cannot be decoded (hls.js or the media element reports a fatal error), the player says so and keeps playing the audio, the stroke board and the chat (§12).

### 7. Lifecycle and retention

- **Hot storage:** encoded tracks are hot for 14 days.
- **Infrequent access:** a storage lifecycle rule on the `media/` prefix moves objects to infrequent access (S3 Standard-IA, still instant) after 14 days. The clock marks rows `infrequent` at the same age, for display. Viewers stream from either tier.
- **Retention:**
  - `delete_at` is 90 days after the class ends, or 180 days with the `extended_video_retention` feature (the `video_retention` add-on).
  - The API's live clock refreshes `delete_at` when the feature changes, but never to less than 10 days after a warning.
  - At day 80 (10 days before `delete_at`) it warns the tenant's recording managers in the app and by email; they can download the tracks.
  - On `delete_at` it removes the media files, strokes and chat, and keeps the session, attendance and quality history.
- **Add-on limit:** add-ons grant features as on/off switches, and the add-on quantity does not reach the region. So one unit adds one extra 90-day period, and more units add nothing more for now. Stacking needs a numeric entitlement (§12).

### 8. Storage metering

The tenant's used storage, already shown against `storage_gb`, now also counts:

- raw files not yet deleted
- encoded tracks not yet deleted
- stored stroke bytes

The storage report shows the total against the quota. It also shows **measured storage per lecture hour** by track kind: encoded bytes over recorded hours, for ready recordings.

**Target: at most 300 MB per lecture hour, all tracks together:**

| Track            | Budget                | Reasoning                   |
| ---------------- | --------------------- | --------------------------- |
| Board / screen   | ≤ 90 MB (≈ 200 kbps)  | AV1 screen content at 5 fps |
| Teacher camera   | ≤ 180 MB (≈ 400 kbps) | 720p AV1                    |
| Audio            | ≤ 20 MB               | 40 kbps Opus is 18 MB       |
| Strokes and chat | ≤ 10 MB               | the draft says "a few MB"   |

For comparison, the raw egress (about 2.5 Mbps board, 1.7 Mbps camera and 64 kbps audio) is about 1.9 GB per hour. The draft gives no number; this target is our proposal for approval.

### 9. Auto-attendance

When a class ends, each student's time in the room is the union of their join and leave intervals, from webhooks and from client reports. A student is marked:

- **present** if they were in the room for at least 50% of the class (the class length is the shorter of the scheduled and actual length)
- **late** if they were in for at least 50% but first joined more than 10 minutes after the start
- **absent** otherwise

Both numbers are settings. Marks go through the normal register save with source `live`, as the host. Marks already made by hand are kept, so manual marks win. A locked register is skipped and the reason recorded. Parent absence alerts follow the usual attendance settings.

### 10. Quality metrics and joining under 5 s

- **What clients report:** join time (click to connected, with the first track subscribed), packet loss, bitrate, round-trip time and jitter. Samples are sent every 30 s and on leave.
- **The quality summary** per class and for the tenant: join time p50 and p95 against the 5 s target, average and p95 packet loss, and average bitrate.
- **Keeping joins fast:**
  - The join endpoint does one indexed lookup and signs a token, with no LiveKit server call.
  - The page calls `prepareConnection` while it loads.
  - The integration test measures the API's share of the join at p95.
  - The end-to-end figure is measured on the real deployment from the reported samples.
- **Encoder benchmark (Q11):** `pnpm --filter @edusaas/media-worker benchmark -- --input <file> --kind <board|camera>` encodes a sample with each candidate profile (SVT-AV1 presets, `av1_nvenc`, `hevc_nvenc`, x265). For each it reports speed (times real time), size per hour and VMAF, as a table and as JSON.

### 11. A fix to earlier phases: tenant lookups under forced RLS

The security-definer functions that find tenants for the background sweepers ran as the migration owner. That role has no `BYPASSRLS`, and forced RLS applies to table owners too, so under forced RLS these functions saw no rows. Earlier phases' sweepers found no tenants outside tests that set the tenant first. These include pending notifications, data jobs, fee reminders, gateway reconciliation, report schedules, visitor retention and others.

The fix: the Phase 10 migration adds a `definer_lookup` policy (`for select to current_user using (true)`) on each table those functions read. The policy applies only to the owner role that the functions run as. The application role `edusaas_app` gets no new access; the integration test checks that it still sees no rows outside its tenant.

### 12. Open points for the gate

- **Not run here:** real LiveKit media and real ffmpeg encoding have not run on this machine (neither is installed).
- **Retention units:** the retention add-on grants one extra period (§7).
- **AV1 support:** AV1 playback on older Apple devices needs either an HEVC camera profile or a fallback rendition, which costs storage.
- **Proposed numbers to confirm:** the 300 MB per hour target, and the present/late thresholds.
- **Organisation owners cannot host:** hosting needs `live_classes.host`, which only the teacher template carries. A principal manages live classes but does not host them.
- **Attendance after an unattended end:** when a class ends because the room closed or timed out (not by the host's End button), auto-attendance stays `pending` until a host applies it from the class.
- **One drawing host at a time:** the board's sequence numbers continue from the strokes already saved, so a host who rejoins continues the board. Two hosts drawing at the same moment could reuse a number, and the second stroke would be dropped. Co-hosts are expected to talk, not draw together.

## Consequences

- **The per-track design pays off:** each kind of content gets its own codec, and the board comes back pixel-perfect from strokes. In exchange, the player is a small synchroniser rather than one `<video>` tag.
- **The worst case is cost, never loss:** the database refuses a raw deletion before QC, and a failed QC keeps the raw file. A bad encode costs storage, not the lecture.
- **What the stand-ins prove:** the LiveKit and transcoder stand-ins keep tests fast and runnable anywhere. They do not prove media quality. That proof is the benchmark and a real-deployment check, which are the first tasks once LiveKit and ffmpeg run.
- **Two interfaces to maintain:** the live clock lives in the API, because it sends notifications, and encoding lives in the media worker, which has ffmpeg. The table states connect them.
