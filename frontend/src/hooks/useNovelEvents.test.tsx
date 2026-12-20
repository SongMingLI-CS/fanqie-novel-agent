import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useNovelEvents } from './useNovelEvents'
import type { NovelEvent } from '@/types/api'

describe('useNovelEvents', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('keeps the event stream connected when callback props change', async () => {
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => Promise.resolve({
      ok: true,
      body: {
        getReader: () => ({
          read: () => new Promise<{ done: boolean; value?: Uint8Array }>((resolve) => {
            init?.signal?.addEventListener('abort', () => resolve({ done: true }), { once: true })
          }),
        }),
      },
    } as Response))
    vi.stubGlobal('fetch', fetchMock)

    const { rerender, unmount } = renderHook(
      ({ onEvent }: { onEvent: (event: NovelEvent) => void }) => useNovelEvents({ novelId: 'novel-1', token: 'token', onEvent }),
      { initialProps: { onEvent: vi.fn() } },
    )
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    act(() => rerender({ onEvent: vi.fn() }))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('resets a stale cursor before consuming new low IDs after a restore', async () => {
    const frame = (id: number) =>
      'data: ' + JSON.stringify({ id, novel_id: 'book', type: 'job.status', created_at: 'time+' + id }) + '\n\n'
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(frame(98)))
      .mockResolvedValueOnce(new Response(frame(2) + frame(3), { headers: { 'X-Event-Reset': '2' } }))
      .mockImplementation(() => new Promise(() => {}))
    const order: string[] = []
    const { unmount } = renderHook(() => useNovelEvents({
      novelId: 'book', token: '', fetchImpl,
      onEvent: (event) => order.push('event:' + event.id),
      onReset: (id) => order.push('reset:' + id),
    }))
    try {
      await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2), { timeout: 3000 })
      expect(fetchImpl.mock.calls[0][0]).toContain('tail=100')
      expect(fetchImpl.mock.calls[1][0]).toContain('since_at=time%2B98')
      expect(order).toEqual(['event:98', 'reset:book', 'event:3'])
    } finally { unmount() }
  })

  it('resumes after the last event for this book and skips duplicate or foreign frames', async () => {
    const frame = (id: number, novel_id: string) =>
      'data: ' + JSON.stringify({ id, novel_id, type: 'job.status', payload: {} }) + '\n\n'
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(frame(1, 'book') + frame(999, 'other')))
      .mockResolvedValueOnce(new Response(frame(1, 'book') + frame(2, 'book')))
      .mockImplementation(() => new Promise(() => {}))
    const onEvent = vi.fn()
    const { unmount } = renderHook(() => useNovelEvents({ novelId: 'book', token: '', fetchImpl, onEvent }))
    try {
      await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2), { timeout: 2500 })
      expect(fetchImpl.mock.calls[1][0]).toContain('since=1')
      expect(onEvent.mock.calls.map(([event]) => event.id)).toEqual([1, 2])
    } finally { unmount() }
  })
})
