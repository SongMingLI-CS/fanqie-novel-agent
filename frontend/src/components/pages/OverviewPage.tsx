import { useEffect, useState } from 'react'
import { ArrowRight, BookOpenText, CheckCircle2, CircleAlert, Clock3, Download, FileText, RefreshCw, Sparkles } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { toast } from 'sonner'
import { novelsApi, opsApi } from '@/api/novels'
import type { OpsMetrics } from '@/types/api'
import { useWorkspace } from '@/state/WorkspaceContext'

function goTo(page: string) { window.location.hash = `#/${page}` }

export function OverviewPage() {
  const { novel, novels, chapters, jobs, run, refresh, notifyError, selectChapter } = useWorkspace()
  const [metrics, setMetrics] = useState<OpsMetrics | null>(null)
  const [loading, setLoading] = useState(true)
  const [exporting, setExporting] = useState(false)
  useEffect(() => {
    let active = true
    void opsApi.metrics().then((value) => { if (active) setMetrics(value) }).catch((error) => { if (active) notifyError(error) }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [notifyError])
  const activeJobCount = jobs.filter((job) => job.status === 'RUNNING' || job.status === 'PENDING').length
  const recentChapters = [...chapters].sort((a, b) => b.number - a.number).slice(0, 5)
  const counts = metrics?.chapters.byStatus ?? {}
  async function exportBook(format: 'txt' | 'md') {
    if (!novel) return
    setExporting(true)
    try {
      const result = await novelsApi.exportBook(novel.id, format)
      toast.success(`已请求下载全书（${result.chapters} 章）`)
    } catch (error) { notifyError(error) } finally { setExporting(false) }
  }
  return <div className="page-pad">
    <div className="page-head"><div><h1 className="page-title">概览</h1><p className="page-subtitle">查看项目进展，并从最近章节继续创作。</p></div><div className="flex flex-wrap gap-2"><Button variant="outline" onClick={() => void refresh()}><RefreshCw />同步数据</Button>{novel && <><Button variant="outline" disabled={exporting || !chapters.length} title={!chapters.length ? '目前没有可导出的章节' : undefined} onClick={() => void exportBook('txt')}>导出全书 TXT</Button><Button variant="outline" disabled={exporting || !chapters.length} title={!chapters.length ? '目前没有可导出的章节' : undefined} onClick={() => void exportBook('md')}>导出全书 Markdown</Button></>}<Button onClick={() => goTo('write')}><BookOpenText />进入创作</Button></div></div>
    {!novel ? <div className="empty-state"><div className="empty-state-inner"><BookOpenText className="size-8" /><h2>还没有选择小说</h2><p>从左侧切换项目，或创建小说开始创作。概览中的指标来自本地服务 API。</p></div></div> : <>
      <Card className="mb-4"><CardContent className="flex flex-wrap items-center justify-between gap-4 p-5"><div><div className="flex items-center gap-2"><h2 className="m-0 text-base font-semibold">{novel.title}</h2><Badge variant={novel.paused ? 'secondary' : 'outline'}>{novel.paused ? '已暂停' : '创作中'}</Badge></div><p className="mt-1.5 text-sm text-muted-foreground">{novel.genre || '未设置题材'}{novel.volume ? ` · ${novel.volume}` : ''} · 当前推进至第 {novel.current_chapter} 章</p></div><div className="flex gap-2"><Button variant="outline" onClick={() => goTo('bible')}>编辑 Story Bible</Button><Button onClick={() => goTo('write')}>继续写作<ArrowRight /></Button></div></CardContent></Card>
      <div className="stat-grid">
        {[{ label: '项目总数', value: metrics?.novels.total ?? novels.length, note: `${metrics?.novels.paused ?? novels.filter((item) => item.paused).length} 个已暂停`, icon: BookOpenText }, { label: '章节总数', value: metrics?.chapters.total ?? chapters.length, note: `${counts.WAITING_APPROVAL ?? 0} 章待批准`, icon: FileText }, { label: '进行中任务', value: metrics ? Object.entries(metrics.jobs.byStatus).filter(([status]) => ['PENDING', 'RUNNING'].includes(status)).reduce((sum, [, count]) => sum + count, 0) : activeJobCount, note: run ? `第 ${run.chapter_number} 章 · ${run.status}` : '暂无运行记录', icon: Clock3 }, { label: '成功导出', value: metrics?.exports.succeeded ?? 0, note: `${metrics?.exports.total ?? 0} 次导出请求`, icon: Download }].map(({ label, value, note, icon: Icon }) => <Card key={label}><CardContent className="p-4"><div className="flex items-center justify-between text-muted-foreground"><span className="text-xs">{label}</span><Icon className="size-4" /></div>{loading ? <Skeleton className="mt-4 h-8 w-20" /> : <div className="stat-value">{Number(value).toLocaleString()}</div>}<div className="stat-note">{note}</div></CardContent></Card>)}
      </div>
      <div className="two-col">
        <Card><CardHeader className="flex-row items-center justify-between"><CardTitle className="text-sm">最近章节</CardTitle><Button variant="ghost" size="sm" onClick={() => goTo('write')}>全部章节<ArrowRight /></Button></CardHeader><CardContent className="pt-0">{recentChapters.length ? recentChapters.map((chapter) => <button key={chapter.id} type="button" className="data-row w-full border-0 bg-transparent text-left" onClick={() => { selectChapter(chapter.id); goTo('write') }}><span className="flex min-w-0 items-center gap-3"><span className="text-xs text-muted-foreground">{String(chapter.number).padStart(2, '0')}</span><span className="truncate font-medium">{chapter.title || `第 ${chapter.number} 章`}</span></span><Badge variant="outline">{chapter.status}</Badge></button>) : <div className="py-7 text-center text-sm text-muted-foreground">这个项目还没有章节。</div>}</CardContent></Card>
        <Card><CardHeader><CardTitle className="text-sm">当前状态</CardTitle></CardHeader><CardContent className="grid gap-3 pt-0"><div className="flex items-start gap-3"><span className="mt-0.5"><Sparkles className="size-4 text-primary" /></span><div><div className="text-sm font-medium">Agent 运行</div><div className="mt-1 text-xs text-muted-foreground">{run ? `第 ${run.chapter_number} 章 · ${run.current_stage || run.status}` : '暂无已记录的 Agent 运行'}</div></div></div><div className="flex items-start gap-3"><span className="mt-0.5"><CircleAlert className="size-4 text-amber-600" /></span><div><div className="text-sm font-medium">待审查章节</div><div className="mt-1 text-xs text-muted-foreground">{chapters.filter((item) => ['DRAFT_READY', 'WAITING_APPROVAL'].includes(item.status)).length} 章</div></div></div><div className="flex items-start gap-3"><span className="mt-0.5"><CheckCircle2 className="size-4 text-emerald-600" /></span><div><div className="text-sm font-medium">任务队列</div><div className="mt-1 text-xs text-muted-foreground">{activeJobCount ? `${activeJobCount} 个任务等待或正在运行` : '当前没有排队任务'}</div></div></div><div className="mt-1 border-t pt-3"><Button variant="outline" size="sm" onClick={() => goTo('workflow')}>查看工作流<ArrowRight /></Button></div></CardContent></Card>
      </div>
      <p className="mt-4 text-right text-[11px] text-muted-foreground">指标更新时间：{metrics?.generatedAt ? new Date(metrics.generatedAt).toLocaleString() : '等待服务端数据'}</p>
    </>}
  </div>
}
