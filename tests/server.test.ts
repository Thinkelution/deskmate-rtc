import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeJwt, SignJWT } from 'jose';
import { createApp } from '../packages/server/src/app.js';
import { readConfig } from '../packages/server/src/config.js';
import { SessionStore } from '../packages/server/src/store.js';
import type { MediaBackend, Recording } from '../packages/server/src/media.js';

const config = readConfig({
  LIVEKIT_URL: 'http://localhost:7880',
  LIVEKIT_PUBLIC_URL: 'ws://localhost:7880',
  LIVEKIT_API_KEY: 'test-key',
  LIVEKIT_API_SECRET: 'l'.repeat(40),
  DESKMATE_SERVICE_KEY: 's'.repeat(40),
  DESKMATE_SIGNING_SECRET: 'j'.repeat(40),
  RECORDER_URL: 'http://localhost:5173/recorder.html',
});
async function fixture(t: { after(fn: () => Promise<unknown>): void }) {
  const recordings: Recording[] = [];
  const state = {
    starts: 0,
    stops: 0,
    deletes: 0,
    hasBoard: true,
    studentPresent: true,
    failStart: false,
    failStop: false,
  };
  const media: MediaBackend = {
    async createRoom() {},
    async deleteRoom() {
      state.deletes++;
    },
    async participants() {
      return [
        { identity: 'tutor', hasBoard: state.hasBoard },
        ...(state.studentPresent ? [{ identity: 'student', hasBoard: false }] : []),
      ];
    },
    async startRecording() {
      state.starts++;
      if (state.failStart) throw new Error('ambiguous timeout');
      const result = { id: `EG_${state.starts}`, status: 1, error: '', files: [] };
      recordings.push(result);
      return result;
    },
    async stopRecording(id) {
      if (state.failStop) throw new Error('egress offline');
      state.stops++;
      const result = recordings.find((r) => r.id === id)!;
      result.status = 3;
      return result;
    },
    async recordings() {
      return recordings;
    },
  };
  const app = await createApp(config, media, new SessionStore());
  t.after(() => app.close());
  const call = (url: string, token = '', method: any = 'GET', payload?: any) =>
    app.inject({ url, method, headers: { authorization: `Bearer ${token}` }, payload });
  const created = await call('/api/sessions', config.DESKMATE_SERVICE_KEY, 'POST', {});
  assert.equal(created.statusCode, 201);
  const session = created.json();
  const path = `/api/sessions/${session.room}`;
  const consent = async () => {
    for (const token of [session.tutorTicket, session.studentTicket])
      assert.equal(
        (await call(`${path}/consent`, token, 'PUT', { consent: true })).statusCode,
        200,
      );
  };
  return { app, call, state, session, path, consent, recordings };
}

test('archive survives room closure and is restricted to backend authorization', async (t) => {
  const f = await fixture(t);
  await f.consent();
  await f.call(`${f.path}/recordings`, f.session.tutorTicket, 'POST', {});
  await f.call(f.path, f.session.tutorTicket, 'DELETE');
  // LiveKit Egress finalizes asynchronously when the room closes.
  f.recordings[0]!.status = 3;
  const url = `/api/recordings/${f.session.room}`;
  for (const token of ['', f.session.tutorTicket, f.session.studentTicket])
    assert.equal((await f.call(url, token)).statusCode, 401);
  const result = await f.call(url, config.DESKMATE_SERVICE_KEY);
  assert.equal(result.statusCode, 200);
  assert.equal(result.json().recordings[0].status, 3);
  assert.equal((await f.call(`${url}/EG_1/file`, config.DESKMATE_SERVICE_KEY)).statusCode, 404);
  assert.equal(
    (await f.call('/api/recordings/unknown', config.DESKMATE_SERVICE_KEY)).statusCode,
    404,
  );
});

test('download streams only completed files inside the recording directory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rtc-download-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'lesson.mp4'), 'test-recording');
  const records: Recording[] = [
    {
      id: 'EG_safe',
      status: 3,
      error: '',
      files: [{ filename: join(root, 'lesson.mp4'), location: '', size: '14', duration: '1' }],
    },
  ];
  const backend: MediaBackend = {
    async createRoom() {},
    async deleteRoom() {},
    async participants() {
      return [];
    },
    async startRecording() {
      return records[0]!;
    },
    async stopRecording() {
      return records[0]!;
    },
    async recordings() {
      return records;
    },
  };
  const app = await createApp({ ...config, RECORDING_PATH: root }, backend, new SessionStore());
  t.after(() => app.close());
  const headers = { authorization: `Bearer ${config.DESKMATE_SERVICE_KEY}` };
  const session = (
    await app.inject({ method: 'POST', url: '/api/sessions', headers, payload: {} })
  ).json();
  const url = `/api/recordings/${session.room}/EG_safe/file`;
  assert.equal((await app.inject({ url, headers })).body, 'test-recording');
  records[0]!.files[0]!.filename = join(root, '..', 'outside.mp4');
  assert.equal((await app.inject({ url, headers })).statusCode, 404);
  records[0]!.status = 1;
  assert.equal((await app.inject({ url, headers })).statusCode, 404);
});

