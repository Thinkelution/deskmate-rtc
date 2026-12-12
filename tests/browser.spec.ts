import { test, expect } from '@playwright/test';

test('lobby is usable at desktop and mobile widths', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Join your lesson' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Enter classroom/ })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByLabel('Your name').fill('Alice');
  await expect(page.getByLabel('Your name')).toHaveValue('Alice');
});
test('invitation is read from fragment then removed from address bar', async ({ page }) => {
  await page.goto('/#room=dm-test&ticket=test-invitation');
  await expect(page.getByLabel('Room ID')).toHaveValue('dm-test');
  await expect(page.getByLabel('Classroom invitation', { exact: true })).toHaveValue(
    'test-invitation',
  );
  await expect(page).toHaveURL('http://localhost:5173/');
});
test('rejected invitation displays error and enables retry', async ({ page }) => {
  await page.route('**/api/sessions/dm-test/token', (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Invalid or expired classroom invitation' }),
    }),
  );
  await page.goto('/#room=dm-test&ticket=bad');
  await page.getByRole('button', { name: /Enter classroom/ }).click();
  await expect(page.getByRole('status')).toContainText('Invalid or expired classroom invitation');
  await expect(page.getByRole('button', { name: /Enter classroom/ })).toBeEnabled();
});
test('canvas capture produces real video and stops its media tracks', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const canvas = document.querySelector<HTMLCanvasElement>('#board')!;
    const stream = canvas.captureStream(15);
    const track = stream.getVideoTracks()[0]!;
    const video = document.createElement('video');
    video.muted = true;
    video.srcObject = stream;
    document.body.append(video);
    const playing = video.play();
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#f00';
    ctx.fillRect(10, 10, 100, 100);
    await playing;
    const size = { width: video.videoWidth, height: video.videoHeight };
    track.stop();
    video.srcObject = null;
    video.remove();
    return { ...size, stopped: track.readyState === 'ended' };
  });
  expect(result).toEqual({ width: 1280, height: 800, stopped: true });
});
test('recorder without credentials fails visibly without joining a room', async ({ page }) => {
  await page.goto('/recorder.html');
  await expect(page.getByText('Recorder requires a LiveKit egress connection.')).toBeVisible();
});
