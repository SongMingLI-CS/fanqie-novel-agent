import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const e2eDir = path.dirname(fileURLToPath(import.meta.url))
const frontendDir = path.resolve(e2eDir, '..')
const repositoryDir = path.resolve(frontendDir, '..')
const [service] = process.argv.slice(2)
const dataDir = process.env.FANQIE_E2E_DATA_DIR

if (!dataDir || !['api', 'frontend'].includes(service)) {
  throw new Error('start-service requires an E2E data directory and api/frontend service name')
}

const executable = service === 'api' ? (process.env.PYTHON || 'python') : process.execPath
const args = service === 'api'
  ? ['-m', 'novel_agent.server']
  : [path.join(frontendDir, 'node_modules', 'vite', 'bin', 'vite.js'), '--host', '127.0.0.1', '--port', '5178', '--strictPort']
const child = spawn(executable, args, {
  cwd: service === 'api' ? repositoryDir : frontendDir,
  env: process.env,
  stdio: 'inherit',
  windowsHide: true,
})

mkdirSync(dataDir, { recursive: true })
writeFileSync(path.join(dataDir, `.fanqie-e2e-${service}.pid`), String(child.pid ?? ''), 'utf8')

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal))
}

child.on('error', (error) => {
  console.error(`Could not start E2E ${service}: ${error.message}`)
  process.exitCode = 1
})
child.on('exit', (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0)
})