test('creation requires backend authorization; requests reject unknown fields', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.call('/api/sessions', '', 'POST', {})).statusCode, 401);
  assert.equal(
    (await f.call('/api/sessions', config.DESKMATE_SERVICE_KEY, 'POST', { durationMinutes: 999 }))
      .statusCode,
    400,
  );
  assert.equal(
    (await f.call('/api/sessions', config.DESKMATE_SERVICE_KEY, 'POST', { role: 'admin' }))
      .statusCode,
    400,
  );
});
test('tokens bind room and role; students cannot publish a board or administer rooms', async (t) => {
  const f = await fixture(t);
  const result = await f.call(`${f.path}/token`, f.session.studentTicket, 'POST', {
    name: 'Learner',
  });
  assert.equal(result.statusCode, 200);
  const claims = decodeJwt(result.json().token);
  assert.equal(claims.sub, 'student');
  assert.equal((claims.video as any).room, f.session.room);
  assert.deepEqual((claims.video as any).canPublishSources, ['camera', 'microphone']);
  assert.equal((claims.video as any).canUpdateOwnMetadata, false);
  assert.equal(
    (await f.call(`${f.path}/recordings`, f.session.studentTicket, 'POST', {})).statusCode,
    403,
  );
  assert.equal((await f.call(f.path, f.session.studentTicket, 'DELETE')).statusCode, 403);
  assert.equal(
    (
      await f.call('/api/sessions/different-room/token', f.session.tutorTicket, 'POST', {
        name: 'Tutor',
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (await f.call(`${f.path}/token`, `${f.session.tutorTicket}tampered`, 'POST', { name: 'Tutor' }))
      .statusCode,
    401,
  );
});
test('expired invitations cannot mint media tokens', async (t) => {
  const f = await fixture(t);
  const expired = await new SignJWT({ room: f.session.room, role: 'tutor' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('deskmate-rtc')
    .setAudience('classroom-api')
    .setExpirationTime(1)
    .sign(new TextEncoder().encode(config.DESKMATE_SIGNING_SECRET));
  assert.equal(
    (await f.call(`${f.path}/token`, expired, 'POST', { name: 'Tutor' })).statusCode,
    401,
  );
});
test('recording requires both consents, both participants, and a board', async (t) => {
  const f = await fixture(t);
  const record = () => f.call(`${f.path}/recordings`, f.session.tutorTicket, 'POST', {});
  assert.equal((await record()).statusCode, 409);
  await f.consent();
  f.state.hasBoard = false;
  assert.equal((await record()).statusCode, 409);
  f.state.hasBoard = true;
  f.state.studentPresent = false;
  assert.equal((await record()).statusCode, 409);
  f.state.studentPresent = true;
  assert.equal((await record()).statusCode, 200);
  assert.equal(f.state.starts, 1);
});
test('concurrent record requests create only one recorder', async (t) => {
  const f = await fixture(t);
  await f.consent();
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      f.call(`${f.path}/recordings`, f.session.tutorTicket, 'POST', {}),
    ),
  );
  assert.ok(results.every((r) => r.statusCode === 200));
  assert.equal(f.state.starts, 1);
});
test('ambiguous recording failure blocks duplicate starts until reconciled', async (t) => {
  const f = await fixture(t);
  await f.consent();
  f.state.failStart = true;
  assert.equal(
    (await f.call(`${f.path}/recordings`, f.session.tutorTicket, 'POST', {})).statusCode,
    502,
  );
  assert.equal(
    (await f.call(`${f.path}/recordings`, f.session.tutorTicket, 'POST', {})).statusCode,
    409,
  );
  assert.equal(f.state.starts, 1);
});
test('student can withdraw consent and stop an active recording', async (t) => {
  const f = await fixture(t);
  await f.consent();
  await f.call(`${f.path}/recordings`, f.session.tutorTicket, 'POST', {});
  assert.equal(
    (await f.call(`${f.path}/consent`, f.session.studentTicket, 'PUT', { consent: false }))
      .statusCode,
    200,
  );
  assert.equal(f.state.stops, 1);
  assert.equal(
    (await f.call(`${f.path}/recordings`, f.session.tutorTicket, 'POST', {})).statusCode,
    409,
  );
});
test('failed recording stop closes the room on consent withdrawal', async (t) => {
  const f = await fixture(t);
  await f.consent();
  await f.call(`${f.path}/recordings`, f.session.tutorTicket, 'POST', {});
  f.state.failStop = true;
  assert.equal(
    (await f.call(`${f.path}/consent`, f.session.studentTicket, 'PUT', { consent: false }))
      .statusCode,
    502,
  );
  assert.equal(f.state.deletes, 1);
  assert.equal(
    (await f.call(`${f.path}/token`, f.session.tutorTicket, 'POST', { name: 'Tutor' })).statusCode,
    410,
  );
});
test('ending a classroom prevents further joins', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.call(f.path, f.session.tutorTicket, 'DELETE')).statusCode, 200);
  assert.equal(
    (await f.call(`${f.path}/token`, f.session.studentTicket, 'POST', { name: 'Student' }))
      .statusCode,
    410,
  );
});
test('store persists consent and pending recorder markers across restarts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'deskmate-store-'));
  try {
    const path = join(directory, 'sessions.json');
    const store = new SessionStore(path);
    await store.load();
    await store.exclusive(() =>
      store.save({
        room: 'dm-test',
        expiresAt: 123,
        consent: { tutor: true, student: false },
        recordingPending: true,
      }),
    );
    const reloaded = new SessionStore(path);
    await reloaded.load();
    assert.deepEqual(reloaded.get('dm-test'), store.get('dm-test'));
  } finally {
    await rm(directory, { recursive: true });
  }
});
