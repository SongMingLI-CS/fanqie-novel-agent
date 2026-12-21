import { api } from './client'
import type {
  AgentRun,
  AuditEvent,
  Chapter,
  ChapterSummary,
  DraftVersion,
  ForeshadowingRepairResult,
  Job,
  Novel,
  OpsMetrics,
  UsageDay,
  UsageRecord,
} from '@/types/api'

export type GenerationConfig = { stages?: string[]; targetWords?: number; autoExportTxt?: boolean }
type ExportFormat = 'txt' | 'md' | 'json' | 'docx'
export type ExportChoice = { exportId: string; format: ExportFormat }
type ExportReceipt = { exportId: string; status: string; idempotent: boolean; downloadUrl: string }
type ExportList = { chapterId: string; novelId: string; chapterNumber: number; updatedAt: string; receipts: ExportChoice[] }

async function saveFile(downloadUrl: string, filename: string) {
  const blob = await api.download(downloadUrl)
  const href = URL.createObjectURL(blob)
  try {
    const link = document.createElement('a')
    link.href = href
    link.download = filename
    document.body.append(link)
    try { link.click() } finally { link.remove() }
  } finally { window.setTimeout(() => URL.revokeObjectURL(href), 30000) }
}

export const novelsApi = {
  list: (signal?: AbortSignal) => api.get<Novel[]>('/novels', signal),
  get: (novelId: string, signal?: AbortSignal) => api.get<Novel>(`/novels/${encodeURIComponent(novelId)}`, signal),
  create: (body: { title: string; genre?: string; volume?: string; storyBible?: Record<string, unknown> }) =>
    api.post<Novel>('/novels', body),
  chapters: (novelId: string, options: { light?: boolean; limit?: number; query?: string } = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams()
    if (options.light) {
      params.set('light', '1')
      params.set('view', 'directory')
    }
    if (options.limit) params.set('limit', String(options.limit))
    if (options.query) params.set('q', options.query)
    const suffix = params.size ? `?${params.toString()}` : ''
    return api.get<ChapterSummary[]>(`/novels/${encodeURIComponent(novelId)}/chapters${suffix}`, signal)
  },
  jobs: (novelId: string, signal?: AbortSignal) => api.get<Job[]>(`/novels/${encodeURIComponent(novelId)}/jobs`, signal),
  usage: (novelId: string, signal?: AbortSignal) => api.get<UsageRecord[]>(`/novels/${encodeURIComponent(novelId)}/usage`, signal),
  latestRun: async (novelId: string, signal?: AbortSignal) => {
    const result = await api.get<{ run: AgentRun | null }>(`/novels/${encodeURIComponent(novelId)}/runs/latest`, signal)
    return result.run
  },
  generate: (novelId: string, config?: GenerationConfig) =>
    api.post<Job>(`/novels/${encodeURIComponent(novelId)}/chapters/generate`, config ? { config } : {}),
  continue: (novelId: string, config?: GenerationConfig) =>
    api.post<{ job: Job; created: boolean; requestedCount: number }>(`/novels/${encodeURIComponent(novelId)}/continue`, config ? { config } : {}),
  pause: (novelId: string) => api.post<Novel>(`/novels/${encodeURIComponent(novelId)}/pause`, {}),
  updateBible: (novelId: string, storyBible: Record<string, unknown>, expectedBibleVersion: number) =>
    api.patch<{ version: number; novel: Novel }>(`/novels/${encodeURIComponent(novelId)}/story-bible`, { storyBible, expectedBibleVersion }),
  exportBook: async (novelId: string, format: 'txt' | 'md') => {
    const result = await api.post<{ downloadUrl: string; format: string; chapters: number }>(
      `/novels/${encodeURIComponent(novelId)}/export-book`, { format },
    )
    await saveFile(result.downloadUrl, `book-${novelId}.${format}`)
    return result
  },
  timeline: (novelId: string, chapterNumber: number) =>
    api.get<{ chapter: number; events: Array<Record<string, unknown>> }>(
      `/novels/${encodeURIComponent(novelId)}/chapters/${chapterNumber}/timeline`,
    ),
}

