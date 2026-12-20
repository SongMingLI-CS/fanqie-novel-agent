export type ChapterStatus =
  | 'PENDING'
  | 'PLANNING'
  | 'GENERATING'
  | 'REVIEWING'
  | 'DRAFT_READY'
  | 'WAITING_APPROVAL'
  | 'EXPORTED'
  | 'PUBLISHED_MANUALLY'
  | 'FAILED'
  | 'CANCELLED'

export type JobStatus = 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED'
export type StageName = 'outline' | 'chapter' | 'polish'
export type StageState = 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED' | 'SKIPPED'
export type ReviewResult = {
  passed?: boolean
  score?: number
  issues?: string[]
  warnings?: string[]
  blockingIssues?: string[]
}

export type Novel = {
  id: string
  title: string
  volume: string
  genre: string
  current_chapter: number
  paused: boolean
  story_bible_version: number
  prompt_version: string
  story_bible: Record<string, unknown>
  created_at: string
  updated_at: string
}

export type Chapter = {
  id: string
  novel_id: string
  number: number
  status: ChapterStatus
  title: string
  goal: string
  chapterGoal?: string
  beats: Array<string | Record<string, unknown>>
  content: string
  content_length?: number
  summary: string
  characters: unknown[]
  events: unknown[]
  foreshadowing_added: unknown[]
  foreshadowing_resolved: unknown[]
  state_changes: unknown[]
  hook: string
  nextChapterHook?: string
  review: ReviewResult
  model: string
  generated_at: string
  exported_at: string
  published_at: string
  publish_record: Record<string, unknown>
  created_at: string
  updated_at: string
}

export type ChapterSummary = Pick<Chapter,
  'id' | 'novel_id' | 'number' | 'title' | 'status' | 'updated_at' | 'content_length'
>

export type ForeshadowingRepairResult = {
  chapter: Chapter
  novel: Novel
}

export type Job = {
  id: string
  novel_id: string
  chapter_number: number
  kind: string
  status: JobStatus
  attempts: number
  config: Record<string, unknown> | string
  error: string
  created_at: string
  updated_at: string
}

export type UsageRecord = {
  usage_known?: 0 | 1 | null
  stage?: string | null
  attempt?: number | null
  repair?: number | null
  id: string
  job_id: string | null
  chapter_id?: string | null
  application_status?: 'pending' | 'rejected' | 'applied' | 'unconfirmed' | null
  model: string
  prompt_version: string
  input_tokens: number
  output_tokens: number
  duration_ms: number
  request_status: 'succeeded' | 'failed' | string
  error: string
  created_at: string
}

export type AgentStage = {
  stage: StageName
  state: StageState
  payload: Record<string, unknown>
  error: string
  started_at: string
  finished_at: string
}

export type AgentRun = {
  id: string
  job_id: string
  novel_id: string
  chapter_number: number
  stages: StageName[]
  target_words: number
  auto_export_txt: boolean
  status: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED'
  current_stage: StageName | ''
  error: string
  created_at: string
  updated_at: string
  stagesDetail: AgentStage[]
}

export type NovelEvent = {
  novel_id?: string
  id: number
  type: string
  payload: Record<string, unknown>
  created_at?: string
}

export type DraftVersion = {
  id: string
  version: number
  title: string
  content: string
  summary?: string
  goal?: string
  hook?: string
  createdAt: string
  review?: ReviewResult | null
  passed?: boolean | null
}

export type UsageDay = {
  unconfirmed?: number
  unknown_requests?: number
  date: string
  requests: number
  succeeded: number
  failed: number
  input_tokens: number
  output_tokens: number
  duration_ms: number
}

export type AuditEvent = {
  id: string
  novel_id: string | null
  action: string
  detail: Record<string, unknown>
  created_at: string
}

export type OpsMetrics = {
  generatedAt: string
  novels: { total: number; paused: number }
  chapters: { total: number; byStatus: Record<string, number> }
  jobs: { byStatus: Record<string, number> }
  usage: {
    requests: { total: number; succeeded: number; failed: number; unconfirmed?: number }
    inputTokens: number
    outputTokens: number
    byModel: Record<string, { requests: number; succeeded: number; failed: number; unconfirmed?: number; input_tokens: number; output_tokens: number }>
  }
  exports: { total: number; succeeded: number; byFormat: Record<string, number> }
  publishes?: { total: number; byPlatform?: Record<string, number> }
  auditEvents: number
}

export type ApiEnvelope<T> = { data: T }
