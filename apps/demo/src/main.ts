import './style.css';
import { Classroom, canvasBoard, RoomEvent, Track, type Role } from '@deskmate/rtc-client';
import type { Participant } from 'livekit-client';

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => el<HTMLInputElement>(id);
const classroom = new Classroom();
const room = classroom.room;
let roomId = '',
  ticket = '',
  role: Role = 'student';
let poll: ReturnType<typeof setInterval> | undefined;
let studentTicket = '';
let drawing = false,
  previous: { x: number; y: number } | undefined;
let statusBusy = false;
const canvas = el<HTMLCanvasElement>('board');
const ctx = canvas.getContext('2d')!;
const message = (text: string) => {
  el('message').textContent = text;
};
function resetCanvas() {
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
}
resetCanvas();

async function request<T = any>(
  path: string,
  method = 'GET',
  body?: unknown,
  credential = ticket,
): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${credential}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Request failed');
  return result as T;
}
function sessionPath(suffix = '') {
  return `/sessions/${encodeURIComponent(roomId)}${suffix}`;
}
function action(id: string, handler: () => Promise<void>) {
  el<HTMLButtonElement>(id).onclick = async () => {
    const button = el<HTMLButtonElement>(id);
    button.disabled = true;
    message('');
    try {
      await handler();
    } catch (error) {
      message((error as Error).message);
    } finally {
      button.disabled = false;
    }
  };
}
// Invitations use fragments so credentials are not sent in HTTP request URLs or referrers.
const invite = new URLSearchParams(location.hash.slice(1));
input('room-id').value = invite.get('room') ?? '';
input('ticket').value = invite.get('ticket') ?? '';
if (invite.has('ticket')) {
  input('name').value = 'Student';
  history.replaceState(null, '', location.pathname);
}

action('create', async () => {
  const created = await request('/sessions', 'POST', {}, input('service-key').value);
  input('service-key').value = '';
  input('room-id').value = created.room;
  input('ticket').value = created.tutorTicket;
  studentTicket = created.studentTicket;
  input('name').value = 'Tutor';
  message('Classroom created. Enter the classroom to copy the student invitation.');
});

function updateMedia() {
  const participants: Participant[] = [room.localParticipant, ...room.remoteParticipants.values()];
  for (const identity of ['tutor', 'student']) {
    let tile = document.getElementById(`tile-${identity}`);
    if (!tile) {
      tile = document.createElement('div');
      tile.id = `tile-${identity}`;
      tile.className = 'video-tile';
      const placeholder = document.createElement('span');
      placeholder.className = 'placeholder';
      placeholder.textContent = `${identity === 'tutor' ? 'Tutor' : 'Student'} camera`;
      const label = document.createElement('span');
      label.className = 'video-label';
      tile.append(placeholder, label);
      el('videos').append(tile);
    }
    const participant = participants.find((p) => p.identity === identity);
    const track = participant?.getTrackPublication(Track.Source.Camera)?.videoTrack;
    tile.querySelector('.video-label')!.textContent = participant?.name || identity;
    let video = tile.querySelector('video');
    if (track && !track.isMuted) {
      if (!video) {
        video = document.createElement('video');
        video.autoplay = true;
        video.playsInline = true;
        video.muted = true;
        tile.append(video);
      }
      if (video.dataset.sid !== track.sid) {
        track.attach(video);
        video.dataset.sid = track.sid;
      }
    } else {
      if (video) {
        video.srcObject = null;
        video.remove();
      }
    }
  }
  // Each remote audio track is attached once; never play the local microphone.
  const audioIds = new Set<string>();
  for (const participant of room.remoteParticipants.values()) {
    for (const publication of participant.audioTrackPublications.values()) {
      if (!publication.audioTrack) continue;
      const id = `audio-${publication.trackSid}`;
      audioIds.add(id);
      if (!document.getElementById(id)) {
        const audio = publication.audioTrack.attach();
        audio.id = id;
        el('audio').append(audio);
      }
    }
  }
  for (const audio of el('audio').querySelectorAll('audio'))
    if (!audioIds.has(audio.id)) {
      audio.srcObject = null;
      audio.remove();
    }
  if (role === 'student') {
    const board = room.remoteParticipants
      .get('tutor')
      ?.getTrackPublication(Track.Source.ScreenShare)?.videoTrack;
    const video = el<HTMLVideoElement>('remote-board');
    if (board && !board.isMuted) {
      if (video.dataset.sid !== board.sid) {
        board.attach(video);
        video.dataset.sid = board.sid;
      }
      video.hidden = false;
    } else {
      video.srcObject = null;
      video.dataset.sid = '';
      video.hidden = true;
    }
    el('board-wait').hidden = !!board && !board.isMuted;
  }
}
for (const event of [
  RoomEvent.TrackSubscribed,
  RoomEvent.TrackUnsubscribed,
  RoomEvent.LocalTrackPublished,
  RoomEvent.LocalTrackUnpublished,
  RoomEvent.ParticipantConnected,
  RoomEvent.ParticipantDisconnected,
  RoomEvent.TrackMuted,
  RoomEvent.TrackUnmuted,
])
  room.on(event, updateMedia);