export const chaptersApi = {
  get: (chapterId: string, signal?: AbortSignal) => api.get<Chapter>(`/chapters/${encodeURIComponent(chapterId)}`, signal),
  edit: (chapterId: string, body: { title: string; content: string; expectedUpdatedAt: string }) => api.patch<Chapter>(`/chapters/${encodeURIComponent(chapterId)}`, body),
  review: (chapter: Chapter) => api.post<Chapter['review']>(`/chapters/${encodeURIComponent(chapter.id)}/review`, { expectedUpdatedAt: chapter.updated_at }),
  clearForeshadowingError: (chapterId: string, body: { blockingIssue: string; expectedUpdatedAt: string; expectedBibleVersion: number }) =>
    api.post<ForeshadowingRepairResult>(`/chapters/${encodeURIComponent(chapterId)}/foreshadowing/clear`, body),
  registerForeshadowing: (chapterId: string, body: { blockingIssue: string; expectedUpdatedAt: string; expectedBibleVersion: number }) =>
    api.post<ForeshadowingRepairResult>(`/chapters/${encodeURIComponent(chapterId)}/foreshadowing/register`, body),
  approve: (chapter: Chapter) => api.post<Chapter>(`/chapters/${encodeURIComponent(chapter.id)}/approve`, { expectedUpdatedAt: chapter.updated_at }),
  rewrite: (chapter: Chapter) => api.post<{ job: Job; chapterNumber: number; historyPreserved: boolean }>(`/chapters/${encodeURIComponent(chapter.id)}/rewrite`, { expectedUpdatedAt: chapter.updated_at }),
  cancelJob: (jobId: string) => api.post<Job>(`/jobs/${encodeURIComponent(jobId)}/cancel`, {}),
  retry: (novelId: string, chapterNumber: number, config?: GenerationConfig) =>
    api.post<Job>(`/novels/${encodeURIComponent(novelId)}/chapters/generate`, { chapterNumber, ...(config ? { config } : {}) }),
  export: async (chapter: Chapter, format: ExportFormat) => {
    const receipt = await api.post<ExportReceipt>(`/chapters/${encodeURIComponent(chapter.id)}/export`, {
      novelId: chapter.novel_id,
      chapterNumber: chapter.number,
      expectedUpdatedAt: chapter.updated_at,
      format,
    })
    if (!receipt.exportId || receipt.downloadUrl !== `/api/exports/${receipt.exportId}/download`) {
      throw new Error('下载链接与导出记录不一致，请重新导出')
    }
    await saveFile(receipt.downloadUrl, `chapter-${chapter.number}-${chapter.id}.${format}`)
    return { exportId: receipt.exportId, format }
  },
  exportChoices: async (chapter: Pick<Chapter, 'id' | 'novel_id' | 'number' | 'updated_at'>, signal: AbortSignal) => {
    const result = await api.get<ExportList>(`/chapters/${encodeURIComponent(chapter.id)}/exports`, signal)
    if (!chapter.updated_at || result?.chapterId !== chapter.id || result.novelId !== chapter.novel_id
      || result.chapterNumber !== chapter.number || result.updatedAt !== chapter.updated_at
      || !Array.isArray(result.receipts) || result.receipts.some((item) => !item || typeof item.exportId !== 'string'
        || !/^[a-zA-Z0-9_-]+$/.test(item.exportId) || !['txt', 'md', 'json', 'docx'].includes(item.format))) {
      throw new Error('章节或导出记录已变化，请刷新后重新确认')
    }
    return result.receipts
  },
  publish: (chapter: Chapter, body: { exportId: string; platform: string; operator: string; externalUrl?: string; notes?: string; publishedAt: string }) =>
    api.post<Chapter>(`/chapters/${encodeURIComponent(chapter.id)}/publish`, {
      novelId: chapter.novel_id,
      chapterNumber: chapter.number,
      expectedUpdatedAt: chapter.updated_at,
      ...body,
    }),
  history: async (chapterId: string) => {
    const result = await api.get<{ versions: DraftVersion[] }>(`/chapters/${encodeURIComponent(chapterId)}/history`)
    return result.versions
  },
  rollback: (chapter: Pick<Chapter, 'id' | 'updated_at'>, version: number) =>
    api.post<Chapter>(`/chapters/${encodeURIComponent(chapter.id)}/rollback`, { version, expectedUpdatedAt: chapter.updated_at }),
}

export const opsApi = {
  metrics: () => api.get<OpsMetrics>('/ops/metrics'),
  usage: (days = 14, signal?: AbortSignal) => api.get<UsageDay[]>(`/ops/usage?days=${days}`, signal),
  audit: (options: { limit?: number; action?: string; novelId?: string } = {}) => {
    const params = new URLSearchParams()
    params.set('limit', String(options.limit ?? 100))
    if (options.action) params.set('action', options.action)
    if (options.novelId) params.set('novel_id', options.novelId)
    return api.get<AuditEvent[]>(`/ops/audit?${params.toString()}`)
  },
}
