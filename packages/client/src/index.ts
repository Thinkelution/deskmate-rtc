import { LocalVideoTrack, Room, RoomEvent, Track, type RemoteParticipant } from 'livekit-client';

export { RoomEvent, Track } from 'livekit-client';
export type Role = 'tutor' | 'student';
export interface JoinCredentials {
  url: string;
  token: string;
  role: Role;
  room: string;
}
/** A board supplies pixels, independently of its rendering technology or subject. */
export interface BoardSource {
  id: string;
  capture(): MediaStream | Promise<MediaStream>;
  /** Release adapter resources (timers, rendering contexts) after capture ends. */
  dispose?(): void;
}
export interface BoardEvent {
  board: string;
  type: string;
  payload: unknown;
}
const TOPIC = 'deskmate.board.v1';
const MAX_BYTES = 12_000;
const encoder = new TextEncoder();

export function encodeBoardEvent(event: BoardEvent): Uint8Array<ArrayBuffer> {
  if (!event.board || event.board.length > 80 || !event.type || event.type.length > 80) {
    throw new Error('Board and event type must contain 1–80 characters');
  }
  const bytes = encoder.encode(JSON.stringify(event));
  if (bytes.byteLength > MAX_BYTES)
    throw new Error('Board event exceeds 12 KB; send smaller operations');
  return bytes;
}

export function decodeBoardEvent(bytes: Uint8Array): BoardEvent | undefined {
  if (bytes.byteLength > MAX_BYTES) return;
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes));
    if (
      !value ||
      typeof value.board !== 'string' ||
      !value.board ||
      value.board.length > 80 ||
      typeof value.type !== 'string' ||
      !value.type ||
      value.type.length > 80 ||
      !('payload' in value)
    )
      return;
    return { board: value.board, type: value.type, payload: value.payload };
  } catch {
    return;
  }
}

export function canvasBoard(canvas: HTMLCanvasElement, id = 'canvas', fps = 15): BoardSource {
  if (!Number.isFinite(fps) || fps < 1 || fps > 30)
    throw new Error('Board frame rate must be 1–30');
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    id,
    capture() {
      if (timer) throw new Error('This board adapter is already capturing');
      // Keep producing frames even when a static board has not changed. A newly
      // subscribed participant or recorder still needs an independently decodable frame.
      const mirror = document.createElement('canvas');
      mirror.width = canvas.width;
      mirror.height = canvas.height;
      const context = mirror.getContext('2d')!;
      const stream = mirror.captureStream(fps);
      const paint = () => {
        if (mirror.width !== canvas.width) mirror.width = canvas.width;
        if (mirror.height !== canvas.height) mirror.height = canvas.height;
        context.drawImage(canvas, 0, 0);
      };
      try {
        paint();
      } catch (error) {
        stream.getTracks().forEach((t) => t.stop());
        throw error;
      }
      timer = setInterval(paint, 1000 / fps);
      return stream;
    },
    dispose() {
      clearInterval(timer);
      timer = undefined;
    },
  };
}

/** Canvas/WebGL can use captureStream; DOM boards may provide a display-capture stream. */
export function streamBoard(id: string, capture: BoardSource['capture']): BoardSource {
  return { id, capture };
}

export class Classroom {
  readonly room = new Room({ adaptiveStream: true, dynacast: true });
  private board?: LocalVideoTrack;
  private boardStream?: MediaStream;
  private boardSource?: BoardSource;
  private role?: Role;
  private boardQueue: Promise<unknown> = Promise.resolve();

  constructor() {
    this.room.on(RoomEvent.Disconnected, () => {
      // Server-side room closure must release adapter timers as well as media.
      this.board?.stop();
      this.board = undefined;
      this.boardStream?.getTracks().forEach((track) => track.stop());
      this.boardStream = undefined;
      this.boardSource?.dispose?.();
      this.boardSource = undefined;
      this.role = undefined;
    });
  }

  async connect(credentials: JoinCredentials): Promise<void> {
    this.role = credentials.role;
    try {
      await this.room.connect(credentials.url, credentials.token);
    } catch (error) {
      this.role = undefined;
      await this.room.disconnect();
      throw error;
    }
  }

  async enableDevices(camera = true, microphone = true): Promise<void> {
    // Separate calls make it possible to join with either device unavailable.
    await this.room.localParticipant.setCameraEnabled(camera);
    await this.room.localParticipant.setMicrophoneEnabled(microphone);
  }

  publishBoard(source: BoardSource): Promise<void> {
    const operation = this.boardQueue.then(async () => {
      if (this.role !== 'tutor')
        throw new Error('Only the tutor can publish the authoritative board');
      if (!source.id || source.id.length > 80)
        throw new Error('Board id must contain 1–80 characters');
      const stream = await source.capture();
      const mediaTrack = stream.getVideoTracks()[0];
      if (!mediaTrack) {
        stream.getTracks().forEach((t) => t.stop());
        source.dispose?.();
        throw new Error('Board source has no video track');
      }
      try {
        await this.releaseBoard();
      } catch (error) {
        stream.getTracks().forEach((t) => t.stop());
        source.dispose?.();
        throw error;
      }
      const track = new LocalVideoTrack(mediaTrack, undefined, true);
      try {
        await this.room.localParticipant.publishTrack(track, {
          name: `board:${source.id}`,
          source: Track.Source.ScreenShare,
          simulcast: false,
          videoCodec: 'vp8',
          screenShareEncoding: { maxBitrate: 2_000_000, maxFramerate: 15 },
        });
        this.board = track;
        this.boardStream = stream;
        this.boardSource = source;
      } catch (error) {
        track.stop();
        stream.getTracks().forEach((t) => t.stop());
        source.dispose?.();
        throw error;
      }
    });
    this.boardQueue = operation.catch(() => {});
    return operation;
  }

  private async releaseBoard(): Promise<void> {
    const track = this.board;
    this.board = undefined;
    try {
      if (track) await this.room.localParticipant.unpublishTrack(track);
    } finally {
      track?.stop();
      this.boardStream?.getTracks().forEach((t) => t.stop());
      this.boardStream = undefined;
      this.boardSource?.dispose?.();
      this.boardSource = undefined;
    }
  }

  async sendBoardEvent(event: BoardEvent): Promise<void> {
    await this.room.localParticipant.publishData(encodeBoardEvent(event), {
      reliable: true,
      topic: TOPIC,
    });
  }

  /** Operations are live only: the board adapter owns validation, snapshots and persistence. */
  onBoardEvent(handler: (event: BoardEvent, sender: RemoteParticipant) => void): () => void {
    const listener = (
      bytes: Uint8Array,
      sender?: RemoteParticipant,
      _kind?: unknown,
      topic?: string,
    ) => {
      if (topic !== TOPIC || !sender || !['tutor', 'student'].includes(sender.identity)) return;
      const event = decodeBoardEvent(bytes);
      if (event) handler(event, sender);
    };
    this.room.on(RoomEvent.DataReceived, listener);
    return () => this.room.off(RoomEvent.DataReceived, listener);
  }

  async disconnect(): Promise<void> {
    await this.boardQueue;
    try {
      await this.releaseBoard();
    } finally {
      await this.room.disconnect(true);
      this.role = undefined;
    }
  }
}
