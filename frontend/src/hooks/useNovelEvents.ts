import { useEffect, useRef } from 'react'
import { ApiError } from '@/api/client'
import { SseDecoder } from '@/api/sse'
import type { NovelEvent } from '@/types/api'

export type EventConnection = 'idle' | 'connecting' | 'connected' | 'retrying' | 'unauthorized'

type UseNovelEventsOptions = {
  novelId: string | null
  token: string
  onEvent: (event: NovelEvent) => void
  onReset?: (novelId: string) => void
  onConnectionChange?: (state: EventConnection, error?: ApiError) => void
  fetchImpl?: typeof fetch
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return }
    const finish = () => {
      signal.removeEventListener('abort', finish)
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
  })
}

// Keep the default dependency stable across renders while still consulting the
// current global fetch implementation (useful for tests and browser overrides).
const defaultFetch: typeof fetch = (...args) => globalThis.fetch(...args)

export function useNovelEvents({
  novelId,
  token,
  onEvent,
  onReset,
  onConnectionChange,
  fetchImpl = defaultFetch,
}: UseNovelEventsOptions): void {
  const onEventRef = useRef(onEvent)
  const onStateRef = useRef(onConnectionChange)
  const onResetRef = useRef(onReset)
  const cursors = useRef(new Map<string, { id: number; at?: string }>())
  useEffect(() => { onResetRef.current = onReset }, [onReset])
  useEffect(() => { cursors.current.clear() }, [token])

  useEffect(() => { onEventRef.current = onEvent }, [onEvent])
  useEffect(() => { onStateRef.current = onConnectionChange }, [onConnectionChange])

  useEffect(() => {
    if (!novelId) {
      onStateRef.current?.('idle')
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    let retryMs = 1000
    let currentState: EventConnection = 'connecting'
    const setState = (next: EventConnection, error?: ApiError) => {
      if (currentState === next && !error) return
      currentState = next
      onStateRef.current?.(next, error)
    }

    const connect = async () => {
      while (!signal.aborted) {
        setState(currentState === 'connecting' ? 'connecting' : 'retrying')
        const cursor = cursors.current.get(novelId)
        const params = new URLSearchParams({ novel_id: novelId, since: String(cursor?.id ?? 0), tail: '100' })
        if (cursor?.at) params.set('since_at', cursor.at)
        try {
          const headers = new Headers({ Accept: 'text/event-stream' })
          if (token) headers.set('Authorization', `Bearer ${token}`)
          const response = await fetchImpl(
            `/api/events?${params}`,
            { headers, signal, mode: 'same-origin', redirect: 'error', cache: 'no-store' },
          )
          if (signal.aborted) return
          if (!response.ok) {
            const error = await response.json().catch(() => ({})) as { code?: string; message?: string; details?: Record<string, unknown> }
            throw new ApiError(error.message || error.code || `HTTP ${response.status}`, {
              status: response.status,
              code: error.code,
              details: error.details,
            })
          }
          if (!response.body) throw new ApiError('SSE 响应没有可读取的数据流')
          const reset = response.headers?.get('X-Event-Reset')
          if (reset != null) {
            const id = Number(reset)
            if (!Number.isSafeInteger(id) || id < 0 || !reset.trim()) {
              await response.body.cancel()
              throw new ApiError('无法核实事件恢复位置')
            }
            cursors.current.set(novelId, { id })
            onResetRef.current?.(novelId)
          }
          setState('connected')
          retryMs = 1000
          const reader = response.body.getReader()
          const textDecoder = new TextDecoder()
          const sseDecoder = new SseDecoder()
          while (!signal.aborted) {
            const { done, value } = await reader.read()
            if (signal.aborted || done) break
            const decoded = textDecoder.decode(value, { stream: true })
            for (const event of sseDecoder.push(decoded)) {
              const last = cursors.current.get(novelId)?.id ?? 0
              if (event.novel_id !== undefined && event.novel_id !== novelId) continue
              if (event.id <= last) continue
              cursors.current.set(novelId, { id: event.id, at: event.created_at })
              onEventRef.current(event)
            }
          }
          if (!signal.aborted) setState('retrying')
        } catch (error) {
          if (signal.aborted) break
          const apiError = error instanceof ApiError ? error : new ApiError(
            error instanceof Error ? error.message : String(error),
            { code: 'sse_connection_failed', network: true },
          )
          setState(apiError.status === 401 ? 'unauthorized' : 'retrying', apiError)
          if (apiError.status === 401) return
        }
        if (signal.aborted) break
        await delay(retryMs, signal)
        retryMs = Math.min(Math.round(retryMs * 1.7), 15000)
      }
    }

    void connect()
    return () => controller.abort()
  }, [fetchImpl, novelId, token])
}
