import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle, ArrowDownToLine, BookOpen, Check, CircleDot, EyeOff, Focus, LoaderCircle, PanelRightClose, PanelRightOpen,
  Play, Plus, RotateCcw, Save, Search, Send, Sparkles, Square, WandSparkles,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Progress } from '@/components/ui/progress'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { chaptersApi, novelsApi } from '@/api/novels'
import { ForeshadowingRepairActions } from './ForeshadowingRepairActions'
import { useDraftBuffer, type RestoredDraft } from '@/hooks/useDraftBuffer'
import { useWorkspace } from '@/state/WorkspaceContext'
import type { Chapter, ChapterSummary, NovelEvent, StageName } from '@/types/api'

const statusNames: Record<string, string> = {
  PENDING: '等待开始', PLANNING: '规划中', GENERATING: '正文生成中', REVIEWING: '审查中',
  DRAFT_READY: '已批准', WAITING_APPROVAL: '待审批', EXPORTED: '已导出',
  PUBLISHED_MANUALLY: '已确认发布', FAILED: '失败', CANCELLED: '已取消',
}
const stageNames: Record<StageName, string> = { outline: '章节大纲', chapter: '正文创作', polish: '文字润色' }
const stageStates: Record<string, string> = { PENDING: '等待中', RUNNING: '进行中', DONE: '已完成', FAILED: '失败', SKIPPED: '跳过' }

function StageDot({ state }: { state?: string }) {
  if (state === 'DONE') return <Check className="size-4 text-emerald-600" />
  if (state === 'RUNNING') return <LoaderCircle className="size-4 animate-spin text-primary" />
  if (state === 'FAILED') return <AlertTriangle className="size-4 text-destructive" />
  return <CircleDot className="size-4 text-muted-foreground/60" />
}

function ChapterRail({
  chapters, selectedId, onSelect, search, setSearch, onGenerate, busy,
}: {
  chapters: ChapterSummary[]; selectedId: string | null; onSelect: (id: string) => void
  search: string; setSearch: (query: string) => void; onGenerate: () => void; busy: boolean
}) {
  return <>
    <div className="chapter-rail-head"><div><div className="section-label">章节目录</div><div className="mt-1 text-xs text-muted-foreground">{chapters.length} 章</div></div><Button aria-label="生成下一章" title="生成下一章" size="icon-sm" variant="ghost" onClick={onGenerate} disabled={busy}><Plus /></Button></div>
    <div className="px-2 pb-2"><div className="relative"><Search className="absolute left-2.5 top-2.5 size-3.5 text-muted-foreground" /><Input value={search} onChange={(event) => setSearch(event.target.value)} className="h-8 pl-8 text-xs" placeholder="搜索章节" /></div></div>
    <ScrollArea className="chapter-list"><div className="grid gap-0.5">
      {chapters.map((chapter) => <button key={chapter.id} type="button" className="chapter-item" aria-current={chapter.id === selectedId} onClick={() => onSelect(chapter.id)}>
        <span className="chapter-number">{String(chapter.number).padStart(2, '0')}</span><span className="chapter-item-main"><span className="chapter-item-title">{chapter.title || `第 ${chapter.number} 章`}</span><span className="chapter-item-status">{statusNames[chapter.status] ?? chapter.status} · {chapter.content_length ?? 0} 字</span></span>
      </button>)}
      {!chapters.length && <div className="px-3 py-7 text-center text-xs leading-6 text-muted-foreground">{search ? '没有匹配的章节' : '项目还没有章节，开始生成第一章吧。'}</div>}
    </div></ScrollArea>
  </>
}

type EditableChapter = { title: string; content: string }
type PersistedChapterDraft = RestoredDraft<EditableChapter>

function discardObsoleteEmptyDraft(draft: PersistedChapterDraft, latest: EditableChapter) {
  const hasBaseline = draft.baseValue !== undefined
  const draftIsEmpty = !draft.value.title.trim() && !draft.value.content.trim()
  const serverHasContent = Boolean(latest.title.trim() || latest.content.trim())
  return !hasBaseline && draftIsEmpty && serverHasContent
}

function readChapterDraft(storageKey: string): PersistedChapterDraft | undefined {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(storageKey) || 'null') as PersistedChapterDraft | null
    if (parsed && typeof parsed.revision === 'string' && typeof parsed.value?.title === 'string' && typeof parsed.value?.content === 'string'
      && (parsed.baseValue === undefined || (typeof parsed.baseValue.title === 'string' && typeof parsed.baseValue.content === 'string'))) return parsed
  } catch { /* unavailable or malformed session storage is optional */ }
  return undefined
}

