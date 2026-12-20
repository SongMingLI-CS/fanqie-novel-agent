import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { FullConfig } from '@playwright/test'

function stopTrackedChild(dataDir: string, service: 'api' | 'frontend') {
  let pid: number
  try {
    const value = readFileSync(path.join(dataDir, `.fanqie-e2e-${service}.pid`), 'utf8').trim()
    pid = Number(value)
    if (!Number.isInteger(pid) || pid <= 0) return
  } catch { return }

  if (process.platform === 'win32') {
    // Stop only the exact child recorded by start-service, and only if its
    // command line still matches the service we launched. Never scan a port.
    const marker = service === 'api' ? 'novel_agent.server' : 'vite.js.*--port 5178'
    const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if ($p -and $p.CommandLine -match '${marker}') { Stop-Process -Id ${pid} -Force }`
    try { execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { stdio: 'ignore' }) } catch { /* already exited */ }
    return
  }

  try {
    const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    const marker = service === 'api' ? 'novel_agent.server' : 'vite.js'
    if (command.includes(marker)) process.kill(pid, 'SIGTERM')
  } catch { /* already exited or process metadata is unavailable */ }
}

export default function globalTeardown(_config: FullConfig) {
  const dataDir = process.env.FANQIE_E2E_DATA_DIR
  if (!dataDir) return
  stopTrackedChild(dataDir, 'frontend')
  stopTrackedChild(dataDir, 'api')
  console.info(`E2E isolated database retained for inspection: ${dataDir}`)
}
