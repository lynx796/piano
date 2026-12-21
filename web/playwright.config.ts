import { defineConfig, devices } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// E2E_BASE_URL runs the suite against an already running server (e.g. the Docker stack).
const external = process.env.E2E_BASE_URL
const port = 8765
const data = mkdtempSync(join(tmpdir(), 'piano-e2e-'))
const fakeMic = resolve('e2e/fixtures/c4-repeated.wav')

export default defineConfig({
  testDir: 'e2e',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: { baseURL: external ?? `http://127.0.0.1:${port}`, trace: 'retain-on-failure' },
  webServer: external ? undefined : {
    command: `${resolve("../server/.venv/bin/python")} -m uvicorn --factory app.main:create_app --app-dir ../server --host 127.0.0.1 --port ${port}`,
    url: `http://127.0.0.1:${port}/api/health`,
    reuseExistingServer: false,
    env: {
      PIANO_DATA_DIR: data,
      PIANO_STATIC_DIR: resolve('dist'),
      PIANO_ADMIN_TOKEN: 'e2e-admin-secret',
      PIANO_TOKEN_CREATION: 'admin',
    },
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        permissions: ['microphone'],
        launchOptions: {
          args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${fakeMic}`,
            '--autoplay-policy=no-user-gesture-required'],
        },
      },
    },
    // iPad Safari stand-in: WebKit engine, iPad viewport and touch.
    { name: 'webkit-ipad', use: { ...devices['iPad Pro 11 landscape'] } },
  ],
})
