import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceProvider } from './WorkspaceProvider'
import { useWorkspace } from './WorkspaceContext'

type UsageSample = { id: string; input_tokens: number; output_tokens: number }
const sample = (id: string): UsageSample => ({ id, input_tokens: 4, output_tokens: 3 })

function pending<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline })
  return { promise, resolve, reject }
}

const api = vi.hoisted(() => ({
  list: vi.fn(async () => [{ id: 'a' }, { id: 'b' }]),
  get: vi.fn(async (id: string) => ({ id })),
  chapters: vi.fn(async (id: string) => [{ id: id + '1', novel_id: id }]),
  jobs: vi.fn(async () => []), usage: vi.fn<(id: string, signal: AbortSignal) => Promise<UsageSample[]>>().mockResolvedValue([]),
  latestRun: vi.fn(async () => null),
}))
vi.mock('@/api/novels', () => ({
  novelsApi: api,
  chaptersApi: { get: async (id: string) => ({ id, novel_id: id.slice(0, 1), content: '正文' }) },
}))
import type { NovelEvent } from '@/types/api'
let emit: (event: NovelEvent) => void
let resetStream: (id: string) => void
vi.mock('@/hooks/useNovelEvents', () => ({
  useNovelEvents: (options: { onEvent: typeof emit; onReset: typeof resetStream }) => {
    emit = options.onEvent
    resetStream = options.onReset
  },
}))

