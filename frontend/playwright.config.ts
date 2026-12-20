import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@playwright/test'

const frontendDir = path.dirname(fileURLToPath(import.meta.url))
const repositoryDir = path.resolve(frontendDir, '..')
const dataDir = mkdtempSync(path.join(os.tmpdir(), 'fanqie-novel-agent-e2e-'))
const authToken = 'playwright-local-e2e-token'

execFileSync('python', [path.join(frontendDir, 'e2e', 'seed.py')], {
  cwd: repositoryDir,
  env: { ...process.env, NOVEL_DATA_DIR: dataDir },
  stdio: 'inherit',
})

process.env.FANQIE_E2E_DATA_DIR = dataDir

export default defineConfig({
  testDir: './e2e',
  testMatch: '*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  outputDir: '../output/playwright/results',
  globalTeardown: './e2e/global-teardown.ts',
  use: {
    baseURL: 'http://127.0.0.1:5178',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: [
    {
      command: 'node frontend/e2e/start-service.mjs api',
      cwd: repositoryDir,
      url: 'http://127.0.0.1:8878/healthz',
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        NOVEL_HOST: '127.0.0.1',
        NOVEL_PORT: '8878',
        NOVEL_DATA_DIR: dataDir,
        NOVEL_AUTH_TOKEN: authToken,
        FANQIE_E2E_DATA_DIR: dataDir,
      },
    },
    {
      command: 'node e2e/start-service.mjs frontend',
      cwd: frontendDir,
      url: 'http://127.0.0.1:5178',
      reuseExistingServer: false,
      timeout: 30_000,
      env: { VITE_API_TARGET: 'http://127.0.0.1:8878', FANQIE_E2E_DATA_DIR: dataDir },
    },
  ],
})