function ChapterEditor({ chapter, onSaved, onError, onDirty, locked }: {
  chapter: Chapter
  onSaved: (chapter: Chapter) => void
  onError: (error: unknown) => void
  onDirty: (id: string | null) => void
  locked: boolean
}) {
  const revision = `${chapter.id}:${chapter.updated_at}`
  const storageKey = `novelAgentChapterDraft:${chapter.id}`
  const [restoredDraft] = useState(() => readChapterDraft(storageKey))
  const sourceRevision = useRef(restoredDraft?.revision ?? revision)
  const remoteValue = { title: chapter.title, content: chapter.content ?? '' }
  const buffer = useDraftBuffer<EditableChapter>(remoteValue, revision, restoredDraft, discardObsoleteEmptyDraft)
  const [saving, setSaving] = useState(false)
  const [overwriteOpen, setOverwriteOpen] = useState(false)
  const chars = buffer.value.content.length
  const readOnly = locked || ['PUBLISHED_MANUALLY', 'CANCELLED'].includes(chapter.status)
  useEffect(() => { onDirty(buffer.dirty || saving ? chapter.id : null) }, [chapter.id, onDirty, buffer.dirty, saving])
  useEffect(() => {
    try {
      if (buffer.dirty) sessionStorage.setItem(storageKey, JSON.stringify({ revision: sourceRevision.current, value: buffer.value, baseValue: buffer.baseValue }))
      else {
        sourceRevision.current = revision
        sessionStorage.removeItem(storageKey)
      }
    } catch { /* session persistence is best effort */ }
  }, [buffer.baseValue, buffer.dirty, buffer.value, revision, storageKey])

  async function save(confirmOverwrite = false) {
    if (saving || readOnly) return
    if (buffer.conflict && !confirmOverwrite) {
      setOverwriteOpen(true)
      return
    }
    setSaving(true)
    try {
      const expectedUpdatedAt = buffer.revision.slice(chapter.id.length + 1)
      const result = await chaptersApi.edit(chapter.id, { ...buffer.value, expectedUpdatedAt })
      const nextRevision = `${chapter.id}:${result.updated_at}`
      buffer.acknowledge({ title: result.title, content: result.content }, nextRevision)
      sourceRevision.current = nextRevision
      toast.success('章节已保存')
      onSaved(result)
    } catch (error) { onError(error) } finally { setSaving(false) }
  }
  return <div className="editor-paper">
    <Input readOnly={readOnly} aria-label="章节标题" className="editor-title" value={buffer.value.title} onChange={(event) => buffer.setValue({ ...buffer.value, title: event.target.value })} placeholder={`第 ${chapter.number} 章标题`} />
    <textarea readOnly={readOnly} aria-label="章节正文" className="editor-body" value={buffer.value.content} onChange={(event) => buffer.setValue({ ...buffer.value, content: event.target.value })} placeholder="在这里写下这一章的正文……" spellCheck />
    <div className="editor-footer"><div className="flex items-center gap-3"><span>{chars.toLocaleString()} 字</span><span>·</span><span>{Math.max(1, Math.ceil(chars / 450))} 分钟阅读</span>{buffer.conflict && <Badge variant="outline" className="border-amber-500/50 text-amber-700">服务器版本已更新，当前编辑未覆盖</Badge>}</div><div className="flex items-center gap-2"><Button size="sm" variant="outline" onClick={buffer.reset} disabled={!buffer.dirty || saving}>撤销编辑</Button><Button size="sm" onClick={() => void save()} disabled={!buffer.dirty || saving || readOnly}><Save />{saving ? '保存中…' : '保存正文'}</Button></div></div>
    <AlertDialog open={overwriteOpen} onOpenChange={setOverwriteOpen}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>服务器版本已经更新</AlertDialogTitle><AlertDialogDescription>当前正文仍保留在本地草稿中。确认后会用这份草稿覆盖服务器上的新版本。</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>继续检查</AlertDialogCancel><AlertDialogAction disabled={saving} onClick={(event) => { event.preventDefault(); setOverwriteOpen(false); void save(true) }}>确认覆盖并保存</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
  </div>
}

