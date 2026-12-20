import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/api/client'
import { chaptersApi } from '@/api/novels'
import type { Chapter } from '@/types/api'
import { PublishDialog } from './PublishDialog'

vi.mock('sonner', () => ({ toast: { success: vi.fn() } }))

const chapter = { id: 'c1', novel_id: 'n1', number: 1, updated_at: 'r2', status: 'EXPORTED' } as Chapter
const txt = { format: 'txt', exportId: 'receipt-txt' }
const md = { format: 'md', exportId: 'receipt-md' }
const snapshot = { novelId: 'n1', chapterNumber: 1, chapterId: 'c1', updatedAt: 'r2', receipts: [txt, md] }
const props = { title: '离线样章', chapter, onClose: vi.fn(), onPublished: vi.fn(), onError: vi.fn() }
const submit = () => screen.getByRole('button', { name: '确认已人工发布' })

describe('manual publication receipts', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks() })

  it('requires an explicit choice among formats and retries the same signed-off intent', async () => {
    const user = userEvent.setup()
    const get = vi.spyOn(api, 'get').mockResolvedValue(snapshot)
    const post = vi.spyOn(api, 'post').mockRejectedValueOnce(new Error('reply lost')).mockResolvedValue({})
    render(<PublishDialog {...props} />)
    await screen.findByRole('option', { name: /^TXT/ })
    expect(get).toHaveBeenCalledWith('/chapters/c1/exports', expect.any(AbortSignal))
    await user.type(screen.getByLabelText('操作人'), '作者')
    expect(submit()).toBeDisabled()
    await user.selectOptions(screen.getByRole('combobox'), txt.exportId)
    await user.click(submit())
    await waitFor(() => expect(props.onError).toHaveBeenCalledOnce())
    expect(post).toHaveBeenCalledWith('/chapters/c1/publish', expect.objectContaining({
      novelId: 'n1', chapterNumber: 1, expectedUpdatedAt: 'r2', exportId: txt.exportId, operator: '作者',
    }))
    await user.click(submit())
    expect(post.mock.calls[0]).toEqual(post.mock.calls[1])
    expect(props.onPublished).toHaveBeenCalledOnce()
  })

  it('does not transfer a selected receipt or operator to a new revision', async () => {
    const user = userEvent.setup()
    vi.spyOn(api, 'get').mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ ...snapshot, updatedAt: 'r3' })
    const view = render(<PublishDialog {...props} />)
    await screen.findByRole('option', { name: /^MD/ })
    await user.selectOptions(screen.getByRole('combobox'), md.exportId)
    await user.type(screen.getByLabelText('操作人'), '作者')
    expect(submit()).toBeEnabled()
    view.rerender(<PublishDialog {...props} chapter={{ ...chapter, updated_at: 'r3' }} />)
    await screen.findByRole('option', { name: /^MD/ })
    expect(screen.getByRole('combobox')).toHaveValue('')
    expect(screen.getByLabelText('操作人')).toHaveValue('')
    expect(submit()).toBeDisabled()
  })

  it('ignores late responses after switching chapters and preselects only a sole verified file', async () => {
    let resolveOld!: (value: typeof snapshot) => void
    const delayed = new Promise<typeof snapshot>((resolve) => { resolveOld = resolve })
    const get = vi.spyOn(api, 'get').mockReturnValueOnce(delayed).mockResolvedValueOnce({
      ...snapshot, chapterId: 'c2', chapterNumber: 2, receipts: [md],
    })
    const view = render(<PublishDialog {...props} />)
    view.rerender(<PublishDialog {...props} chapter={{ ...chapter, id: 'c2', number: 2 }} />)
    await screen.findByRole('option', { name: /^MD/ })
    expect(get.mock.calls[0][1]?.aborted).toBe(true)
    resolveOld(snapshot)
    await delayed
    expect(screen.getByRole('combobox')).toHaveValue(md.exportId)
    expect(screen.queryByRole('option', { name: /^TXT/ })).not.toBeInTheDocument()
  })

  it.each([{ ...snapshot, updatedAt: 'stale' }, { ...snapshot, novelId: 'other' },
    { ...snapshot, receipts: [] }, { ...snapshot, receipts: [{ format: 'md' }] }])(
    'never defaults to an unspecified export when evidence is absent or stale', async (payload) => {
      vi.spyOn(api, 'get').mockResolvedValue(payload)
      const post = vi.spyOn(api, 'post').mockResolvedValue({})
      render(<PublishDialog {...props} />)
      await screen.findByRole('alert')
      await userEvent.setup().type(screen.getByLabelText('操作人'), '作者')
      expect(submit()).toBeDisabled()
      expect(post).not.toHaveBeenCalled()
    },
  )

  it('rejects a receipt pointing to a different download', async () => {
    vi.spyOn(api, 'post').mockResolvedValue({ ...txt, downloadUrl: '/api/exports/receipt-md/download' })
    const download = vi.spyOn(api, 'download')
    await expect(chaptersApi.export(chapter, 'txt')).rejects.toThrow('下载链接与导出记录不一致')
    expect(download).not.toHaveBeenCalled()
  })
})
