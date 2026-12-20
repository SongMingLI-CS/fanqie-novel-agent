import { describe, expect, it, vi } from 'vitest'
import { ApiClient, ApiError } from './client'

describe('ApiClient', () => {
  it('sends JSON requests with the saved bearer token', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([{ id: 'novel-1', title: '春山' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    const client = new ApiClient({ getToken: () => 'local-secret', fetchImpl })

    await expect(client.get('/novels')).resolves.toEqual([
      { id: 'novel-1', title: '春山' },
    ])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, options] = fetchImpl.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/novels')
    expect(options).toMatchObject({ mode: 'same-origin', redirect: 'error', cache: 'no-store' })
    expect(new Headers(options.headers).get('Authorization')).toBe('Bearer local-secret')
  })

  it('preserves HTTP status and structured conflict details', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          code: 'conflict',
          message: 'confirm_previous_chapter_first',
          details: { chapterNumber: 7 },
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    const client = new ApiClient({ getToken: () => '', fetchImpl })

    const pending = client.post('/novels/n1/continue', {})
    await expect(pending).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
      message: 'confirm_previous_chapter_first',
      details: { chapterNumber: 7 },
    })
    await expect(pending).rejects.toBeInstanceOf(ApiError)
  })
})

it('requests a controlled download and rejects non-API links before transport', async () => {
  const fetchImpl = vi.fn().mockResolvedValue(new Response('文稿', { headers: { 'Content-Type': 'application/octet-stream' } }))
  const client = new ApiClient({ getToken: () => 'offline', fetchImpl })
  const data = await client.download('/api/exports/job-7/download')
  expect(data.size).toBe(6)
  expect(new Headers(fetchImpl.mock.calls[0][1].headers).has('Authorization')).toBe(true)
  await expect(client.download('https://example.invalid/file')).rejects.toThrow()
  await expect(client.download('/api/exports/../download')).rejects.toThrow()
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

it('keeps authenticated requests on the application origin', async () => {
  const fetchImpl = vi.fn()
  const client = new ApiClient({ getToken: () => 'offline', fetchImpl })
  for (const path of ['https://example.invalid/novels', '//example.invalid/novels', ' /novels']) {
    await expect(client.get(path)).rejects.toThrow('本站 API')
  }
  expect(fetchImpl).not.toHaveBeenCalled()
})
