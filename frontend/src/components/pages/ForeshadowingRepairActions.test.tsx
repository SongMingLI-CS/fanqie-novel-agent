import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ForeshadowingRepairActions } from './ForeshadowingRepairActions'
import type { Chapter, Novel } from '@/types/api'

const mocks = vi.hoisted(() => ({
  clearForeshadowingError: vi.fn(),
  registerForeshadowing: vi.fn(),
  toastSuccess: vi.fn(),
}))

vi.mock('@/api/novels', () => ({
  chaptersApi: {
    clearForeshadowingError: (...args: unknown[]) => mocks.clearForeshadowingError(...args),
    registerForeshadowing: (...args: unknown[]) => mocks.registerForeshadowing(...args),
  },
}))

vi.mock('sonner', () => ({ toast: { success: (...args: unknown[]) => mocks.toastSuccess(...args) } }))

const issue = 'foreshadowing_not_open:样本来源尚未确认'
const chapter = {
  id: 'chapter-1',
  novel_id: 'novel-1',
  number: 1,
  title: '样本',
  content: '真实章节内容',
  status: 'FAILED',
  updated_at: 'chapter-revision-1',
  review: { passed: false, blockingIssues: [issue] },
} as Chapter
const novel = { id: 'novel-1', story_bible_version: 3 } as Novel
const result = { chapter: { ...chapter, review: { passed: true, blockingIssues: [] } }, novel } as {
  chapter: Chapter
  novel: Novel
}

describe('ForeshadowingRepairActions', () => {
  afterEach(cleanup)

  beforeEach(() => {
    mocks.clearForeshadowingError.mockReset().mockResolvedValue(result)
    mocks.registerForeshadowing.mockReset().mockResolvedValue(result)
    mocks.toastSuccess.mockReset()
  })

  it('clears a selected marker through the API and reports the updated chapter', async () => {
    const user = userEvent.setup()
    const onUpdated = vi.fn()
    render(<ForeshadowingRepairActions chapter={chapter} novel={novel} issue={issue} onUpdated={onUpdated} onError={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: '移除错误标记并重审' }))

    await waitFor(() => expect(mocks.clearForeshadowingError).toHaveBeenCalledWith(chapter.id, {
      blockingIssue: issue,
      expectedUpdatedAt: chapter.updated_at,
      expectedBibleVersion: novel.story_bible_version,
    }))
    expect(onUpdated).toHaveBeenCalledWith(result)
  })

  it('registers an AI-generated open foreshadowing entry and does not fake success on failure', async () => {
    const user = userEvent.setup()
    const onUpdated = vi.fn()
    const onError = vi.fn()
    const failure = new Error('DeepSeek API Key 未配置')
    mocks.registerForeshadowing.mockRejectedValueOnce(failure)
    render(<ForeshadowingRepairActions chapter={chapter} novel={novel} issue={issue} onUpdated={onUpdated} onError={onError} />)

    await user.click(screen.getByRole('button', { name: 'AI 登记伏笔并重审' }))

    await waitFor(() => expect(mocks.registerForeshadowing).toHaveBeenCalledWith(chapter.id, {
      blockingIssue: issue,
      expectedUpdatedAt: chapter.updated_at,
      expectedBibleVersion: novel.story_bible_version,
    }))
    expect(onError).toHaveBeenCalledWith(failure)
    expect(onUpdated).not.toHaveBeenCalled()
  })

  it('does not offer metadata repair for unrelated review problems', () => {
    render(<ForeshadowingRepairActions chapter={chapter} novel={novel} issue="goal_not_completed" onUpdated={vi.fn()} onError={vi.fn()} />)
    expect(screen.queryByRole('button', { name: '移除错误标记并重审' })).not.toBeInTheDocument()
  })
})