function PublishDialog({ chapter, open, onOpenChange, onPublished, onError }: {
  chapter: Chapter; open: boolean; onOpenChange: (open: boolean) => void; onPublished: () => void; onError: (error: unknown) => void
}) {
  const { novel } = useWorkspace()
  const [platform, setPlatform] = useState('番茄小说')
  const [operator, setOperator] = useState('')
  const [externalUrl, setExternalUrl] = useState('')
  const [notes, setNotes] = useState('')
  const [saving, setSaving] = useState(false)
  async function submit() {
    if (!operator.trim()) return
    setSaving(true)
    try {
      await chaptersApi.publish(chapter, { platform, operator: operator.trim(), externalUrl: externalUrl.trim() || undefined, notes: notes.trim() || undefined, publishedAt: new Date().toISOString() })
      toast.success('人工发布记录已确认')
      onOpenChange(false)
      onPublished()
    } catch (error) { onError(error) } finally { setSaving(false) }
  }
  return <Dialog open={open} onOpenChange={onOpenChange}><DialogContent>
    <DialogHeader><DialogTitle>确认人工发布</DialogTitle><DialogDescription>服务端不会自动发布到平台。此操作会记录《{novel?.title}》第 {chapter.number} 章已由人工发布。</DialogDescription></DialogHeader>
    <label className="grid gap-1.5 text-sm">发布平台<Input value={platform} onChange={(event) => setPlatform(event.target.value)} /></label>
    <label className="grid gap-1.5 text-sm">操作人<Input value={operator} onChange={(event) => setOperator(event.target.value)} placeholder="填写实际操作人" /></label>
    <label className="grid gap-1.5 text-sm">发布链接（可选）<Input value={externalUrl} onChange={(event) => setExternalUrl(event.target.value)} /></label>
    <label className="grid gap-1.5 text-sm">备注（可选）<Input value={notes} onChange={(event) => setNotes(event.target.value)} /></label>
    <DialogFooter><Button variant="outline" onClick={() => onOpenChange(false)}>取消</Button><Button onClick={() => void submit()} disabled={saving || !operator.trim()}>{saving ? '提交中…' : '确认已人工发布'}</Button></DialogFooter>
  </DialogContent></Dialog>
}

