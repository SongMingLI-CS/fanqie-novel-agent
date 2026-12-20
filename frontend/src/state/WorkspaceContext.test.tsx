import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceProvider } from './WorkspaceProvider'
import { useWorkspace } from './WorkspaceContext'

const api = vi.hoisted(() => ({
  list: vi.fn(async () => [{ id: 'a' }, { id: 'b' }]),
  get: vi.fn(async (id: string) => ({ id })),
  chapters: vi.fn(async (id: string) => [{ id: id + '1', novel_id: id }]),
  jobs: vi.fn(async () => []), usage: vi.fn(async () => []), latestRun: vi.fn(async () => null),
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
  afterEach(cleanup)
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
})
