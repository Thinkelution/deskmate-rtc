import { randomUUID, timingSafeEqual } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { resolve, sep } from 'node:path';
import Fastify, { type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { jwtVerify, SignJWT } from 'jose';
import { AccessToken, TrackSource } from 'livekit-server-sdk';
import { z, ZodError } from 'zod';
import type { Config } from './config.js';
import { livekitBackend, type MediaBackend } from './media.js';
import { SessionStore, type Session, type Role } from './store.js';

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}
const bearer = (req: FastifyRequest) =>
  req.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ?? '';
const active = (status: number) => status >= 0 && status <= 2; // starting, active, ending

export async function createApp(
  config: Config,
  backend: MediaBackend = livekitBackend(config),
  store = new SessionStore(config.DATA_PATH),
) {
  await store.load();
  const app = Fastify({
    bodyLimit: 16_384,
    logger: { redact: ['req.headers.authorization'] },
    requestTimeout: 30_000,
  });
  await app.register(cors, { origin: config.ALLOWED_ORIGIN });
  await app.register(rateLimit, { max: config.API_RATE_LIMIT, timeWindow: '1 minute' });
  const signingKey = new TextEncoder().encode(config.DESKMATE_SIGNING_SECRET);

  function requireService(req: FastifyRequest) {
    const supplied = Buffer.from(bearer(req));
    const expected = Buffer.from(config.DESKMATE_SERVICE_KEY);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
      throw new HttpError(401, 'Service authorization required');
  }
  async function ticket(session: Session, role: Role) {
    return new SignJWT({ room: session.room, role })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('deskmate-rtc')
      .setAudience('classroom-api')
      .setSubject(role)
      .setIssuedAt()
      .setExpirationTime(session.expiresAt)
      .sign(signingKey);
  }
  async function authorize(req: FastifyRequest, tutorOnly = false) {
    let claims;
    try {
      claims = (
        await jwtVerify(bearer(req), signingKey, {
          algorithms: ['HS256'],
          issuer: 'deskmate-rtc',
          audience: 'classroom-api',
        })
      ).payload;
    } catch {
      throw new HttpError(401, 'Invalid or expired classroom invitation');
    }
    const { room } = req.params as { room: string };
    if (claims.room !== room || !['tutor', 'student'].includes(String(claims.role)))
      throw new HttpError(403, 'Invitation does not grant access to this room');
    const role = claims.role as Role;
    if (tutorOnly && role !== 'tutor') throw new HttpError(403, 'Tutor access required');
    const session = store.get(room);
    if (!session || session.closed || session.expiresAt <= Date.now() / 1000)
      throw new HttpError(410, 'Classroom is closed or expired');
    return { session, role };
  }
  async function stopAll(session: Session) {
    const recordings = await backend.recordings(session.room);
    for (const item of recordings.filter((r) => active(r.status)))
      await backend.stopRecording(item.id);
    session.recordingPending = false;
    await store.save(session);
  }

  async function archive(session: Session) {
    const saved = new Map((session.recordings || []).map((item) => [item.id, item]));
    for (const item of await backend.recordings(session.room)) saved.set(item.id, item);
    const recordings = [...saved.values()];
    if (JSON.stringify(recordings) !== JSON.stringify(session.recordings || [])) {
      session.recordings = recordings;
      await store.save(session);
    }
    return recordings;
  }

  app.setErrorHandler((error, req, reply) => {
    if (error instanceof ZodError)
      return reply.code(400).send({
        error: 'Invalid request',
        details: error.issues.map((i) => ({ path: i.path, message: i.message })),
      });
    const status =
      error instanceof HttpError ? error.statusCode : (error as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.code(status).send({ error: (error as Error).message });
    req.log.error(error, 'Classroom operation failed');
    return reply
      .code(502)
      .send({ error: 'Classroom service unavailable; check API and media-service logs' });
  });
  app.get('/api/health', async () => ({ status: 'ok', service: 'deskmate-rtc', version: '0.1.0' }));

  // LMS backends re-authorize lesson membership. Room invitations never grant archive access.
  app.get('/api/recordings/:room', async (req) => {
    requireService(req);
    const session = store.get((req.params as { room: string }).room);
    if (!session) throw new HttpError(404, 'Classroom not found');
    const recordings = await store.exclusive(() => archive(session));
    return { recordings };
  });
  app.get('/api/recordings/:room/:id/file', async (req, reply) => {
    requireService(req);
    const { room, id } = req.params as { room: string; id: string };
    const session = store.get(room);
    if (!session) throw new HttpError(404, 'Recording not found');
    const recordings = await store.exclusive(() => archive(session));
    const recording = recordings.find((item) => item.id === id && item.status === 3);
    const file = recording?.files[0];
    if (!file) throw new HttpError(404, 'Completed recording not found');
    let target: string;
    try {
      const root = await realpath(resolve(config.RECORDING_PATH));
      target = await realpath(resolve(file.filename));
      if (!target.startsWith(root + sep) || !(await stat(target)).isFile()) throw new Error();
    } catch {
      throw new HttpError(404, 'Recording file is unavailable');
    }
    reply
      .header('Cache-Control', 'private, no-store')
      .header('Content-Disposition', 'attachment; filename="lesson.mp4"')
      .type('video/mp4');
    return reply.send(createReadStream(target));
  });

  app.post('/api/sessions', async (req, reply) => {
    requireService(req);
    const { durationMinutes } = z
      .object({ durationMinutes: z.number().int().min(5).max(240).default(120) })
      .strict()
      .parse(req.body ?? {});
    return store.exclusive(async () => {
      const session: Session = {
        room: `dm-${randomUUID()}`,
        expiresAt: Math.floor(Date.now() / 1000) + durationMinutes * 60,
        consent: { tutor: false, student: false },
      };
      await backend.createRoom(session.room);
      await store.save(session);
      return reply.code(201).send({
        room: session.room,
        expiresAt: session.expiresAt,
        tutorTicket: await ticket(session, 'tutor'),
        studentTicket: await ticket(session, 'student'),
      });
    });
  });
  app.post('/api/sessions/:room/token', async (req) => {
    const { session, role } = await authorize(req);
    const { name } = z
      .object({ name: z.string().trim().min(1).max(80) })
      .strict()
      .parse(req.body);
    const token = new AccessToken(config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET, {
      identity: role,
      name,
      ttl: Math.min(600, session.expiresAt - Math.floor(Date.now() / 1000)),
      attributes: { role },
    });
    token.addGrant({
      roomJoin: true,
      room: session.room,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
      canUpdateOwnMetadata: false,
      canPublishSources:
        role === 'tutor'
          ? [TrackSource.CAMERA, TrackSource.MICROPHONE, TrackSource.SCREEN_SHARE]
          : [TrackSource.CAMERA, TrackSource.MICROPHONE],
    });
    return { url: config.LIVEKIT_PUBLIC_URL, token: await token.toJwt(), role, room: session.room };
  });
  app.get('/api/sessions/:room', async (req) => {
    const { session, role } = await authorize(req);
    let recordings = session.recordings || [];
    let recordingError: string | undefined;
    try {
      recordings = await store.exclusive(() => archive(session));
    } catch {
      recordingError = 'Recording service unavailable. Video and board remain available.';
    }
    return {
      room: session.room,
      role,
      expiresAt: session.expiresAt,
      consent: session.consent,
      recordings,
      recordingError,
      recordingPending: !!session.recordingPending,
    };
  });
  app.put('/api/sessions/:room/consent', async (req) =>
    store.exclusive(async () => {
      const { session, role } = await authorize(req);
      const { consent } = z.object({ consent: z.boolean() }).strict().parse(req.body);
      // Persist withdrawal before contacting media service: a failure still blocks future starts.
      session.consent[role] = consent;
      await store.save(session);
      if (!consent) {
        try {
          await stopAll(session);
        } catch (error) {
          // Fail closed: dropping the room stops its room-composite egress as well.
          session.closed = true;
          session.terminationPending = true;
          await store.save(session);
          await backend.deleteRoom(session.room);
          session.terminationPending = false;
          await store.save(session);
          throw error;
        }
      }
      return { consent: session.consent };
    }),
  );
  app.post('/api/sessions/:room/recordings', async (req) =>
    store.exclusive(async () => {
      const { session } = await authorize(req, true);
      if (!session.consent.tutor || !session.consent.student)
        throw new HttpError(409, 'Both participants must consent before recording');
      const recordings = await backend.recordings(session.room);
      const existing = recordings.find((r) => active(r.status));
      if (existing) return existing;
      if (session.recordingPending)
        throw new HttpError(
          409,
          'A previous recording request is unresolved. Stop recording to reconcile it before retrying.',
        );
      const participants = await backend.participants(session.room);
      if (
        !participants.some((p) => p.identity === 'student') ||
        !participants.some((p) => p.identity === 'tutor' && p.hasBoard)
      ) {
        throw new HttpError(409, 'Both participants and the tutor board must be connected');
      }
      session.recordingPending = true;
      await store.save(session);
      // On an ambiguous network failure keep pending=true; retry must not duplicate the recorder.
      const recording = await backend.startRecording(session.room);
      session.egressId = recording.id;
      session.recordings = [...(session.recordings || []), recording];
      session.recordingPending = false;
      await store.save(session);
      return recording;
    }),
  );
  app.post('/api/sessions/:room/recordings/stop', async (req) =>
    store.exclusive(async () => {
      const { session } = await authorize(req, true);
      await stopAll(session);
      return { status: 'stopping', recordings: await backend.recordings(session.room) };
    }),
  );
  app.delete('/api/sessions/:room', async (req) =>
    store.exclusive(async () => {
      const { session } = await authorize(req, true);
      session.closed = true;
      session.terminationPending = true;
      await store.save(session);
      await backend.deleteRoom(session.room);
      session.terminationPending = false;
      await store.save(session);
      return { status: 'closed' };
    }),
  );

  // Token expiration alone doesn't evict an already-connected participant.
  const expirationTimer = setInterval(() => {
    void store
      .exclusive(async () => {
        for (const session of store.values()) {
          if (
            session.egressId &&
            (!session.recordings?.length || session.recordings.some((item) => active(item.status)))
          ) {
            try {
              await archive(session);
            } catch (error) {
              app.log.error(error, 'Could not update recording archive; will retry');
            }
          }
          if (
            session.terminationPending ||
            (!session.closed && session.expiresAt <= Date.now() / 1000)
          ) {
            try {
              await backend.deleteRoom(session.room);
              session.closed = true;
              session.terminationPending = false;
              await store.save(session);
            } catch (error) {
              app.log.error(error, 'Could not expire classroom; will retry');
            }
          }
        }
      })
      .catch((error) => app.log.error(error));
  }, 15_000);
  expirationTimer.unref();
  app.addHook('onClose', async () => clearInterval(expirationTimer));
  return app;
}