function StageInspector({ chapter, onChapterUpdated }: { chapter: Chapter | null; onChapterUpdated: (chapter: Chapter) => void }) {
  const { novel, run, jobs, eventConnection, events, liveText, liveChapter, receivedChars, selectedNovelId, refresh, notifyError } = useWorkspace()
  const job = jobs.find((item) => item.status === 'RUNNING' || item.status === 'PENDING')
  const [tab, setTab] = useState('stages')
  const [timelineState, setTimelineState] = useState<{ key: string; events: NovelEvent[] }>({ key: '', events: [] })
  const [replaying, setReplaying] = useState(false)
  const [replayOutput, setReplayOutput] = useState<{ full: string; shown: number } | null>(null)
  const [replayIndex, setReplayIndex] = useState(0)
  const replayChapter = chapter?.number ?? run?.chapter_number ?? null
  const timelineKey = selectedNovelId && replayChapter ? `${selectedNovelId}:${replayChapter}` : ''
  const timeline = timelineState.key === timelineKey ? timelineState.events : []
  useEffect(() => {
    if (!selectedNovelId || !replayChapter) return
    let active = true
    void novelsApi.timeline(selectedNovelId, replayChapter).then((result) => { if (active) setTimelineState({ key: `${selectedNovelId}:${replayChapter}`, events: result.events as NovelEvent[] }) }).catch(() => { if (active) setTimelineState({ key: `${selectedNovelId}:${replayChapter}`, events: [] }) })
    return () => { active = false }
  }, [selectedNovelId, replayChapter])
  const runStages = run?.stages ?? []
  const detailByStage = new Map((run?.stagesDetail ?? []).map((stage) => [stage.stage, stage]))
  const chapterEvents = events.filter((event) => !replayChapter || Number(event.payload?.chapter) === replayChapter)
  const replayIds = new Set(timeline.map((event) => event.id))
  const sourceEvents = [...timeline, ...chapterEvents.filter((event) => !replayIds.has(event.id))].sort((a, b) => a.id - b.id)
  const reviewIssues = chapter?.review?.blockingIssues?.length
    ? chapter.review.blockingIssues
    : chapter?.review?.issues ?? []
  async function replay() {
    const deltaText = sourceEvents.filter((event) => event.type === 'llm.delta').map((event) => String(event.payload?.text ?? '')).join('')
    const fullText = deltaText || String(sourceEvents.find((event) => event.type === 'llm.text')?.payload?.text ?? '')
    setReplayOutput(fullText ? { full: fullText, shown: 0 } : null)
    setReplayIndex(0)
    setReplaying(true)
    if (!fullText) {
      setReplayIndex(sourceEvents.length)
      await new Promise((resolve) => setTimeout(resolve, Math.min(1800, sourceEvents.length * 45)))
      setReplaying(false)
      toast.success(`已回放 ${sourceEvents.length} 条服务端事件`)
    }
  }
  const replayFullText = replayOutput?.full
  useEffect(() => {
    if (!replaying || !replayFullText) return
    const timer = setInterval(() => {
      setReplayOutput((current) => {
        if (!current) return null
        const shown = Math.min(current.full.length, current.shown + 10)
        if (shown >= current.full.length) {
          clearInterval(timer)
          setReplaying(false)
          toast.success(`已回放 ${sourceEvents.length} 条事件，正文 ${current.full.length.toLocaleString()} 字`)
        }
        return { ...current, shown }
      })
      setReplayIndex((current) => Math.min(sourceEvents.length, current + Math.max(1, Math.ceil(sourceEvents.length / 100))))
    }, 24)
    return () => clearInterval(timer)
  }, [replaying, replayFullText, sourceEvents.length])
  return <div className="inspector">
    <div className="inspector-section"><div className="flex items-center justify-between"><div><div className="section-label">Agent 实时工作流</div><div className="mt-1 text-xs text-muted-foreground">{run ? `第 ${run.chapter_number} 章 · ${run.status}` : '当前没有 Agent 运行记录'}</div></div><Badge variant={run?.status === 'RUNNING' ? 'default' : 'outline'}>{run?.status ?? '空闲'}</Badge></div>
      <div className="mt-3 flex items-center gap-2 text-xs text-muted-foreground"><span className={`size-1.5 rounded-full ${eventConnection === 'connected' ? 'bg-emerald-600' : eventConnection === 'unauthorized' ? 'bg-destructive' : 'bg-amber-500'}`} />事件流：{eventConnection}{job ? ` · 任务 ${job.status}` : ''}</div>
    </div>
    <Tabs value={tab} onValueChange={setTab}>
      <div className="px-3 pt-3"><TabsList className="w-full"><TabsTrigger value="stages" className="flex-1">阶段</TabsTrigger><TabsTrigger value="events" className="flex-1">事件</TabsTrigger></TabsList></div>
      <TabsContent value="stages" className="mt-0">
        {chapter?.review && Object.keys(chapter.review).length > 0 && <div className="inspector-section"><div className="flex items-center justify-between"><span className="section-label">最近审查结果</span><Badge variant={chapter.review.passed ? 'default' : 'destructive'}>{chapter.review.passed ? '通过' : '未通过'}</Badge></div>{reviewIssues.length > 0 && <ul className="mt-2 grid gap-3 pl-4 text-xs leading-5 text-muted-foreground">{reviewIssues.map((issue, index) => <li key={`${issue}-${index}`}><span className="break-words">{issue}</span>{chapter && novel && <ForeshadowingRepairActions chapter={chapter} novel={novel} issue={issue} onUpdated={(result) => { onChapterUpdated(result.chapter); void refresh({ quiet: true }) }} onError={notifyError} />}</li>)}</ul>}</div>}
        <div className="inspector-section">{runStages.length ? runStages.map((stage) => { const detail = detailByStage.get(stage); return <div key={stage} className="stage-row"><StageDot state={detail?.state} /><span>{stageNames[stage]}</span><span className="text-muted-foreground">{stageStates[detail?.state ?? 'PENDING']}</span></div> }) : <p className="text-xs leading-6 text-muted-foreground">阶段数据会在 Agent 创建运行记录后显示。</p>}
          {run?.target_words ? <div className="mt-3"><div className="mb-1.5 flex justify-between text-[11px] text-muted-foreground"><span>目标字数</span><span>{run.target_words.toLocaleString()}</span></div><Progress value={Math.min(100, (receivedChars / run.target_words) * 100)} /></div> : null}
        </div>
        <div className="inspector-section"><div className="flex items-center justify-between"><span className="section-label">{replaying ? `事件回放 · ${replayIndex}/${sourceEvents.length}` : '输出预览'}</span>{(liveChapter || replayChapter) && <Badge variant="outline">第 {liveChapter ?? replayChapter} 章</Badge>}</div>{replayOutput ? <p className="mt-3 max-h-48 overflow-auto whitespace-pre-wrap font-serif text-xs leading-6 text-foreground/80">{replayOutput.full.slice(0, replayOutput.shown)}{replayOutput.shown < replayOutput.full.length ? <span className="animate-pulse">▍</span> : null}</p> : liveText ? <p className="mt-3 max-h-48 overflow-auto whitespace-pre-wrap font-serif text-xs leading-6 text-foreground/80">{liveText.full.slice(0, liveText.shown)}{liveText.shown < liveText.full.length ? <span className="animate-pulse">▍</span> : null}</p> : <div className="mt-2 text-xs leading-6 text-muted-foreground">正在生成时，此处显示逐字输出预览。</div>}</div>
      </TabsContent>
      <TabsContent value="events" className="mt-0"><div className="inspector-section"><div className="flex items-center justify-between"><span className="section-label">服务端事件时间线</span><Button variant="ghost" size="icon-sm" title="回放本章事件" onClick={() => void replay()} disabled={replaying || !sourceEvents.length}>{replaying ? <LoaderCircle className="animate-spin" /> : <Play />}</Button></div>
        {!sourceEvents.length ? <p className="mt-3 text-xs leading-6 text-muted-foreground">此章节暂无可回放事件。</p> : <div className="event-list">{[...sourceEvents].reverse().slice(0, 30).map((event, index) => <div className="event-item" key={`${event.id}-${index}`}><span className="event-dot" /><span><b className="text-foreground">{event.type}</b><br />{String(event.payload?.stage ?? event.payload?.text ?? event.payload?.status ?? '').slice(0, 120)}<br /><time>{event.created_at ? new Date(event.created_at).toLocaleTimeString() : `事件 ${event.id}`}</time></span></div>)}</div>}
      </div></TabsContent>
    </Tabs>
  </div>
}

