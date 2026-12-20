import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from './client'
import { novelsApi } from './novels'

describe('chapter navigation', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('limits workbench responses to directory metadata and forwards encoded searches', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue([])
    const controller = new AbortController()
    await novelsApi.chapters('book/1', { light: true, limit: 500, query: '甲 + 乙' }, controller.signal)
    const [url, signal] = get.mock.calls[0]
    expect(signal).toBe(controller.signal)
    const [path, query] = url.split('?')
    expect(path).toBe('/novels/book%2F1/chapters')
    expect(Object.fromEntries(new URLSearchParams(query))).toEqual({
      light: '1', view: 'directory', limit: '500', q: '甲 + 乙',
    })
  })

  it('preserves the original unfiltered request', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue([])
    await novelsApi.chapters('book')
    expect(get).toHaveBeenCalledWith('/novels/book/chapters', undefined)
  })
})
