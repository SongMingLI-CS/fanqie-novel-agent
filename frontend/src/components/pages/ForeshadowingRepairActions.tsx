import { useState } from 'react'
import { LoaderCircle, Sparkles, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { chaptersApi } from '@/api/novels'
import { Button } from '@/components/ui/button'
import type { Chapter, ForeshadowingRepairResult, Novel } from '@/types/api'

const INVALID_FORESHADOWING_PREFIX = 'foreshadowing_not_open:'

export function ForeshadowingRepairActions({
  chapter,
  novel,
  issue,
  onUpdated,
  onError,
}: {
  chapter: Chapter
  novel: Novel
  issue: string
  onUpdated: (result: ForeshadowingRepairResult) => void
  onError: (error: unknown) => void
}) {
  const [busy, setBusy] = useState<'clear' | 'register' | null>(null)
  if (!issue.startsWith(INVALID_FORESHADOWING_PREFIX)) return null

  const terminal = chapter.status === 'PUBLISHED_MANUALLY' || chapter.status === 'CANCELLED'
  const blocked = terminal || busy !== null
  const payload = {
    blockingIssue: issue,
    expectedUpdatedAt: chapter.updated_at,
    expectedBibleVersion: novel.story_bible_version,
  }

  async function repair(mode: 'clear' | 'register') {
    setBusy(mode)
    try {
      const result = mode === 'clear'
        ? await chaptersApi.clearForeshadowingError(chapter.id, payload)
        : await chaptersApi.registerForeshadowing(chapter.id, payload)
      const remaining = result.chapter.review.blockingIssues?.length ?? result.chapter.review.issues?.length ?? 0
      if (result.chapter.review.passed) toast.success('伏笔标记已处理，审查通过')
      else toast.warning(`伏笔标记已处理，仍有 ${remaining} 项审查问题`)
      onUpdated(result)
    } catch (error) {
      onError(error)
    } finally {
      setBusy(null)
    }
  }

  return <div className="mt-2 flex flex-wrap items-center gap-1.5" aria-label="伏笔问题操作">
    <Button size="sm" variant="outline" disabled={blocked} onClick={() => void repair('clear')}>
      {busy === 'clear' ? <LoaderCircle className="animate-spin" /> : <Trash2 />}
      移除错误标记并重审
    </Button>
    <Button size="sm" variant="secondary" disabled={blocked} onClick={() => void repair('register')}>
      {busy === 'register' ? <LoaderCircle className="animate-spin" /> : <Sparkles />}
      AI 登记伏笔并重审
    </Button>
    {terminal && <span className="basis-full text-xs text-muted-foreground">已发布或已取消的章节不能再修改伏笔记录。</span>}
  </div>
}
