import { act, cleanup, renderHook, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { useDraftBuffer, type RestoredDraft } from './useDraftBuffer'

function DraftProbe({ remoteValue, revision, restoredDraft }: { remoteValue: string; revision: string; restoredDraft?: RestoredDraft<string> }) {
  const draft = useDraftBuffer(remoteValue, revision, restoredDraft, (candidate, latest) =>
    candidate.baseValue === undefined && candidate.value === '' && latest.length > 0,
  )
  return (
    <div>
      <textarea aria-label="正文草稿" value={draft.value} onChange={(event) => draft.setValue(event.target.value)} />
      {draft.conflict && <p role="alert">服务端已有新版本，当前编辑内容已保留</p>}
      <button type="button" onClick={draft.reset}>重新载入服务端版本</button>
    </div>
  )
}

describe('useDraftBuffer', () => {
  afterEach(cleanup)

  it('preserves unsaved user text when polling brings a newer server revision', () => {
    const view = render(<DraftProbe remoteValue="第一稿" revision="v1" />)
    const field = screen.getByRole('textbox', { name: '正文草稿' })
    fireEvent.change(field, { target: { value: '我正在写的第二稿' } })

    view.rerender(<DraftProbe remoteValue="后台新稿" revision="v2" />)

    expect(field).toHaveValue('我正在写的第二稿')
    expect(screen.getByRole('alert')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重新载入服务端版本' }))
    expect(field).toHaveValue('后台新稿')
  })

  it('restores an unsaved draft from a previous page visit and marks its revision conflict', async () => {
    render(<DraftProbe remoteValue="服务端新稿" revision="v2" restoredDraft={{ value: '离开页面前的草稿', revision: 'v1' }} />)

    expect(screen.getByRole('textbox', { name: '正文草稿' })).toHaveValue('离开页面前的草稿')
    expect(await screen.findByRole('alert')).toBeInTheDocument()
  })

  it('drops a legacy blank restored draft when the loaded server version already has content', () => {
    render(<DraftProbe remoteValue="生成完成的正文" revision="v2" restoredDraft={{ value: '', revision: 'v1' }} />)
    const field = screen.getByRole('textbox', { name: '正文草稿' })

    expect(field).toHaveValue('生成完成的正文')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('drops a restored legacy blank when the server content arrives later', () => {
    const view = render(<DraftProbe remoteValue="" revision="v1" restoredDraft={{ value: '', revision: 'v1' }} />)
    const field = screen.getByRole('textbox', { name: '正文草稿' })

    view.rerender(<DraftProbe remoteValue="生成完成的正文" revision="v2" restoredDraft={{ value: '', revision: 'v1' }} />)

    expect(field).toHaveValue('生成完成的正文')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps a baseline-aware empty draft when it represents an intentional deletion', async () => {
    const restoredDraft = { value: '', baseValue: '原有正文', revision: 'v1' }
    render(<DraftProbe remoteValue="服务端更新正文" revision="v2" restoredDraft={restoredDraft} />)

    expect(screen.getByRole('textbox', { name: '正文草稿' })).toHaveValue('')
    expect(await screen.findByRole('alert')).toBeInTheDocument()
  })
})

describe('save receipts', () => {
  it('keeps typing after submission and advances the baseline before polling', () => {
    const { result, rerender } = renderHook(({ value, rev }) => useDraftBuffer(value, rev),
      { initialProps: { value: 'A', rev: '1' } })
    act(() => result.current.setValue('B'))
    const sent = result.current
    act(() => result.current.setValue('C'))
    act(() => sent.acknowledge('B', '2'))
    expect(result.current).toMatchObject({ value: 'C', baseValue: 'B', dirty: true, revision: '2', conflict: false })
    rerender({ value: 'B', rev: '2' })
    expect(result.current.conflict).toBe(false)
    act(() => result.current.reset())
    expect(result.current.value).toBe('B')
  })

  it('does not roll a newer remote revision back on a late acknowledgement', () => {
    const { result, rerender } = renderHook(({ value, rev }) => useDraftBuffer(value, rev),
      { initialProps: { value: 'A', rev: '1' } })
    act(() => result.current.setValue('B'))
    const sent = result.current
    act(() => result.current.setValue('C'))
    rerender({ value: 'D', rev: '3' })
    act(() => sent.acknowledge('B', '2'))
    expect(result.current).toMatchObject({ value: 'C', dirty: true, revision: '3', conflict: true })
    act(() => result.current.reset())
    expect(result.current.value).toBe('D')
  })
})