room.on(RoomEvent.ConnectionStateChanged, (state) => {
  el('connection').textContent = state;
});
room.on(RoomEvent.Disconnected, () => {
  clearInterval(poll);
  el('connection').textContent = 'Disconnected';
  message('You have left the classroom. Reload to join again.');
});

el<HTMLFormElement>('join-form').onsubmit = async (event) => {
  event.preventDefault();
  const button = el('join-form').querySelector<HTMLButtonElement>('button[type=submit]')!;
  button.disabled = true;
  message('Connecting…');
  roomId = input('room-id').value.trim();
  ticket = input('ticket').value.trim();
  try {
    const credentials = await request(sessionPath('/token'), 'POST', {
      name: input('name').value.trim(),
    });
    role = credentials.role;
    await classroom.connect(credentials);
    if (role === 'tutor') {
      await classroom.publishBoard(canvasBoard(canvas));
      resetCanvas();
    }
    el('lobby').hidden = true;
    el('classroom').hidden = false;
    el('role').textContent = role.toUpperCase();
    el('room-label').textContent = roomId;
    canvas.hidden = role !== 'tutor';
    el('input-overlay').hidden = role !== 'student';
    for (const id of ['clear-board', 'start-recording', 'stop-recording', 'end'])
      el(id).hidden = role !== 'tutor';
    if (studentTicket) {
      input('invite-link').value =
        `${location.origin}/#${new URLSearchParams({ room: roomId, ticket: studentTicket })}`;
      el('invitation').hidden = false;
    }
    updateMedia();
    message('');
    // A denied device does not tear down the room or prevent use of the other device.
    const devices = await Promise.allSettled([
      room.localParticipant.setCameraEnabled(true),
      room.localParticipant.setMicrophoneEnabled(true),
    ]);
    if (devices.some((d) => d.status === 'rejected'))
      message(
        'A camera or microphone is unavailable. Check browser permissions and use the controls below to retry.',
      );
    updateButtons();
    await refreshStatus();
    poll = setInterval(() => {
      void refreshStatus();
    }, 3000);
  } catch (error) {
    await classroom.disconnect();
    message((error as Error).message);
  } finally {
    button.disabled = false;
  }
};

