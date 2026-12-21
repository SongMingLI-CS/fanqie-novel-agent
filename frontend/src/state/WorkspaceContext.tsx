import { createContext, useContext } from 'react'
import type { explainError } from '@/lib/errors'
import type { AgentRun, ChapterSummary, Job, Novel, NovelEvent, UsageRecord } from '@/types/api'
import type { EventConnection } from '@/hooks/useNovelEvents'

export type WorkspaceSnapshot = {
  novels: Novel[]
  novel: Novel | null
  chapters: ChapterSummary[]
  jobs: Job[]
  usage: UsageRecord[]
  usageStatus: 'idle' | 'loading' | 'ready' | 'unavailable'
  run: AgentRun | null
}

export type WorkspaceContextValue = WorkspaceSnapshot & {
  selectedNovelId: string | null
  selectedChapterId: string | null
  loading: boolean
  refreshing: boolean
  error: ReturnType<typeof explainError> | null
  token: string
  eventConnection: EventConnection
  events: NovelEvent[]
  liveText: { chapter: number; full: string; shown: number } | null
  liveChapter: number | null
  receivedChars: number
  selectNovel: (novelId: string) => void
  selectChapter: (chapterId: string | null) => void
  setToken: (token: string) => void
  refresh: (options?: { quiet?: boolean }) => Promise<void>
  notifyError: (error: unknown) => void
  clearError: () => void
}

export const WorkspaceContext = createContext<WorkspaceContextValue | null>(null)

export function useWorkspace() {
  const value = useContext(WorkspaceContext)
  if (!value) throw new Error('useWorkspace must be used inside WorkspaceProvider')
  return value
}
