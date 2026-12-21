import { useState } from 'react'
import { AlertTriangle, Check, CircleDot, Clock3, LoaderCircle, Play, RefreshCw, Square, Workflow } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import { ScrollArea } from '@/components/ui/scroll-area'
import { chaptersApi, novelsApi, type GenerationConfig } from '@/api/novels'
import { useWorkspace } from '@/state/WorkspaceContext'
import type { AgentStage, Job, StageName } from '@/types/api'

const names: Record<StageName, string> = { outline: '章节大纲', chapter: '正文创作', polish: '文字润色' }
const stateNames: Record<string, string> = { PENDING: '等待中', RUNNING: '进行中', DONE: '已完成', FAILED: '失败', SKIPPED: '未执行' }
function generationConfig(job: Job): GenerationConfig | undefined {
  try {
    const value = typeof job.config === 'string' ? JSON.parse(job.config) as Record<string, unknown> : job.config
    const config: GenerationConfig = {}
    if (Array.isArray(value.stages)) config.stages = value.stages.filter((stage): stage is string => typeof stage === 'string')
    if (typeof value.targetWords === 'number' && Number.isFinite(value.targetWords)) config.targetWords = value.targetWords
    if (typeof value.autoExportTxt === 'boolean') config.autoExportTxt = value.autoExportTxt
    return Object.keys(config).length ? config : undefined
  } catch { return undefined }
}
function StageIcon({ state }: { state: string }) {
  if (state === 'DONE') return <Check className="size-4 text-emerald-600" />
  if (state === 'RUNNING') return <LoaderCircle className="size-4 animate-spin text-primary" />
  if (state === 'FAILED') return <AlertTriangle className="size-4 text-destructive" />
  return <CircleDot className="size-4 text-muted-foreground" />
}
function elapsed(stage: AgentStage) {
  if (!stage.started_at) return '—'
  const start = new Date(stage.started_at).getTime()
  const end = stage.finished_at ? new Date(stage.finished_at).getTime() : Date.now()
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '—'
  return `${Math.max(0, Math.round((end - start) / 1000))} 秒`
}

