import { randomUUID } from 'node:crypto';
import {
  EgressClient,
  RoomServiceClient,
  EncodedFileOutput,
  EncodedFileType,
  EncodingOptionsPreset,
  TrackSource,
} from 'livekit-server-sdk';
import type { Config } from './config.js';

export interface Recording {
  id: string;
  status: number;
  error: string;
  files: Array<{ filename: string; location: string; size: string; duration: string }>;
}
export interface MediaBackend {
  createRoom(room: string): Promise<void>;
  deleteRoom(room: string): Promise<void>;
  participants(room: string): Promise<Array<{ identity: string; hasBoard: boolean }>>;
  startRecording(room: string): Promise<Recording>;
  stopRecording(id: string): Promise<Recording>;
  recordings(room: string): Promise<Recording[]>;
}

export function livekitBackend(config: Config): MediaBackend {
  const rooms = new RoomServiceClient(
    config.LIVEKIT_URL,
    config.LIVEKIT_API_KEY,
    config.LIVEKIT_API_SECRET,
    { requestTimeout: 15 },
  );
  const egress = new EgressClient(
    config.LIVEKIT_URL,
    config.LIVEKIT_API_KEY,
    config.LIVEKIT_API_SECRET,
    { requestTimeout: 20 },
  );
  const view = (info: Awaited<ReturnType<EgressClient['stopEgress']>>): Recording => ({
    id: info.egressId,
    status: info.status,
    error: info.error,
    files: info.fileResults.map((f) => ({
      filename: f.filename,
      location: f.location,
      size: String(f.size),
      duration: String(f.duration),
    })),
  });
  return {
    async createRoom(name) {
      await rooms.createRoom({ name, maxParticipants: 2, emptyTimeout: 300, departureTimeout: 30 });
    },
    async deleteRoom(name) {
      await rooms.deleteRoom(name);
    },
    async participants(name) {
      return (await rooms.listParticipants(name)).map((p) => ({
        identity: p.identity,
        hasBoard: p.tracks.some(
          (t) => t.source === TrackSource.SCREEN_SHARE && t.name.startsWith('board:') && !t.muted,
        ),
      }));
    },
    async startRecording(room) {
      const output = new EncodedFileOutput({
        fileType: EncodedFileType.MP4,
        filepath: `${config.RECORDING_PATH}/${room}/${randomUUID()}.mp4`,
      });
      return view(
        await egress.startRoomCompositeEgress(room, output, {
          customBaseUrl: config.RECORDER_URL,
          layout: 'classroom',
          encodingOptions: EncodingOptionsPreset.H264_1080P_30,
        }),
      );
    },
    async stopRecording(id) {
      return view(await egress.stopEgress(id));
    },
    async recordings(roomName) {
      return (await egress.listEgress({ roomName })).map(view);
    },
  };
}