function updateButtons() {
  el('mic').textContent = room.localParticipant.isMicrophoneEnabled
    ? 'Mute microphone'
    : 'Enable microphone';
  el('camera').textContent = room.localParticipant.isCameraEnabled
    ? 'Turn camera off'
    : 'Enable camera';
}
action('mic', async () => {
  await room.localParticipant.setMicrophoneEnabled(!room.localParticipant.isMicrophoneEnabled);
  updateButtons();
});
action('camera', async () => {
  await room.localParticipant.setCameraEnabled(!room.localParticipant.isCameraEnabled);
  updateButtons();
});
action('play-audio', async () => {
  await room.startAudio();
});
action('leave', async () => {
  await classroom.disconnect();
  location.reload();
});
action('end', async () => {
  await request(sessionPath(), 'DELETE');
  await classroom.disconnect();
  location.reload();
});
action('copy-invite', async () => {
  await navigator.clipboard.writeText(input('invite-link').value);
  message('Student invitation copied.');
});
action('clear-board', async () => {
  resetCanvas();
});
action('start-recording', async () => {
  await request(sessionPath('/recordings'), 'POST', {});
  await refreshStatus();
});
action('stop-recording', async () => {
  await request(sessionPath('/recordings/stop'), 'POST', {});
  await refreshStatus();
});
input('consent').onchange = async () => {
  const checkbox = input('consent');
  checkbox.disabled = true;
  try {
    await request(sessionPath('/consent'), 'PUT', { consent: checkbox.checked });
    await refreshStatus();
  } catch (error) {
    checkbox.checked = false;
    message((error as Error).message);
  } finally {
    checkbox.disabled = false;
  }
};
async function refreshStatus() {
  if (statusBusy) return;
  statusBusy = true;
  try {
    const status = await request(sessionPath());
    input('consent').checked = status.consent[role];
    el('consent-state').textContent =
      `Tutor: ${status.consent.tutor ? 'agreed' : 'pending'} · Student: ${status.consent.student ? 'agreed' : 'pending'}`;
    const recording =
      status.recordings.find((r: { status: number }) => r.status <= 2) ?? status.recordings.at(-1);
    const labels = [
      'Starting',
      'Recording',
      'Finalizing',
      'Complete',
      'Failed',
      'Aborted',
      'Limit reached',
    ];
    el('record-state').textContent = recording
      ? (labels[recording.status] ?? 'Unknown')
      : status.recordingPending
        ? 'Request unresolved'
        : 'Idle';
    el('record-details').textContent = recording
      ? JSON.stringify(
          {
            id: recording.id,
            ...(recording.error ? { error: recording.error } : {}),
            files: recording.files,
          },
          null,
          2,
        )
      : '';
  } catch (error) {
    message((error as Error).message);
  } finally {
    statusBusy = false;
  }
}

type Segment = { from: { x: number; y: number }; to: { x: number; y: number }; color: string };
function validSegment(value: unknown): value is Segment {
  if (!value || typeof value !== 'object') return false;
  const s = value as Segment;
  return (
    typeof s.color === 'string' &&
    /^#[0-9a-f]{6}$/i.test(s.color) &&
    [s.from, s.to].every(
      (p) =>
        p &&
        Number.isFinite(p.x) &&
        Number.isFinite(p.y) &&
        p.x >= 0 &&
        p.x <= 1 &&
        p.y >= 0 &&
        p.y <= 1,
    )
  );
}
function draw(s: Segment) {
  ctx.strokeStyle = s.color;
  ctx.lineWidth = 4;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(s.from.x * canvas.width, s.from.y * canvas.height);
  ctx.lineTo(s.to.x * canvas.width, s.to.y * canvas.height);
  ctx.stroke();
}
classroom.onBoardEvent((event, sender) => {
  if (
    role === 'tutor' &&
    sender.identity === 'student' &&
    event.board === 'canvas' &&
    event.type === 'stroke' &&
    validSegment(event.payload)
  )
    draw(event.payload);
});
for (const target of [canvas, el<HTMLCanvasElement>('input-overlay')]) {
  const point = (e: PointerEvent) => {
    const r = target.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)),
      y: Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)),
    };
  };
  target.onpointerdown = (event) => {
    drawing = true;
    previous = point(event);
    target.setPointerCapture(event.pointerId);
  };
  target.onpointermove = (event) => {
    if (!drawing || !previous) return;
    const next = point(event);
    const segment = { from: previous, to: next, color: input('ink').value };
    previous = next;
    if (role === 'tutor') draw(segment);
    else
      void classroom
        .sendBoardEvent({ board: 'canvas', type: 'stroke', payload: segment })
        .catch((error) => message(error.message));
  };
  target.onpointerup = target.onpointercancel = () => {
    drawing = false;
    previous = undefined;
  };
}