export function WorkflowPage() {
  const { novel, run, jobs, usage, usageStatus, eventConnection, events, refresh, notifyError } = useWorkspace()
  const [busyId, setBusyId] = useState<string | null>(null)
  async function action(id: string, fn: () => Promise<unknown>, message: string) {
    setBusyId(id)
    try { await fn(); toast.success(message); await refresh({ quiet: true }) } catch (error) { notifyError(error) } finally { setBusyId(null) }
  }
  const active = jobs.find((job) => ['PENDING', 'RUNNING'].includes(job.status))
  const latestUsage = usage[0]
  const usageNotice = usageStatus === 'unavailable' ? '当前用量暂不可用'
    : usageStatus === 'loading' ? '正在读取本书用量…' : null
  const details = run?.stagesDetail ?? []
  const byName = new Map(details.map((stage) => [stage.stage, stage]))
  return <div className="page-pad">
    <div className="page-head"><div><h1 className="page-title">Agent 工作流</h1><p className="page-subtitle">任务和阶段状态来自服务端运行记录，实时事件通过 SSE 更新。</p></div><Button variant="outline" onClick={() => void refresh()}><RefreshCw />刷新状态</Button></div>
    {!novel ? <div className="empty-state"><div className="empty-state-inner"><Workflow className="size-8" /><h2>先选择小说项目</h2><p>选择项目后显示任务队列、运行阶段与审查状态。</p></div></div> : <div className="workflow-layout">
      <div className="grid content-start gap-4">
        <Card><CardHeader className="flex-row items-start justify-between"><div><div className="section-label">最新运行</div><CardTitle className="mt-1 text-base">{run ? `第 ${run.chapter_number} 章` : '暂无运行记录'}</CardTitle><div className="mt-1 text-xs text-muted-foreground">{run ? `任务 ${run.job_id} · 更新于 ${new Date(run.updated_at).toLocaleString()}` : '开始生成后，后端将保存每阶段状态。'}</div></div>{run && <Badge>{run.status}</Badge>}</CardHeader><CardContent className="pt-0">
          {run && <><div className="mb-4 flex flex-wrap gap-2">{run.stages.map((stage) => <Badge key={stage} variant="outline">{names[stage]}</Badge>)}<Badge variant="secondary">目标 {run.target_words.toLocaleString()} 字</Badge></div><div className="stage-cards">{run.stages.map((stage) => { const detail = byName.get(stage); return <div key={stage} className="stage-card"><StageIcon state={detail?.state ?? 'PENDING'} /><div className="min-w-0 flex-1"><div className="flex flex-wrap items-center justify-between gap-2"><strong className="text-sm">{names[stage]}</strong><span className="text-xs text-muted-foreground">{stateNames[detail?.state ?? 'PENDING']} · {detail ? elapsed(detail) : '—'}</span></div>{detail?.error && <p className="mt-2 text-xs text-destructive">{detail.error}</p>}{detail?.payload && Object.keys(detail.payload).length > 0 && <pre className="mt-2 max-h-28 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2 text-[10px] leading-5 text-muted-foreground">{JSON.stringify(detail.payload, null, 2)}</pre>}</div></div> })}</div><div className="mt-4 flex gap-2">{active && <Button size="sm" variant="destructive" disabled={busyId === active.id} onClick={() => void action(active.id, () => chaptersApi.cancelJob(active.id), '已请求取消任务')}><Square />取消任务</Button>}{novel.paused ? <Button size="sm" onClick={() => void action('continue', () => novelsApi.continue(novel.id), '已恢复并提交下一章')}><Play />继续写作</Button> : <Button size="sm" variant="outline" onClick={() => void action('pause', () => novelsApi.pause(novel.id), '写作已暂停')}><Square />暂停写作</Button>}</div></>}
        </CardContent></Card>
        <Card><CardHeader><CardTitle className="text-sm">任务队列</CardTitle></CardHeader><CardContent className="pt-0">{jobs.length ? <div className="grid">{jobs.slice(0, 30).map((job) => <div key={job.id} className="data-row"><div className="min-w-0"><div className="truncate text-sm font-medium">第 {job.chapter_number} 章 · {job.kind}</div><div className="mt-1 text-[11px] text-muted-foreground">{job.id} · {new Date(job.created_at).toLocaleString()}</div>{job.error && <div className="mt-1 text-xs text-destructive">{job.error}</div>}</div><div className="flex items-center gap-2"><Badge variant={job.status === 'FAILED' ? 'destructive' : 'outline'}>{job.status}</Badge>{job.status === 'FAILED' && <Button size="sm" variant="outline" disabled={busyId === job.id} onClick={() => void action(job.id, () => chaptersApi.retry(novel.id, job.chapter_number, generationConfig(job)), '已重新排入生成任务')}>重试</Button>}{['PENDING', 'RUNNING'].includes(job.status) && <Button size="icon-sm" variant="ghost" title="取消任务" disabled={busyId === job.id} onClick={() => void action(job.id, () => chaptersApi.cancelJob(job.id), '已请求取消任务')}><Square /></Button>}</div></div>)}</div> : <div className="py-6 text-center text-sm text-muted-foreground">服务端没有任务记录</div>}</CardContent></Card>
      </div>
      <div className="grid content-start gap-4">
        <Card><CardHeader><CardTitle className="text-sm">连接与进度</CardTitle></CardHeader><CardContent className="grid gap-4 pt-0"><div className="flex justify-between text-sm"><span>事件流</span><Badge variant={eventConnection === 'connected' ? 'default' : 'outline'}>{eventConnection}</Badge></div><div><div className="mb-2 flex justify-between text-xs text-muted-foreground"><span>当前阶段</span><span>{run?.current_stage ? names[run.current_stage] : '无'}</span></div><Progress value={run?.status === 'SUCCEEDED' ? 100 : run?.status === 'FAILED' ? 100 : run?.current_stage === 'polish' ? 76 : run?.current_stage === 'chapter' ? 52 : run?.current_stage === 'outline' ? 24 : 0} /></div><div className="flex justify-between text-sm"><span>最近请求</span><span className="text-muted-foreground">{usageNotice ?? latestUsage?.model ?? '暂无记录'}</span></div><div className="flex justify-between text-sm"><span>最近请求用量</span><span className="text-muted-foreground">{usageNotice || !latestUsage ? '—' : latestUsage.usage_known === 1 ? `${latestUsage.input_tokens + latestUsage.output_tokens} tokens` : '用量未确认'}</span></div><div className="flex justify-between text-sm"><span>阶段数</span><span className="text-muted-foreground">{details.filter((stage) => stage.state === 'DONE').length}/{details.length}</span></div></CardContent></Card>
        <Card><CardHeader className="flex-row items-center justify-between"><CardTitle className="text-sm">实时事件</CardTitle><Badge variant="outline">{events.length}</Badge></CardHeader><CardContent className="pt-0"><ScrollArea className="max-h-80"><div className="grid gap-2">{events.length ? [...events].reverse().slice(0, 50).map((event) => <div key={event.id} className="rounded-md border p-2.5"><div className="flex items-center justify-between gap-2"><span className="truncate text-xs font-medium">{event.type}</span><span className="shrink-0 text-[10px] text-muted-foreground">{event.created_at ? new Date(event.created_at).toLocaleTimeString() : `#${event.id}`}</span></div><pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-all text-[10px] leading-5 text-muted-foreground">{JSON.stringify(event.payload)}</pre></div>) : <div className="py-5 text-center text-xs text-muted-foreground">尚未收到实时事件</div>}</div></ScrollArea></CardContent></Card>
        <Card><CardContent className="flex items-start gap-2.5 p-4"><Clock3 className="mt-0.5 size-4 text-muted-foreground" /><p className="m-0 text-xs leading-5 text-muted-foreground">运行阶段来自实际 Agent Run 记录。重试、暂停与取消均调用原 Python API；服务端拒绝时会保留错误原因。</p></CardContent></Card>
      </div>
    </div>}
  </div>
}