export function WriterPage() {
  const { novel, chapters, selectedChapterId, selectChapter, run, jobs, refresh, notifyError, loading } = useWorkspace()
  const novelId = novel?.id ?? null
  const [chapterState, setChapterState] = useState<{ id: string | null; value: Chapter | null }>({ id: null, value: null })
  const [query, setQuery] = useState('')
  const search = query.trim()
  const [focus, setFocus] = useState(false)
  const [inspectorOpen, setInspectorOpen] = useState(true)
  const [dirtyChapter, setDirtyChapter] = useState<string | null>(null)
  const [smallScreen, setSmallScreen] = useState(() => window.matchMedia('(max-width: 1180px)').matches)
  const [autoExportTxt, setAutoExportTxt] = useState(false)
  useEffect(() => {
    const media = window.matchMedia('(max-width: 1180px)')
    const change = () => setSmallScreen(media.matches)
    media.addEventListener('change', change)
    return () => media.removeEventListener('change', change)
  }, [])
  const [busy, setBusy] = useState(false)
  const [targetWords, setTargetWords] = useState('3000')
  const [stages, setStages] = useState<StageName[]>(['outline', 'chapter', 'polish'])
  const [chapterSheetOpen, setChapterSheetOpen] = useState(false)
  const [reloadVersion, setReloadVersion] = useState(0)
  const [serverSearch, setServerSearch] = useState<{ novelId: string; query: string; chapters: ChapterSummary[] } | null>(null)
  const activeJob = jobs.find((item) => item.status === 'RUNNING' || item.status === 'PENDING')
  const chapter = chapterState.id === selectedChapterId && chapterState.value?.novel_id === novelId ? chapterState.value : null
  const editing = Boolean(chapter && dirtyChapter === chapter.id)
  const generating = Boolean(chapter && activeJob?.chapter_number === chapter.number)
  const visibleChapters = useMemo(() => {
    if (!search) return chapters
    if (serverSearch?.novelId === novelId && serverSearch?.query === search) return serverSearch.chapters
    return chapters.filter((item) => `${item.title} ${item.number}`.toLowerCase().includes(search.toLowerCase()))
  }, [chapters, search, serverSearch, novelId])
  const selectedSummaryRevision = chapters.find((item) => item.id === selectedChapterId)?.updated_at
  const serverStatus = chapter ? statusNames[chapter.status] ?? chapter.status : ''

  useEffect(() => {
    let active = true
    if (!selectedChapterId || !novelId) return
    const controller = new AbortController()
    void chaptersApi.get(selectedChapterId, controller.signal).then((value) => {
      if (active && value.id === selectedChapterId && value.novel_id === novelId) {
        setChapterState((previous) => previous.id === value.id && previous.value && previous.value.updated_at > value.updated_at
          ? previous : { id: value.id, value })
      }
    }).catch((error) => { if (active) notifyError(error) })
    return () => { active = false; controller.abort() }
  }, [novelId, selectedChapterId, selectedSummaryRevision, reloadVersion, notifyError])

  useEffect(() => {
    if (!novelId || !search) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void novelsApi.chapters(novelId, { light: true, limit: 500, query: search }, controller.signal)
        .then((result) => { if (!controller.signal.aborted) setServerSearch({ novelId, query: search, chapters: result }) })
        .catch((error) => { if (!controller.signal.aborted) notifyError(error) })
    }, 220)
    return () => { clearTimeout(timer); controller.abort() }
  }, [novelId, search, notifyError])

  async function runAction(action: () => Promise<unknown>, message: string) {
    setBusy(true)
    try { await action(); toast.success(message); await refresh({ quiet: true }); setReloadVersion((value) => value + 1) }
    catch (error) { notifyError(error) } finally { setBusy(false) }
  }
  const wordGoal = Number(targetWords)
  const config = { stages, autoExportTxt, ...(wordGoal > 0 ? { targetWords: wordGoal } : {}) }
  async function generateNext() {
    if (!novel) return
    await runAction(() => novelsApi.generate(novel.id, config), '已提交章节生成任务')
  }
  async function continueWriting() {
    if (!novel) return
    await runAction(() => novelsApi.continue(novel.id, config), '已继续创作下一章')
  }
  async function cancelJob() {
    if (!activeJob) return
    await runAction(() => chaptersApi.cancelJob(activeJob.id), '已请求取消任务')
  }
  if (!novel) return <div className="empty-state"><div className="empty-state-inner"><BookOpen className="size-8" /><h2>选择或创建一个小说项目</h2><p>创建小说后，章节目录、编辑器和 Agent 工作流会在这里就绪。</p></div></div>
  if (loading && !chapters.length) return <div className="writer"><div className="chapter-rail p-4"><div className="skeleton-block mb-3 w-1/2" /><div className="skeleton-block mb-2 w-full" /><div className="skeleton-block mb-2 w-4/5" /><div className="skeleton-block mb-2 w-3/4" /></div><div className="editor-paper"><div className="skeleton-block mb-6 h-8 w-1/2" /><div className="grid gap-4">{Array.from({ length: 9 }, (_, index) => <div key={index} className="skeleton-block" style={{ width: `${100 - (index % 3) * 9}%` }} />)}</div></div></div>

  const rail = <ChapterRail chapters={visibleChapters} selectedId={selectedChapterId} onSelect={(id) => { selectChapter(id); setChapterSheetOpen(false) }} search={query} setSearch={setQuery} onGenerate={() => void generateNext()} busy={busy || Boolean(activeJob) || novel.paused || editing} />
  const inspector = <StageInspector key={chapter?.id ?? novel.id} chapter={chapter} onChapterUpdated={(updated) => {
    setChapterState((previous) => previous.id === updated.id ? { id: updated.id, value: updated } : previous)
  }} />
  return <div className={`writer ${focus ? 'focus-mode' : ''} ${!inspectorOpen ? 'inspector-hidden' : ''}`}>
    <aside className="chapter-rail">{rail}</aside>
    <main className="writer-main">
      <div className="writer-toolbar">
        <div className="writer-toolbar-left">
          <Sheet open={chapterSheetOpen} onOpenChange={setChapterSheetOpen}><SheetTrigger asChild><Button className="responsive-chapter-trigger" variant="outline" size="sm"><BookOpen className="size-4" />章节</Button></SheetTrigger><SheetContent side="left" className="p-0"><SheetHeader className="px-4 pt-5"><SheetTitle>章节目录</SheetTitle><SheetDescription className="sr-only">搜索章节并载入正文</SheetDescription></SheetHeader><div className="chapter-rail min-h-0 flex-1">{rail}</div></SheetContent></Sheet>
          <Badge variant="outline">{chapter ? `第 ${chapter.number} 章 · ${serverStatus}` : '选择一个章节'}</Badge>
          {chapter && chapter.content.length > 0 && <span className="text-[11px] text-muted-foreground">{chapter.content.length.toLocaleString()} 字</span>}
        </div>
        <div className="writer-toolbar-actions">
          <TooltipProvider><Tooltip><TooltipTrigger asChild><Button variant={focus ? 'secondary' : 'ghost'} size="icon-sm" aria-label={focus ? '退出专注模式' : '专注模式'} onClick={() => setFocus((value) => !value)}>{focus ? <EyeOff /> : <Focus />}</Button></TooltipTrigger><TooltipContent>专注模式</TooltipContent></Tooltip>
          {smallScreen || focus ? <Sheet>
            <SheetTrigger asChild><Button variant="outline" size="sm" aria-label="查看审查与工作流"><PanelRightOpen />审查详情</Button></SheetTrigger>
            <SheetContent side="right" className="w-[min(92vw,390px)] gap-0 p-0">
              <SheetHeader><SheetTitle>审查与工作流</SheetTitle><SheetDescription className="sr-only">查看审查意见、伏笔处理和任务事件</SheetDescription></SheetHeader>
              {inspector}
            </SheetContent>
          </Sheet> : <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={inspectorOpen ? '收起工作流面板' : '展开工作流面板'} onClick={() => setInspectorOpen((value) => !value)}>{inspectorOpen ? <PanelRightClose /> : <PanelRightOpen />}</Button></TooltipTrigger><TooltipContent>工作流侧栏</TooltipContent></Tooltip>}</TooltipProvider>
          <Select value={stages.length ? stages.join(',') : 'compose'} onValueChange={(value) => setStages(value === 'compose' ? [] : value.split(',') as StageName[])}><SelectTrigger aria-label="Agent 阶段配置" className="h-8 w-[168px] shrink-0 text-xs"><SelectValue placeholder="Agent 阶段配置" /></SelectTrigger><SelectContent><SelectItem value="compose">单次合成</SelectItem><SelectItem value="chapter">单阶段 · 正文</SelectItem><SelectItem value="outline,chapter">大纲 → 正文</SelectItem><SelectItem value="outline,chapter,polish">大纲 · 正文 · 润色</SelectItem></SelectContent></Select>
          <Input aria-label="目标字数" className="h-8 w-[86px] text-xs" type="number" min="0" step="500" value={targetWords} onChange={(event) => setTargetWords(event.target.value)} title="目标字数" />
          <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={autoExportTxt} onChange={(event) => setAutoExportTxt(event.target.checked)} />自动生成预览</label>
          {activeJob ? <Button size="sm" variant="destructive" disabled={busy} onClick={() => void cancelJob()}><Square />取消任务</Button> : <Button size="sm" disabled={busy || !novel || novel.paused || editing} title={novel.paused ? '小说已暂停，请点击继续写作' : undefined} onClick={() => void generateNext()}><Sparkles />生成下一章</Button>}
          {novel.paused ? <Button size="sm" variant="outline" disabled={busy} onClick={() => void continueWriting()}><Play />继续写作</Button> : <Button size="sm" variant="outline" disabled={busy} onClick={() => void runAction(() => novelsApi.pause(novel.id), '写作已暂停')}><Square />暂停</Button>}
        </div>
      </div>
      {chapter ? <ScrollArea className="editor-scroll"><ChapterEditor key={chapter.id} chapter={chapter} locked={generating} onDirty={setDirtyChapter} onSaved={(saved) => {
        setChapterState((prev) => prev.id === saved.id && prev.value?.updated_at === chapter.updated_at
          ? { id: saved.id, value: saved } : prev)
        void refresh({ quiet: true })
        setReloadVersion((value) => value + 1)
      }} onError={notifyError} /></ScrollArea> : <div className="empty-state flex-1"><div className="empty-state-inner"><BookOpen className="size-8" /><h2>{chapters.length ? '选择章节开始编辑' : '开始创作第一章'}</h2><p>{chapters.length ? '编辑器会按需读取完整正文。保存后的人工修改会保留为新的章节版本。' : '生成任务将进入现有 Python Worker；真实阶段与输出会通过 SSE 显示。'}</p>{!chapters.length && <Button onClick={() => void generateNext()} disabled={busy || novel.paused}><Sparkles />生成第一章</Button>}</div></div>}
      {chapter && <>
        <div className="sr-only" aria-live="polite">{chapter.status}</div>
        <ActionDialogs key={chapter.id + chapter.updated_at} blocked={editing || generating} chapter={chapter} refresh={() => { void refresh({ quiet: true }); setReloadVersion((value) => value + 1) }} />
        <div className="sr-only">{run?.status ?? ''}</div>
      </>}
    </main>
    {!smallScreen && !focus && inspectorOpen && inspector}

  </div>
}

