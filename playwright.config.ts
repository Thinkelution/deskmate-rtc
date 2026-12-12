import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: process.env.DEMO_URL || 'http://localhost:5173',
    browserName: 'chromium',
    launchOptions: {
      args: [
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        '--autoplay-policy=no-user-gesture-required',
      ],
    },
    permissions: ['camera', 'microphone'],
    screenshot: 'only-on-failure',
    trace: 'off',
  },
  webServer:
    process.env.MEDIA_STACK === '1'
      ? undefined
      : {
          command: 'npm run dev -w @deskmate/rtc-demo',
          url: 'http://localhost:5173',
          reuseExistingServer: !process.env.CI,
        },
});
