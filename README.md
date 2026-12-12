# DeskMate RTC

An open-source classroom media engine: two people, any board, one lesson recording.

DeskMate RTC provides a TypeScript browser SDK, a classroom access API, a collaborative canvas demo, and a server-side recording layout. It is designed to sit underneath an LMS such as DeskMate LMS. Authentication, scheduling, payments, and teaching content belong to the host application.

**Status: initial developer preview.** This is an integration layer built on the open-source [LiveKit SFU](https://github.com/livekit/livekit) and [LiveKit Egress](https://github.com/livekit/egress), not a new WebRTC transport implementation. Self-hosting is supported; a LiveKit Cloud account is not required.

## What is implemented

- Tutor and student audio/video, routed through a central SFU.
- A board adapter that publishes a separate video track. Canvas, WebGL, or any supplied video stream can use the same interface.
- Reliable, size-limited board operations over LiveKit data channels.
- A shared drawing demo: student operations are validated and drawn on the tutor's authoritative canvas, whose pixels stream back to the student and recorder.
- Server-side MP4 recording: large board, both camera tiles, and both voices. Cameras that are off show placeholders. This is a composed video, not three separate video files.
- Room-scoped invitations; tutor-only board publishing and recording controls.
- Explicit consent from each role before recording; withdrawing consent requests recording stop.
- Recording status, errors, and output file metadata; room expiry and end-for-everyone.
- Durable single-process session/consent state, MIT license, tests, and local Docker setup.

## Architecture

```mermaid
flowchart LR
  LMS[LMS backend] -->|Service key: provision classroom| API[DeskMate RTC API]
  API -->|Role-scoped invitation| T[Tutor browser]
  API -->|Role-scoped invitation| S[Student browser]
  T <-->|Camera / microphone / board / data| SFU[LiveKit SFU]
  S <-->|Camera / microphone / board / data| SFU
  API -->|Start / stop recording| E[LiveKit Egress]
  SFU -->|Subscribe to classroom tracks| E
  E --> V[Board + two cameras + mixed audio MP4]
```

The board is a media source, not a chess-specific concept. Rules, document state, persistence, and replay belong to board adapters. The engine carries video and live operations. A late-joining student sees the current board video immediately; historical data messages are not replayed.

## Run locally

Requirements: Node **22.22+**, npm, and Docker Engine with Compose on Linux/WSL2. Docker Desktop users must enable host networking; this loopback setup is not a remote-server configuration. The recording worker needs substantial CPU; budget at least 4 CPU cores and 4 GB RAM for a local recording test.

```sh
npm ci
npm run setup
docker compose up --build
```

Open **http://localhost:5173**. Expand **Create a local test classroom**, enter `DESKMATE_SERVICE_KEY` from your local `.env`, and create a classroom. Join as tutor, copy the student invitation, and open it in a separate browser profile. Enable recording consent in both browsers and start recording from the tutor.

The demo service-key form is for local developers. An LMS must keep that key on its backend and supply only room-scoped invitations to browsers.

Recordings appear under `recordings/<room>/<recording>.mp4` after Egress reports **Complete**. The local API returns file metadata and serves completed files only to authenticated backend services. The LMS must re-check lesson membership before proxying downloads. Retention and backups remain the deployment's responsibility.

To edit the API/demo while using Docker for media:

```sh
docker compose up -d redis livekit
docker compose up -d --no-deps egress
npm run dev
```

Do not also run the Docker `api`/`web` services on those ports. `npm run setup` preserves an existing `.env` and generates local config without printing secrets. Never commit `.env`, `.local`, recording files, or session state.

## Integrate with an LMS

From the **LMS backend**, call `POST /api/sessions` with the service key. Associate the returned room with a lesson and deliver the tutor/student tickets only to the correct authenticated users. Tickets are bearer capabilities: whoever possesses a ticket can act as that role. The engine does not authenticate LMS users for you.

```ts
const response = await fetch(`${rtcApi}/api/sessions`, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${process.env.DESKMATE_SERVICE_KEY}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({ durationMinutes: 60 }),
});
if (!response.ok) throw new Error('Classroom provisioning failed');
const { room, tutorTicket, studentTicket } = await response.json();
```

From a browser, exchange its ticket for a media token, then connect:

```ts
import { Classroom, canvasBoard } from '@deskmate/rtc-client';

const response = await fetch(`${rtcApi}/api/sessions/${room}/token`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${myTicket}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ name: 'Alex' }),
});
if (!response.ok) throw new Error('Classroom access denied');
const classroom = new Classroom();
await classroom.connect(await response.json());
await classroom.enableDevices();
// Tutor only. Keep the canvas origin-clean; cross-origin images can block capture.
await classroom.publishBoard(canvasBoard(document.querySelector('canvas')!, 'drawing'));
// Subscribe to classroom.room events to attach remote cameras, board, and audio.
// See apps/demo/src/main.ts for a complete reference implementation.
// On leaving, release camera, microphone, board tracks, and the room connection:
await classroom.disconnect();
```

The packages are workspace packages; they have not been published to npm. Build and consume locally (or `npm pack` each package) until a release is published.

### Plug in another board

```ts
await classroom.publishBoard({
  id: 'chess',
  capture: () => chessCanvas.captureStream(15),
});
await classroom.sendBoardEvent({
  board: 'chess',
  type: 'move-request',
  payload: { from: 'e2', to: 'e4' },
});
const unsubscribe = classroom.onBoardEvent((event, sender) => {
  // Validate the sender, board schema, turn, and move before applying it.
});
```

Replacing the board stops the previous capture stream. The engine owns and stops tracks returned by `capture()`; supply dedicated tracks, not tracks used elsewhere. HTML/DOM elements cannot be passed directly to `captureStream()`. Render a board into Canvas/WebGL or provide a user-approved `getDisplayMedia()` stream through `streamBoard()`. Data events are capped at 12 KB and are not a persistent document or CRDT.

## API

All endpoints return JSON. The service key is only for session creation. Other endpoints require a room-scoped invitation in `Authorization: Bearer <ticket>`.

| Method | Path                                  | Access / purpose                                        |
| ------ | ------------------------------------- | ------------------------------------------------------- |
| GET    | `/api/health`                         | Process liveness; does not verify SFU/Egress health     |
| POST   | `/api/sessions`                       | Service key; returns room, expiry, and two role tickets |
| POST   | `/api/sessions/:room/token`           | Participant; `{name}`; short-lived media token          |
| GET    | `/api/sessions/:room`                 | Participant; consent and recording state                |
| PUT    | `/api/sessions/:room/consent`         | Participant; `{consent: boolean}`; own role only        |
| POST   | `/api/sessions/:room/recordings`      | Tutor; requires both consents, both participants, board |
| POST   | `/api/sessions/:room/recordings/stop` | Tutor; requests stop and file finalization              |
| DELETE | `/api/sessions/:room`                 | Tutor; disconnect everyone and close classroom          |

Recording status values come from LiveKit: `0` starting, `1` active, `2` ending, `3` complete, `4` failed, `5` aborted, `6` limit reached. Stop acknowledgment is not proof that a usable file exists; poll until complete and inspect `files`/`error`.

## Verification

```sh
npm run check
npx playwright install chromium
npm run test:browser
```

With the real Docker stack already running:

```sh
MEDIA_STACK=1 npm run test:transport
MEDIA_STACK=1 npm run test:media
```

PowerShell: `$env:MEDIA_STACK='1'; npm run test:media`.

The transport test can also run against a native LiveKit server plus the API/demo without Egress. It verifies real camera video, remote audio track subscriptions, a student drawing operation and its returned board pixels, and the recording template with a real hidden subscriber. Actual MP4 encoding is verified only by `test:media`.

Unit tests use a fake media backend to check authorization, consent, concurrent starts, ambiguous errors, and durable state. Browser tests check the demo, invitation handling, and native canvas capture. The separate media test uses two real browser contexts, verifies camera/audio tracks and a student board operation, starts/stops Egress, and checks MP4 completion/size/duration. It requires the full stack; unit tests do not prove successful video transmission or recording.

## Deployment boundaries

This preview has not been production-hardened. Before exposing it publicly:

- Use HTTPS/WSS, a reachable SFU address, firewall configuration and TURN for restrictive networks. Loopback Docker config only works on the local host.
- Integrate authenticated LMS membership before issuing tickets; avoid sharing a tutor ticket with a student. One identity per role is intentional for 1:1 lessons.
- The session JSON store supports **one API process**. Use a transactional database and distributed locking before running multiple API replicas.
- Expired rooms are closed by a 15-second sweep while the API is running. An API outage delays enforcement. LiveKit media tokens already issued remain capabilities until their expiry (up to 10 minutes for initial tokens); an API-level closed flag is not SFU-side token revocation. Add deployment-level revocation/admission enforcement for stronger guarantees.
- Consent is tied to a classroom role, not a verified person. Withdrawal stops Egress, with room deletion as a fallback; if both media-control calls fail, the API cannot guarantee immediate cessation. Monitor and recover media service failures.
- A timed-out recording start remains marked pending to avoid automatic duplicate jobs. Reconcile with Egress before retrying; do not assume a timeout means no job was started.
- MP4 is a visual record, not an editable board history. The canvas demo holds its document in the tutor tab; reload loses it. Persist board state in the LMS/adapter.
- Recordings are not end-to-end encrypted: the recording service must access media. Transport uses WebRTC encryption. Apply storage access control, retention, and backups appropriate to your deployment.
- Recording layout and APIs are implemented, but actual full-stack verification must pass in your deployment. Inspect output for both voices, camera tiles, and readable board content before running paid classes.

For transport/recording behavior, see [LiveKit self-hosting](https://docs.livekit.io/transport/self-hosting/), [Egress](https://docs.livekit.io/transport/self-hosting/egress/), and [custom recording templates](https://docs.livekit.io/transport/media/ingress-egress/egress/custom-template/).

## License

DeskMate RTC code is [MIT licensed](LICENSE). LiveKit and other dependencies retain their own licenses. This repository contains no DeskMate LMS source or credentials.

### LMS recording archives

Service-key-only endpoints: GET /api/recordings/:room lists the persisted archive, including closed rooms; GET /api/recordings/:room/:id/file streams a completed MP4 confined to RECORDING_PATH. Mount recorder output read-only into the API. Participant tickets cannot access these endpoints. Metadata survives room closure and API restarts. Session reads retain consent and return recordingError when recording status is unavailable, so video teaching can continue. Set API_RATE_LIMIT for aggregate trusted LMS traffic and retain per-user rate limits in the LMS.