function ActionDialogs({ chapter, blocked, refresh }: {
  chapter: Chapter; blocked: boolean; refresh: () => void
}) {
  const { notifyError } = useWorkspace()
  const [action, setAction] = useState<'rewrite' | null>(null)
  const [publishOpen, setPublishOpen] = useState(false)
  const current = Boolean(chapter.review?.passed && !chapter.review.blockingIssues?.length)
  const frozen = ['PUBLISHED_MANUALLY', 'CANCELLED'].includes(chapter.status)
  const canApprove = current && chapter.status === 'WAITING_APPROVAL'
  const canExport = current && ['DRAFT_READY', 'EXPORTED'].includes(chapter.status)
  const [busy, setBusy] = useState(false)
  async function act(operation: () => Promise<unknown>, message: string) {
    if (busy || blocked || frozen) return
    setBusy(true)
    try {
      const result = await operation()
      const resultData = result && typeof result === 'object' ? result as { path?: string; passed?: boolean; blockingIssues?: string[]; issues?: string[] } : {}
      if (typeof resultData.passed === 'boolean') toast[resultData.passed ? 'success' : 'warning'](resultData.passed ? '审查通过' : `审查未通过：${resultData.blockingIssues?.length ?? resultData.issues?.length ?? 0} 项问题`)
      else toast.success(resultData.path ? `${message}：${resultData.path}` : message)
      refresh()
    } catch (error) { notifyError(error) } finally { setBusy(false) }
  }
  const rewriteBlocked = frozen || chapter.status === 'EXPORTED'
  const rewriteReason = rewriteBlocked ? `当前状态「${statusNames[chapter.status]}」禁止覆盖重写` : ''
  return <>
    <div aria-label={blocked ? "请先保存正文或等待生成完成" : "章节操作"} role="group" className="chapter-actions">
      <Button size="sm" variant="outline" disabled={blocked || busy || frozen || !chapter.content.trim()} title={!chapter.content.trim() ? '章节正文为空，无法审查' : undefined} onClick={() => void act(() => chaptersApi.review(chapter), '审查完成')}><WandSparkles />人工审查</Button>
      <TooltipProvider><Tooltip><TooltipTrigger asChild><span><Button size="sm" variant="outline" disabled={blocked || busy || !canApprove} onClick={() => void act(() => chaptersApi.approve(chapter), '章节已批准')}><Check />批准</Button></span></TooltipTrigger>{!canApprove && <TooltipContent>需通过最新审查后才能批准</TooltipContent>}</Tooltip></TooltipProvider>
      <TooltipProvider><Tooltip><TooltipTrigger asChild><span><Button size="sm" variant="outline" disabled={blocked || busy || !canExport} title={!canExport ? (!chapter.review?.passed ? '需先通过人工审查' : `当前状态「${statusNames[chapter.status]}」不允许导出`) : undefined} onClick={() => void act(() => chaptersApi.export(chapter, 'txt'), '已请求下载 TXT 文件')}><ArrowDownToLine />导出</Button></span></TooltipTrigger>{!canExport && <TooltipContent>请先保存、审查并批准当前稿件</TooltipContent>}</Tooltip></TooltipProvider>
      <TooltipProvider><Tooltip><TooltipTrigger asChild><span><Button size="sm" disabled={blocked || busy || chapter.status !== 'EXPORTED'} title={chapter.status !== 'EXPORTED' ? '需先批准并导出章节，发布由人工完成' : undefined} onClick={() => setPublishOpen(true)}><Send />发布确认</Button></span></TooltipTrigger>{chapter.status !== 'EXPORTED' && <TooltipContent>需先批准并导出章节，发布由人工完成</TooltipContent>}</Tooltip></TooltipProvider>
      <Select onValueChange={(value) => { if (canExport) void act(() => chaptersApi.export(chapter, value as 'md' | 'json' | 'docx'), `已请求下载 ${value.toUpperCase()} 文件`) }} disabled={blocked || busy || !canExport}><SelectTrigger aria-label="其他导出格式" className="h-8 w-[110px] text-xs"><SelectValue placeholder="更多格式" /></SelectTrigger><SelectContent><SelectItem value="md">Markdown</SelectItem><SelectItem value="json">JSON</SelectItem><SelectItem value="docx">DOCX</SelectItem></SelectContent></Select>
      <TooltipProvider><Tooltip><TooltipTrigger asChild><span><Button size="icon-sm" variant="ghost" disabled={blocked || busy || rewriteBlocked} aria-label="覆盖重写章节" onClick={() => setAction('rewrite')}><RotateCcw /></Button></span></TooltipTrigger>{rewriteReason && <TooltipContent>{rewriteReason}</TooltipContent>}</Tooltip></TooltipProvider>
    </div>
    <AlertDialog open={action === 'rewrite'} onOpenChange={(open) => { if (!open) setAction(null) }}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>覆盖重写第 {chapter.number} 章？</AlertDialogTitle><AlertDialogDescription>生成期间保留原正文。新稿写入后，可从版本历史中查看和恢复旧稿。</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>保留当前章节</AlertDialogCancel><AlertDialogAction disabled={busy} onClick={(event) => { event.preventDefault(); void act(() => chaptersApi.rewrite(chapter), '已提交覆盖重写任务').then(() => setAction(null)) }}>确认覆盖重写</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
    <PublishDialog chapter={chapter} open={publishOpen} onOpenChange={setPublishOpen} onPublished={refresh} onError={notifyError} />
  </>
}
