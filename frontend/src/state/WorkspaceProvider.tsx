import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { readStoredToken, storeToken } from '@/api/client'
import { chaptersApi, novelsApi } from '@/api/novels'
import { explainError } from '@/lib/errors'
import type { NovelEvent } from '@/types/api'
import { useNovelEvents, type EventConnection } from '@/hooks/useNovelEvents'

import { WorkspaceContext, type WorkspaceContextValue, type WorkspaceSnapshot } from './WorkspaceContext'

const emptySnapshot: WorkspaceSnapshot = {
  novels: [], novel: null, chapters: [], jobs: [], usage: [], usageStatus: 'idle', run: null,
}

function readSelectedNovel(): string | null {
  try { return localStorage.getItem('novelAgentSelectedNovel') } catch { return null }
}

function readLastChapter(novelId: string): string | null {
  try {
    const value = JSON.parse(localStorage.getItem('novelAgentLastRead') || 'null') as { novel?: string; chapter?: string } | null
    return value?.novel === novelId ? value.chapter ?? null : null
  } catch { return null }
}

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot>(emptySnapshot)
  const [selectedNovelId, setSelectedNovelId] = useState<string | null>(readSelectedNovel)
  const [selectedChapterId, setSelectedChapterId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<WorkspaceContextValue['error']>(null)
  const [token, setTokenState] = useState(readStoredToken)
  const [eventConnection, setEventConnection] = useState<EventConnection>('idle')
  const [events, setEvents] = useState<NovelEvent[]>([])
  const [liveText, setLiveText] = useState<WorkspaceContextValue['liveText']>(null)
  const [liveChapter, setLiveChapter] = useState<number | null>(null)
  const [receivedChars, setReceivedChars] = useState(0)
  const streamRef = useRef<string | null>(null)
  const selectedNovelRef = useRef(selectedNovelId)
  const refreshPromiseRef = useRef<Promise<void> | null>(null)
  const requestRef = useRef<AbortController | null>(null)
  const usageRef = useRef<AbortController | null>(null)
  const rejectedRef = useRef(false)
  const chapterRef = useRef<string | null>(null)
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeRef = useRef(false)

  const abandonRequest = useCallback(() => {
    usageRef.current?.abort()
    requestRef.current?.abort()
    requestRef.current = null
    refreshPromiseRef.current = null
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current)
    refreshTimerRef.current = null
  }, [])

  const clearWorkspace = useCallback(() => {
    streamRef.current = null
    selectedNovelRef.current = null
    chapterRef.current = null
    activeRef.current = false
    setSelectedNovelId(null)
    setSelectedChapterId(null)
    setSnapshot(emptySnapshot)
    setEvents([])
    setLiveText(null)
    setLiveChapter(null)
    setReceivedChars(0)
    setEventConnection('idle')
    setRefreshing(false)
  }, [])

  const rejectSession = useCallback((reason: unknown) => {
    rejectedRef.current = true
    abandonRequest()
    clearWorkspace()
    storeToken('')
    setTokenState('')
    setLoading(false)
    setEventConnection('unauthorized')
    setError(explainError(reason))
  }, [abandonRequest, clearWorkspace])

  // Keep a single optional request across same-book polls. A new selection,
  // a new session or a timeout retires its identity even if fetch ignores abort.
  const loadUsage = useCallback((novelId: string) => {
    if (usageRef.current) return
    const controller = new AbortController()
    usageRef.current = controller
    const current = () => usageRef.current === controller && selectedNovelRef.current === novelId
    const publish = (usage: WorkspaceSnapshot['usage'] | null) => {
      if (!current()) return
      setSnapshot((prev) => prev.novel?.id === novelId
        ? { ...prev, usage: usage ?? [], usageStatus: usage === null ? 'unavailable' : 'ready' }
        : prev)
    }
    const timer = setTimeout(() => {
      publish(null)
      controller.abort()
    }, 10000)
    const release = () => {
      clearTimeout(timer)
      if (usageRef.current === controller) usageRef.current = null
    }
    controller.signal.addEventListener('abort', release, { once: true })
    void (async () => {
      try {
        const rows = await novelsApi.usage(novelId, controller.signal)
        publish(Array.isArray(rows) && rows.every((row) => row && typeof row === 'object'
          && Number.isInteger(row.input_tokens) && row.input_tokens >= 0
          && Number.isInteger(row.output_tokens) && row.output_tokens >= 0) ? rows : null)
      } catch (reason) {
        if (!current()) return
        if ((reason as { status?: number })?.status === 401) rejectSession(reason)
        else publish(null)
      } finally {
        release()
      }
    })()
  }, [rejectSession])

  const selectNovel = useCallback((novelId: string) => {
    if (rejectedRef.current || novelId === selectedNovelRef.current) return
    abandonRequest()
    setSnapshot((prev) => ({ ...emptySnapshot, novels: prev.novels }))
    streamRef.current = null
    setEvents([])
    setLiveText(null)
    setLiveChapter(null)
    setReceivedChars(0)
    setLoading(true)
    chapterRef.current = readLastChapter(novelId)
    selectedNovelRef.current = novelId
    setSelectedNovelId(novelId)
    setSelectedChapterId(chapterRef.current)
    try { localStorage.setItem('novelAgentSelectedNovel', novelId) } catch { /* preference is optional */ }
  }, [abandonRequest])

  const selectChapter = useCallback((chapterId: string | null) => {
    chapterRef.current = chapterId
    setSelectedChapterId(chapterId)
    const novelId = selectedNovelRef.current
    if (novelId && chapterId) {
      try {
        localStorage.setItem('novelAgentLastRead', JSON.stringify({ novel: novelId, chapter: chapterId, at: Date.now() }))
      } catch { /* preference is optional */ }
    }
  }, [])

  const refresh = useCallback((options: { quiet?: boolean } = {}) => {
    if (rejectedRef.current) return Promise.resolve()
    if (refreshPromiseRef.current) return refreshPromiseRef.current
    const controller = new AbortController()
    requestRef.current = controller
    const { signal } = controller
    if (!options.quiet) setRefreshing(true)
    const task = (async () => {
      try {
        const novels = await novelsApi.list(signal)
        if (signal.aborted) return
        let novelId = selectedNovelRef.current
        if (!novelId || !novels.some((novel) => novel.id === novelId)) {
          usageRef.current?.abort()
          setSnapshot(emptySnapshot)
          novelId = novels[0]?.id ?? null
          selectedNovelRef.current = novelId
          setSelectedNovelId(novelId)
          streamRef.current = null
          setEvents([])
          setLiveText(null)
          setLiveChapter(null)
          setReceivedChars(0)
          if (novelId) {
            try { localStorage.setItem('novelAgentSelectedNovel', novelId) } catch { /* optional */ }
            chapterRef.current = readLastChapter(novelId)
            setSelectedChapterId(chapterRef.current)
          }
        }
        if (!novelId) {
          setSnapshot({ ...emptySnapshot, novels })
          chapterRef.current = null
          setSelectedChapterId(null)
          setError(null)
          return
        }
        const [novel, chapters, jobs, run] = await Promise.all([
          novelsApi.get(novelId, signal),
          novelsApi.chapters(novelId, { light: true, limit: 500 }, signal),
          novelsApi.jobs(novelId, signal),
          novelsApi.latestRun(novelId, signal),
        ])
        if (signal.aborted || novel.id !== selectedNovelRef.current) return
        // The list is a bounded window. A search selection may predate it.
        const wanted = chapterRef.current
        let visible = chapters
        if (wanted && !chapters.some((entry) => entry.id === wanted)) {
          try {
            const older = await chaptersApi.get(wanted, signal)
            if (signal.aborted) return
            if (chapterRef.current === wanted && older.novel_id === novelId && older.id === wanted) {
              const { id, novel_id, number, title, status, updated_at, content } = older
              visible = [{
                id, novel_id, number, title, status, updated_at,
                content_length: older.content_length ?? Array.from(content ?? '').length,
              }, ...chapters]
            } else if (chapterRef.current === wanted) selectChapter(null)
          } catch (error) {
            if (signal.aborted) return
            if ((error as { status?: number }).status !== 404) throw error
            if (chapterRef.current === wanted) selectChapter(null)
          }
        }
        if (signal.aborted || novel.id !== selectedNovelRef.current) return
        setSnapshot({ novels, novel, chapters: visible, jobs, usage: [], usageStatus: 'loading', run })
        setError(null)
        loadUsage(novelId)
      } catch (nextError) {
        if (!signal.aborted) {
          if ((nextError as { status?: number })?.status === 401) rejectSession(nextError)
          else setError(explainError(nextError))
        }
      } finally {
        if (!signal.aborted) {
          setLoading(false)
          setRefreshing(false)
        }
      }
    })()
    refreshPromiseRef.current = task.finally(() => {
      if (requestRef.current === controller) {
        requestRef.current = null
        refreshPromiseRef.current = null
      }
    })
    return refreshPromiseRef.current
  }, [selectChapter, loadUsage, rejectSession])

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current) return
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null
      void refresh({ quiet: true })
    }, 180)
  }, [refresh])

  const handleEvent = useCallback((event: NovelEvent) => {
    if (!selectedNovelRef.current || (event.novel_id !== undefined && event.novel_id !== selectedNovelRef.current)) return
    setEvents((current) => [...current.slice(-99), event])
    const payload = event.payload || {}
    const chapter = typeof payload.chapter === 'number' ? payload.chapter : null
    if (chapter !== null && (event.type === 'llm.delta' || event.type === 'llm.text')) {
      // A single read can yield multiple SSE frames before React renders.
      const identity = JSON.stringify([chapter, payload.job_id, payload.generation, payload.attempt])
      if (streamRef.current !== identity) {
        streamRef.current = identity
        setLiveText(null)
        setReceivedChars(0)
      }
      setLiveChapter(chapter)
      const text = typeof payload.text === 'string' ? payload.text : ''
      if (event.type === 'llm.delta') setReceivedChars((count) => count + text.length)
      else setLiveText({ chapter, full: text, shown: 0 })
    }
    if ([
      'agent.stage', 'agent.run', 'checkpoint.saved', 'chapter.status', 'chapter.ready', 'job.status',
    ].includes(event.type)) scheduleRefresh()
    if (event.type === 'chapter.ready') setLiveChapter(chapter)
  }, [scheduleRefresh])

  useNovelEvents({
    novelId: snapshot.novel?.id ?? null,
    token,
    onEvent: handleEvent,
    onReset: (id) => {
      if (id !== selectedNovelRef.current) return
      abandonRequest()
      streamRef.current = null
      setEvents([])
      setLiveText(null)
      setLiveChapter(null)
      setReceivedChars(0)
      void refresh({ quiet: true })
    },
    onConnectionChange: (connection, streamError) => {
      if (rejectedRef.current) return
      if (streamError?.status === 401) rejectSession(streamError)
      else setEventConnection(connection)
    },
  })

  const active = snapshot.chapters.some((chapter) => ['PENDING', 'PLANNING', 'GENERATING', 'REVIEWING'].includes(chapter.status))
    || snapshot.jobs.some((job) => job.status === 'PENDING' || job.status === 'RUNNING')
  useEffect(() => { activeRef.current = active }, [active])

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      await refresh({ quiet: true })
      if (!cancelled) timer = setTimeout(poll, activeRef.current ? 1600 : 6500)
    }
    void poll()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      abandonRequest()
    }
  }, [refresh, abandonRequest])

  const liveFullText = liveText?.full
  const liveTextChapter = liveText?.chapter
  useEffect(() => {
    if (!liveFullText) return
    const timer = setInterval(() => {
      setLiveText((current) => {
        if (!current || current.shown >= current.full.length) return current
        const shown = Math.min(current.full.length, current.shown + 8)
        if (shown === current.full.length) clearInterval(timer)
        return { ...current, shown }
      })
    }, 24)
    return () => clearInterval(timer)
  }, [liveTextChapter, liveFullText])

  const setToken = useCallback((nextToken: string) => {
    const clean = nextToken.trim()
    rejectedRef.current = false
    abandonRequest()
    clearWorkspace()
    storeToken(clean)
    setLoading(true)
    setTokenState(clean)
    setError(null)
    void refresh({ quiet: true })
  }, [refresh, abandonRequest, clearWorkspace])

  const notifyError = useCallback((nextError: unknown) => {
    if ((nextError as { status?: number })?.status === 401) rejectSession(nextError)
    else setError(explainError(nextError))
  }, [rejectSession])
  const clearError = useCallback(() => setError(null), [])

  const value = useMemo<WorkspaceContextValue>(() => ({
    ...snapshot,
    selectedNovelId,
    selectedChapterId,
    loading,
    refreshing,
    error,
    token,
    eventConnection,
    events,
    liveText,
    liveChapter,
    receivedChars,
    selectNovel,
    selectChapter,
    setToken,
    refresh,
    notifyError,
    clearError,
  }), [snapshot, selectedNovelId, selectedChapterId, loading, refreshing, error, token, eventConnection, events, liveText, liveChapter, receivedChars, selectNovel, selectChapter, setToken, refresh, notifyError, clearError])

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>
}
