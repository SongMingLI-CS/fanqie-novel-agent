import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BiblePage } from './BiblePage'

const mocks = vi.hoisted(() => ({
  workspace: {
    novel: null as null | { id: string; title: string; story_bible_version: number; story_bible: Record<string, unknown> },
    notifyError: vi.fn(),
    refresh: vi.fn(async () => undefined),
  },
  updateBible: vi.fn(),
}))

vi.mock('@/state/WorkspaceContext', () => ({ useWorkspace: () => mocks.workspace }))
vi.mock('@/api/novels', () => ({ novelsApi: { updateBible: (...args: unknown[]) => mocks.updateBible(...args) } }))

describe('BiblePage', () => {
  afterEach(cleanup)

  beforeEach(() => {
    mocks.workspace.novel = {
      id: 'novel-1',
      title: '测试小说',
      story_bible_version: 2,
      story_bible: { premise: '原有设定', characters: [{ name: '林舟' }] },
    }
    mocks.workspace.notifyError.mockClear()
    mocks.workspace.refresh.mockClear()
    mocks.updateBible.mockReset().mockImplementation(async (_novelId: string, storyBible: Record<string, unknown>) => ({
      version: 3,
      novel: { story_bible: storyBible },
    }))
  })

  it('does not replace an unsaved JSON draft when polling returns the same revision', async () => {
    const user = userEvent.setup()
    const view = render(<BiblePage />)
    await user.click(screen.getByRole('tab', { name: 'JSON' }))
    const editor = screen.getByRole('textbox', { name: 'Story Bible JSON' })
    const localDraft = JSON.stringify({ premise: '本地正在编辑', characters: [{ name: '林舟' }] }, null, 2)
    fireEvent.change(editor, { target: { value: localDraft } })

    mocks.workspace.novel = {
      ...mocks.workspace.novel!,
      story_bible: { ...mocks.workspace.novel!.story_bible },
    }
    view.rerender(<BiblePage />)

    expect(editor).toHaveValue(localDraft)
  })

  it('keeps a structured field typed as JSON after an invalid intermediate edit', async () => {
    const user = userEvent.setup()
    render(<BiblePage />)
    const characters = screen.getByLabelText('characters')
    fireEvent.change(characters, { target: { value: '[{' } })
    fireEvent.change(characters, { target: { value: '[{"name":"沈遥"}]' } })
    await user.click(screen.getByRole('button', { name: '保存版本' }))

    await waitFor(() => expect(mocks.updateBible).toHaveBeenCalled())
    expect(mocks.updateBible).toHaveBeenCalledWith('novel-1', expect.objectContaining({
      characters: [{ name: '沈遥' }],
    }), 2)
  })

  it('keeps the next edit when the save acknowledges an earlier draft', async () => {
    let deliver!: (value: unknown) => void
    mocks.updateBible.mockImplementationOnce(() => new Promise((resolve) => { deliver = resolve }))
    const user = userEvent.setup()
    const view = render(<BiblePage />)
    await user.click(screen.getByRole('tab', { name: 'JSON' }))
    const editor = screen.getByRole('textbox', { name: 'Story Bible JSON' })
    const first = { premise: '已提交' }
    const second = '{"premise":"下一段"}'
    fireEvent.change(editor, { target: { value: JSON.stringify(first) } })
    await user.click(screen.getByRole('button', { name: '保存版本' }))
    fireEvent.change(editor, { target: { value: second } })
    deliver({ version: 3, novel: { story_bible: first } })
    await waitFor(() => expect(mocks.workspace.refresh).toHaveBeenCalled())
    expect(editor).toHaveValue(second)
    mocks.workspace.novel = { ...mocks.workspace.novel!, story_bible: first, story_bible_version: 3 }
    view.rerender(<BiblePage />)
    expect(screen.queryByText('服务端版本已变化')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '保存版本' }))
    expect(mocks.updateBible).toHaveBeenLastCalledWith('novel-1', JSON.parse(second), 3)
  })

  it('protects malformed JSON on poll and requires resolution after a remote change', async () => {
    const user = userEvent.setup()
    const view = render(<BiblePage />)
    await user.click(screen.getByRole('tab', { name: 'JSON' }))
    const editor = screen.getByRole('textbox', { name: 'Story Bible JSON' })
    fireEvent.change(editor, { target: { value: '{"premise":' } })
    mocks.workspace.novel = { ...mocks.workspace.novel!, story_bible: { premise: '新值' }, story_bible_version: 4 }
    view.rerender(<BiblePage />)
    expect(editor).toHaveValue('{"premise":')
    fireEvent.change(editor, { target: { value: '{"premise":"本地"}' } })
    expect(screen.getByRole('button', { name: '保存版本' })).toBeDisabled()
    expect(screen.getByText('服务端版本已变化')).toBeInTheDocument()
    expect(mocks.updateBible).not.toHaveBeenCalled()
  })

  it('keeps invalid input typed after a save starts even after the receipt and a poll', async () => {
    const user = userEvent.setup()
    let finish!: (value: unknown) => void
    mocks.updateBible.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const view = render(<BiblePage />)
    await user.click(screen.getByRole('tab', { name: 'JSON' }))
    const editor = screen.getByRole('textbox', { name: 'Story Bible JSON' })
    const first = { premise: '第一份' }
    fireEvent.change(editor, { target: { value: JSON.stringify(first) } })
    await user.click(screen.getByRole('button', { name: '保存版本' }))
    fireEvent.change(editor, { target: { value: '{"premise":' } })
    finish({ version: 3, novel: { story_bible: first } })
    await waitFor(() => expect(mocks.workspace.refresh).toHaveBeenCalled())
    mocks.workspace.novel = { ...mocks.workspace.novel!, story_bible: first, story_bible_version: 3 }
    view.rerender(<BiblePage />)
    expect(editor).toHaveValue('{"premise":')
    mocks.workspace.novel = { ...mocks.workspace.novel!, story_bible: { premise: '第4版' }, story_bible_version: 4 }
    view.rerender(<BiblePage />)
    expect(editor).toHaveValue('{"premise":')
    expect(screen.getByText('服务端版本已变化')).toBeInTheDocument()
  })
})
