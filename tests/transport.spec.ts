import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';

test('real SFU: two cameras, remote audio, student drawing, recorder layout, and leave', async ({
  browser,
  request,
}) => {
  test.skip(process.env.MEDIA_STACK !== '1', 'Requires a running LiveKit server, API and demo');
  const env = parseEnv(await readFile('.env', 'utf8'));
  const response = await request.post('/api/sessions', {
    headers: { authorization: `Bearer ${env.DESKMATE_SERVICE_KEY}` },
    data: {},
  });
  expect(response.status()).toBe(201);
  const { room, tutorTicket, studentTicket } = await response.json();
  const options = {
    baseURL: process.env.DEMO_URL || 'http://localhost:5173',
    permissions: ['camera', 'microphone'],
  };
  const tutorContext = await browser.newContext(options),
    studentContext = await browser.newContext(options);
  const tutor = await tutorContext.newPage(),
    student = await studentContext.newPage();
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
    for (const page of [tutor, student]) {
      await expect(page.locator('#videos video')).toHaveCount(2);
      for (const video of await page.locator('#videos video').all())
        await expect
          .poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth))
          .toBeGreaterThan(0);
      await expect(page.locator('#audio audio')).toHaveCount(1);
    }
    await expect
      .poll(() => student.locator('#remote-board').evaluate((v: HTMLVideoElement) => v.videoWidth))
      .toBe(1280);
    const bounds = await student.locator('#input-overlay').boundingBox();
    await student.mouse.move(bounds!.x + bounds!.width * 0.25, bounds!.y + bounds!.height * 0.5);
    await student.mouse.down();
    await student.mouse.move(bounds!.x + bounds!.width * 0.75, bounds!.y + bounds!.height * 0.5, {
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
    // Verify the authoritative pixels made the return journey as decoded WebRTC video.
    await expect
      .poll(() =>
        student.locator('#remote-board').evaluate((video: HTMLVideoElement) => {
          const canvas = document.createElement('canvas');
          canvas.width = 1280;
          canvas.height = 800;
          const ctx = canvas.getContext('2d')!;
          ctx.drawImage(video, 0, 0, 1280, 800);
          return ctx.getImageData(640, 400, 1, 1).data[0];
        }),
      )
      .toBeLessThan(240);
    // Subscribe using a real hidden recorder token to verify the custom template independently of Egress.
    const { AccessToken } = await import('livekit-server-sdk');
    const recorderToken = new AccessToken(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET, {
      identity: 'recorder-test',
      ttl: 60,
    });
    recorderToken.addGrant({
      roomJoin: true,
      room,
      hidden: true,
      recorder: true,
      canPublish: false,
      canSubscribe: true,
    });
    const recorder = await tutorContext.newPage();
    const signals: string[] = [];
    recorder.on('console', (msg) => signals.push(msg.text()));
    await recorder.goto(
      `/recorder.html?${new URLSearchParams({ url: env.LIVEKIT_PUBLIC_URL!, token: await recorderToken.toJwt() })}`,
    );
    await expect(recorder.locator('video')).toHaveCount(3);
    await expect(recorder.locator('audio')).toHaveCount(2);
    await expect.poll(() => signals.includes('START_RECORDING')).toBe(true);
    await recorder.screenshot({ path: 'test-results/real-classroom-recorder.png' });
    await recorder.close();
    await student.getByRole('button', { name: 'Leave classroom' }).click();
    await expect(tutor.locator('#videos video')).toHaveCount(1);
  } finally {
    await request.delete(`/api/sessions/${room}`, {
      headers: { authorization: `Bearer ${tutorTicket}` },
    });
    await tutorContext.close();
    await studentContext.close();
  }
});
