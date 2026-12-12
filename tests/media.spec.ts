import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';

test('two browsers exchange media and board, then record a complete MP4', async ({
  browser,
  request,
}) => {
  test.skip(
    process.env.MEDIA_STACK !== '1',
    'Requires the real Docker media stack; mocks cannot verify WebRTC or egress',
  );
  test.setTimeout(180_000);
  const env = parseEnv(await readFile('.env', 'utf8'));
  const created = await request.post('/api/sessions', {
    headers: { authorization: `Bearer ${env.DESKMATE_SERVICE_KEY}` },
    data: {},
  });
  expect(created.status()).toBe(201);
  const { room, tutorTicket, studentTicket } = await created.json();
  const contextOptions = {
    baseURL: process.env.DEMO_URL || 'http://localhost:5173',
    permissions: ['camera', 'microphone'],
  };
  const contexts = await Promise.all([
    browser.newContext(contextOptions),
    browser.newContext(contextOptions),
  ]);
  const tutor = await contexts[0]!.newPage(),
    student = await contexts[1]!.newPage();
  const call = (suffix: string, data = {}) =>
    request.post(`/api/sessions/${room}${suffix}`, {
      headers: { authorization: `Bearer ${tutorTicket}` },
      data,
    });
  try {
    for (const [page, ticket, name] of [
      [tutor, tutorTicket, 'Tutor'],
      [student, studentTicket, 'Student'],
    ] as const) {
      await page.goto(`/#${new URLSearchParams({ room, ticket })}`);
      await page.getByLabel('Your name').fill(name);
      await page.getByRole('button', { name: /Enter classroom/ }).click();
      await expect(page.locator('#connection')).toHaveText('connected');
    }
    await expect
      .poll(() => student.locator('#remote-board').evaluate((v: HTMLVideoElement) => v.videoWidth))
      .toBeGreaterThan(0);
    for (const page of [tutor, student]) {
      await expect(page.locator('#videos video')).toHaveCount(2);
      for (const video of await page.locator('#videos video').all()) {
        await expect
          .poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth))
          .toBeGreaterThan(0);
      }
      await expect(page.locator('#audio audio')).toHaveCount(1);
      await page.getByLabel('I agree to recording this lesson').check();
    }
    // Draw from the student: the tutor receives the data operation and republishes board pixels.
    const board = await student.locator('#input-overlay').boundingBox();
    await student.mouse.move(board!.x + board!.width * 0.25, board!.y + board!.height * 0.5);
    await student.mouse.down();
    await student.mouse.move(board!.x + board!.width * 0.75, board!.y + board!.height * 0.5, {
      steps: 8,
    });
    await student.mouse.up();
    await expect
      .poll(() =>
        tutor
          .locator('#board')
          .evaluate(
            (c: HTMLCanvasElement) => c.getContext('2d')!.getImageData(640, 400, 1, 1).data[0],
          ),
      )
      .toBeLessThan(240);
    await expect(tutor.locator('#consent-state')).toHaveText('Tutor: agreed · Student: agreed');
    const recording = await call('/recordings');
    expect(recording.ok()).toBe(true);
    const { id } = await recording.json();
    const getRecording = async () =>
      (
        await (
          await request.get(`/api/sessions/${room}`, {
            headers: { authorization: `Bearer ${tutorTicket}` },
          })
        ).json()
      ).recordings.find((r: any) => r.id === id);
    await expect.poll(async () => (await getRecording()).status, { timeout: 60_000 }).toBe(1);
    // Duration is intentional: verify an actual playable recording, not just egress job creation.
    await new Promise((resolve) => setTimeout(resolve, 5000));
    expect((await call('/recordings/stop')).ok()).toBe(true);
    await expect.poll(async () => (await getRecording()).status, { timeout: 60_000 }).toBe(3);
    const complete = await getRecording();
    expect(BigInt(complete.files[0].size)).toBeGreaterThan(1000n);
    expect(BigInt(complete.files[0].duration)).toBeGreaterThan(1_000_000_000n);
  } finally {
    await request.delete(`/api/sessions/${room}`, {
      headers: { authorization: `Bearer ${tutorTicket}` },
    });
    await Promise.all(contexts.map((c) => c.close()));
  }
});