describe('workspace ownership', () => {
  beforeEach(() => { localStorage.clear(); sessionStorage.clear(); vi.clearAllMocks() })
  afterEach(() => { cleanup(); vi.useRealTimers() })
  it('drops the slow first book even if a transport ignores abort', async () => {
    let finish!: (value: { id: string }) => void
    api.get.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const { result } = renderHook(useWorkspace, { wrapper: WorkspaceProvider })
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1))
    act(() => { result.current.selectNovel('b'); void result.current.refresh() })
    await waitFor(() => expect(result.current.novel?.id).toBe('b'))
    await act(async () => { finish({ id: 'a' }) })
    expect(result.current.selectedNovelId).toBe('b')
    expect(result.current.novel?.id).toBe('b')
    expect(result.current.chapters[0]?.id).toBe('b1')
  })

  it('retains an older chapter selected through search outside the recent window', async () => {
    const { result } = renderHook(useWorkspace, { wrapper: WorkspaceProvider })
    await waitFor(() => expect(result.current.novel?.id).toBe('a'))
    act(() => result.current.selectChapter('a5000'))
    await act(() => result.current.refresh())
    expect(result.current.selectedChapterId).toBe('a5000')
    const historic = result.current.chapters.find((c) => c.id === 'a5000')
    expect(historic).toMatchObject({ id: 'a5000', novel_id: 'a', content_length: 2 })
    expect(historic).not.toHaveProperty('content')
    expect(historic).not.toHaveProperty('review')
  })

  it('counts batched fragments, resets on a rewrite and ignores old book events', async () => {
    const { result } = renderHook(useWorkspace, { wrapper: WorkspaceProvider })
    await waitFor(() => expect(result.current.novel?.id).toBe('a'))
    const delta = (id: number, generation: number, text: string) => ({
      id, novel_id: 'a', type: 'llm.delta', payload: { chapter: 1, text, job_id: 'j', generation },
    })
    act(() => { emit(delta(1, 1, '甲')); emit(delta(2, 1, '乙')) })
    expect(result.current.receivedChars).toBe(2)
    act(() => { emit({ ...delta(3, 1, '旧稿'), type: 'llm.text' }) })
    expect(result.current.liveText?.full).toBe('旧稿')
    act(() => { emit(delta(4, 2, '重写稿')) })
    expect(result.current.receivedChars).toBe(3)
    expect(result.current.liveText).toBeNull()
    act(() => { result.current.selectNovel('b'); emit(delta(5, 2, '旧书迟到')) })
    expect(result.current.receivedChars).toBe(0)
    expect(result.current.events).toHaveLength(0)
  })
  it('discards old live previews and refreshes the selected book on a stream reset', async () => {
    const { result } = renderHook(useWorkspace, { wrapper: WorkspaceProvider })
    await waitFor(() => expect(result.current.novel?.id).toBe('a'))
    act(() => emit({ id: 80, novel_id: 'a', type: 'llm.text', payload: { chapter: 2, text: '旧稿' } }))
    act(() => resetStream('b'))
    expect(result.current.liveText?.full).toBe('旧稿')
    const calls = api.get.mock.calls.length
    act(() => resetStream('a'))
    expect(result.current.liveText).toBeNull()
    expect(result.current.liveChapter).toBeNull()
    expect(result.current.events).toEqual([])
    await waitFor(() => expect(api.get.mock.calls.length).toBeGreaterThan(calls))
    expect(result.current.novel?.id).toBe('a')
  })

  it('scopes credentials to the tab and drops private state on rejected reconnect', async () => {
    localStorage.setItem('novelAuthToken', 'outdated-fixture')
    const { result } = renderHook(useWorkspace, { wrapper: WorkspaceProvider })
    await waitFor(() => expect(result.current.novel?.id).toBe('a'))
    expect(result.current.token).toBe('')
    expect(localStorage.getItem('novelAuthToken')).toBeNull()
    act(() => result.current.setToken('demo-only'))
    await waitFor(() => expect(sessionStorage.getItem('novelAuthToken')).toBe('demo-only'))
    await waitFor(() => expect(result.current.novel?.id).toBe('a'))
    expect(localStorage.getItem('novelAuthToken')).toBeNull()
    api.list.mockRejectedValueOnce(new Error('offline'))
    await act(async () => { result.current.setToken(''); await result.current.refresh() })
    expect(result.current.token).toBe('')
    expect(sessionStorage.getItem('novelAuthToken')).toBeNull()
    expect(result.current.novel).toBeNull()
    expect(result.current.chapters).toEqual([])
    expect(result.current.events).toEqual([])
    expect(result.current.error).not.toBeNull()
  })

  it('removes live and stored views after an authorization rejection during polling', async () => {
    const { result } = renderHook(useWorkspace, { wrapper: WorkspaceProvider })
    await waitFor(() => expect(result.current.novel?.id).toBe('a'))
    act(() => emit({ id: 9, novel_id: 'a', type: 'llm.text', payload: { chapter: 2, text: '测试段落' } } as NovelEvent))
    expect(result.current.liveText?.full).toBe('测试段落')
    api.list.mockRejectedValueOnce(Object.assign(new Error('unauthorized'), { status: 401 }))
    await act(() => result.current.refresh({ quiet: true }))
    expect(result.current.novel).toBeNull()
    expect(result.current.selectedNovelId).toBeNull()
    expect(result.current.liveText).toBeNull()
    expect(result.current.events).toHaveLength(0)
    expect(result.current.error).not.toBeNull()
  })

  it('commits the required snapshot on usage failure and recovers on the next refresh', async () => {
    api.usage.mockRejectedValueOnce(Object.assign(new Error('offline'), { status: 503 }))
    const { result } = renderHook(useWorkspace, { wrapper: WorkspaceProvider })
    await waitFor(() => expect(result.current.novel?.id).toBe('a'))
    expect(result.current.chapters[0]?.id).toBe('a1')
    expect(result.current.loading).toBe(false)
    expect(result.current.error).toBeNull()
    expect(result.current.usageStatus).toBe('unavailable')
    expect(result.current.usage).toEqual([])
    api.usage.mockResolvedValueOnce([sample('a-meter')])
    await act(() => result.current.refresh())
    expect(result.current.usageStatus).toBe('ready')
    expect(result.current.usage[0]?.id).toBe('a-meter')
    api.usage.mockResolvedValueOnce([{ ...sample('bad'), input_tokens: -1 }])
    await act(() => result.current.refresh())
    expect(result.current.usageStatus).toBe('unavailable')
    expect(result.current.usage).toEqual([])
    await act(() => result.current.refresh())
    expect(result.current.usageStatus).toBe('ready')
    expect(result.current.usage).toEqual([])
  })

  it('does not wait for stuck usage, expires one shared request and ignores its late success', async () => {
    vi.useFakeTimers()
    const first = pending<UsageSample[]>()
    api.usage.mockReturnValueOnce(first.promise)
    const { result } = renderHook(useWorkspace, { wrapper: WorkspaceProvider })
    await act(async () => { await Promise.resolve() })
    expect(result.current.novel?.id).toBe('a')
    expect(result.current.loading).toBe(false)
    expect(result.current.usageStatus).toBe('loading')
    const signal = api.usage.mock.calls[0]?.[1]
    await act(async () => {
      const refresh = result.current.refresh()
      expect(result.current.refresh()).toBe(refresh)
      await refresh
    })
    expect(result.current.refreshing).toBe(false)
    expect(api.usage).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
    expect(signal?.aborted).toBe(true)
    expect(result.current.usageStatus).toBe('unavailable')
    expect(result.current.novel?.id).toBe('a')
    api.usage.mockResolvedValueOnce([sample('fresh')])
    await act(() => result.current.refresh())
    await act(async () => { first.resolve([sample('stale')]) })
    expect(result.current.usage[0]?.id).toBe('fresh')
    expect(result.current.usageStatus).toBe('ready')
  })

  it('drops usage on manual and automatic book changes, even for transports ignoring abort', async () => {
    const first = pending<UsageSample[]>()
    const second = pending<UsageSample[]>()
    api.usage.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const { result } = renderHook(useWorkspace, { wrapper: WorkspaceProvider })
    await waitFor(() => expect(result.current.novel?.id).toBe('a'))
    const a = api.usage.mock.calls[0]?.[1]
    await act(async () => { result.current.selectNovel('b'); await result.current.refresh() })
    expect(a?.aborted).toBe(true)
    const b = api.usage.mock.calls[1]?.[1]
    expect(result.current.novel?.id).toBe('b')
    expect(result.current.usage).toEqual([])
    api.list.mockResolvedValueOnce([{ id: 'a' }])
    api.usage.mockResolvedValueOnce([sample('a-new')])
    await act(() => result.current.refresh())
    expect(b?.aborted).toBe(true)
    await act(async () => {
      first.resolve([sample('a-old')])
      second.resolve([sample('b-old')])
    })
    expect(result.current.novel?.id).toBe('a')
    expect(result.current.usage.map((row) => row.id)).toEqual(['a-new'])
  })

  it('keeps required reads atomic and does not start usage when jobs fail', async () => {
    const { result } = renderHook(useWorkspace, { wrapper: WorkspaceProvider })
    await waitFor(() => expect(result.current.novel?.id).toBe('a'))
    const chapters = result.current.chapters
    api.chapters.mockResolvedValueOnce([{ id: 'new', novel_id: 'a' }])
    api.jobs.mockRejectedValueOnce(new Error('required read failed'))
    await act(() => result.current.refresh())
    expect(result.current.chapters).toBe(chapters)
    expect(result.current.error).not.toBeNull()
    expect(api.usage).toHaveBeenCalledTimes(1)
  })

  it('locks the session on current usage 401 and aborts a newer required read', async () => {
    sessionStorage.setItem('novelAuthToken', 'fixture-only')
    const denied = pending<UsageSample[]>()
    api.usage.mockReturnValueOnce(denied.promise)
    const { result } = renderHook(useWorkspace, { wrapper: WorkspaceProvider })
    await waitFor(() => expect(result.current.novel?.id).toBe('a'))
    expect(result.current.token).toBe('fixture-only')
    act(() => emit({ id: 1, novel_id: 'a', type: 'llm.text', payload: { chapter: 1, text: 'private' } }))
    const late = pending<{ id: string }>()
    api.get.mockReturnValueOnce(late.promise)
    act(() => { void result.current.refresh() })
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2))
    await act(async () => { denied.reject(Object.assign(new Error('unauthorized'), { status: 401 })) })
    expect(result.current.eventConnection).toBe('unauthorized')
    expect(result.current.novel).toBeNull()
    expect(result.current.novels).toEqual([])
    expect(result.current.chapters).toEqual([])
    expect(result.current.events).toEqual([])
    expect(result.current.usage).toEqual([])
    expect(result.current.liveText).toBeNull()
    expect(result.current.token).toBe('')
    expect(sessionStorage.getItem('novelAuthToken')).toBeNull()
    expect(result.current.error).not.toBeNull()
    await act(async () => { late.resolve({ id: 'a' }); await result.current.refresh({ quiet: true }) })
    expect(result.current.novel).toBeNull()
    expect(api.list).toHaveBeenCalledTimes(2)
    await act(async () => { result.current.setToken('new-fixture'); await result.current.refresh() })
    expect(result.current.novel?.id).toBe('a')
    expect(result.current.usageStatus).toBe('ready')
  })

  it('ignores a retired session rejection and aborts work on unmount', async () => {
    const old = pending<UsageSample[]>()
    const active = pending<UsageSample[]>()
    api.usage.mockReturnValueOnce(old.promise).mockReturnValueOnce(active.promise)
    const { result, unmount } = renderHook(useWorkspace, { wrapper: WorkspaceProvider })
    await waitFor(() => expect(result.current.novel?.id).toBe('a'))
    await act(async () => { result.current.setToken('new-fixture'); await result.current.refresh() })
    await act(async () => { old.reject(Object.assign(new Error('unauthorized'), { status: 401 })) })
    expect(result.current.token).toBe('new-fixture')
    expect(result.current.novel?.id).toBe('a')
    const signal = api.usage.mock.calls[1]?.[1]
    unmount()
    expect(signal?.aborted).toBe(true)
    active.resolve([])
  })
})
