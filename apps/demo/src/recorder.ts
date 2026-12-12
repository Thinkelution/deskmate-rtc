import { Room, RoomEvent, Track } from 'livekit-client';
const params = new URLSearchParams(location.search);
const room = new Room({ adaptiveStream: false });
const url = params.get('url'),
  token = params.get('token');
// Remove credentials from the visible URL after reading them. Never log query strings.
history.replaceState(null, '', location.pathname);
let started = false;
function mount(containerId: string, track?: Track) {
  const container = document.getElementById(containerId)!;
  const current = container.querySelector('video');
  if (!track || track.isMuted) {
    if (current) {
      current.srcObject = null;
      current.remove();
    }
    return;
  }
  if (current?.dataset.sid === track.sid) return;
  if (current) {
    current.srcObject = null;
    current.remove();
  }
  const video = track.attach() as HTMLVideoElement;
  video.muted = true;
  video.autoplay = true;
  video.playsInline = true;
  video.dataset.sid = track.sid;
  container.append(video);
  video.addEventListener('loadeddata', signalReady, { once: true });
}
function signalReady() {
  const board = document.querySelector<HTMLVideoElement>('#board video');
  if (!started && board && board.readyState >= 2) {
    // Two animation frames allow the layout and subscribed tracks to paint before capture.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (!started) {
          started = true;
          console.log('START_RECORDING');
        }
      }),
    );
  }
}
function render() {
  const audioIds = new Set<string>();
  for (const identity of ['tutor', 'student']) {
    const participant = room.remoteParticipants.get(identity);
    mount(identity, participant?.getTrackPublication(Track.Source.Camera)?.videoTrack);
    document.querySelector(`#${identity} .label`)!.textContent = participant?.name || identity;
    for (const publication of participant?.audioTrackPublications.values() ?? []) {
      if (!publication.audioTrack) continue;
      const id = `audio-${publication.trackSid}`;
      audioIds.add(id);
      if (!document.getElementById(id)) {
        const audio = publication.audioTrack.attach();
        audio.id = id;
        document.getElementById('audio')!.append(audio);
      }
    }
  }
  mount(
    'board',
    room.remoteParticipants.get('tutor')?.getTrackPublication(Track.Source.ScreenShare)?.videoTrack,
  );
  for (const audio of document.querySelectorAll<HTMLAudioElement>('#audio audio'))
    if (!audioIds.has(audio.id)) {
      audio.srcObject = null;
      audio.remove();
    }
  signalReady();
}
for (const event of [
  RoomEvent.TrackSubscribed,
  RoomEvent.TrackUnsubscribed,
  RoomEvent.TrackMuted,
  RoomEvent.TrackUnmuted,
  RoomEvent.ParticipantDisconnected,
  RoomEvent.ParticipantConnected,
])
  room.on(event, render);
room.on(RoomEvent.Disconnected, () => console.log('END_RECORDING'));
if (url && token) {
  await room.connect(url, token);
  await room.startAudio();
  render();
} else
  document.querySelector('.board')!.textContent = 'Recorder requires a LiveKit egress connection.';
