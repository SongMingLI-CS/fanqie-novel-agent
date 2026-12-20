import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, ArrowLeftRight, FileClock, RefreshCw, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { chaptersApi } from '@/api/novels'
import { diffLines } from '@/lib/diff'
import { useWorkspace } from '@/state/WorkspaceContext'
import type { DraftVersion } from '@/types/api'

export function HistoryPage() {
  const { selectedChapterId } = useWorkspace()
  return <ChapterHistory key={selectedChapterId ?? 'none'} />
}

function ChapterHistory() {
  const { novel, chapters, selectedChapterId, selectChapter, notifyError, refresh } = useWorkspace()
  const [versions, setVersions] = useState<DraftVersion[]>([])
  const [loading, setLoading] = useState(Boolean(selectedChapterId))
  const [compare, setCompare] = useState<string[]>([])
  const [rollbackVersion, setRollbackVersion] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const chapter = chapters.find((item) => item.id === selectedChapterId) ?? null
  const selectedVersions = useMemo(() => compare.map((id) => versions.find((version) => version.id === id)).filter((item): item is DraftVersion => Boolean(item)), [compare, versions])
  const difference = useMemo(() => selectedVersions.length === 2 ? diffLines(selectedVersions[0].content, selectedVersions[1].content) : [], [selectedVersions])

  useEffect(() => {
    if (!selectedChapterId) return
    let active = true
    void chaptersApi.history(selectedChapterId).then((value) => { if (active) { setVersions(value); setCompare(value.slice(-2).map((item) => item.id)) } }).catch((error) => { if (active) notifyError(error) }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [selectedChapterId, notifyError])

  async function rollback() {
    if (!chapter || !selectedChapterId || rollbackVersion === null) return
    setBusy(true)
    try {
      await chaptersApi.rollback(chapter, rollbackVersion)
      toast.success(`已恢复到 v${rollbackVersion}，并创建新的当前版本`)
      setRollbackVersion(null)
      setVersions(await chaptersApi.history(selectedChapterId))
      await refresh({ quiet: true })
    } catch (error) { notifyError(error) } finally { setBusy(false) }
  }
  function toggleCompare(id: string) {
    setCompare((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current.slice(-1), id])
  }

  if (!novel) return <div className="page-pad"><div className="empty-state"><div className="empty-state-inner"><FileClock className="size-8" /><h2>选择小说项目</h2><p>选择章节后可查看正文版本、差异和回滚操作。</p></div></div></div>
  return <div className="page-pad">
    <div className="page-head"><div><h1 className="page-title">版本历史</h1><p className="page-subtitle">查看章节正文变更，比较两个版本或恢复历史草稿。</p></div><div className="flex gap-2"><Select value={selectedChapterId ?? ''} onValueChange={selectChapter}><SelectTrigger className="w-56"><SelectValue placeholder="选择章节" /></SelectTrigger><SelectContent>{chapters.map((item) => <SelectItem key={item.id} value={item.id}>第 {item.number} 章 · {item.title || '未命名'}</SelectItem>)}</SelectContent></Select><Button variant="outline" disabled={!selectedChapterId} onClick={() => { if (selectedChapterId) void chaptersApi.history(selectedChapterId).then(setVersions).catch(notifyError) }}><RefreshCw />刷新</Button></div></div>
    {!chapter ? <div className="empty-state"><div className="empty-state-inner"><FileClock className="size-8" /><h2>尚未选择章节</h2><p>请选择需要检查的章节；章节正文及历史版本都会从本地服务读取。</p></div></div> : <div className="grid gap-4">
      <Card><CardHeader className="flex-row items-center justify-between"><CardTitle className="text-sm">第 {chapter.number} 章 · {chapter.title || '未命名章节'}</CardTitle><Badge variant="outline">{loading ? '读取中…' : `${versions.length} 个版本`}</Badge></CardHeader><CardContent className="pt-0">
        {versions.length ? <div className="version-list">{[...versions].reverse().map((version, index) => <div key={version.id} className="version-row"><div><Badge variant={index === 0 ? 'default' : 'outline'}>v{version.version}{index === 0 ? ' · 最新' : ''}</Badge></div><div className="min-w-0"><div className="truncate text-sm font-medium">{version.title || '未命名章节'}</div><div className="mt-1 text-xs text-muted-foreground">{new Date(version.createdAt).toLocaleString()} · {version.content.length.toLocaleString()} 字{version.passed === true ? ' · 审查通过' : version.passed === false ? ' · 未通过审查' : ''}</div></div><div className="flex items-center gap-2"><label className="flex items-center gap-1 text-xs text-muted-foreground"><input type="checkbox" checked={compare.includes(version.id)} onChange={() => toggleCompare(version.id)} />比较</label><Button size="sm" variant="outline" disabled={version.version === versions.at(-1)?.version} onClick={() => setRollbackVersion(version.version)}><RotateCcw />恢复</Button></div></div>)}</div> : <div className="py-8 text-center text-sm text-muted-foreground">服务端尚未保存此章节的历史版本。</div>}
      </CardContent></Card>
      {selectedVersions.length === 2 && <Card><CardHeader className="flex-row items-center justify-between"><CardTitle className="flex items-center gap-2 text-sm"><ArrowLeftRight className="size-4" />版本内容比较</CardTitle><span className="text-xs text-muted-foreground">v{selectedVersions[0].version} 与 v{selectedVersions[1].version} · {difference.filter((line) => line.kind !== 'same').length} 处行变更</span></CardHeader><CardContent className="pt-0"><div className="diff-header"><span>v{selectedVersions[0].version} · {selectedVersions[0].title}</span><span>v{selectedVersions[1].version} · {selectedVersions[1].title}</span></div><ScrollArea className="max-h-[60vh] rounded-md border"><div className="diff-table">{difference.map((line, index) => <div className={`diff-row diff-${line.kind}`} key={`${line.kind}-${index}`}><div className="diff-cell">{line.oldText || ' '}</div><div className="diff-cell">{line.newText || ' '}</div></div>)}</div></ScrollArea><div className="mt-3 flex gap-4 text-xs text-muted-foreground"><span><i className="diff-key removed" />删除</span><span><i className="diff-key added" />新增</span><span><i className="diff-key changed" />修改</span></div></CardContent></Card>}
    </div>}
    <AlertDialog open={rollbackVersion !== null} onOpenChange={(open) => { if (!open) setRollbackVersion(null) }}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle className="flex items-center gap-2"><AlertTriangle className="size-4 text-amber-600" />恢复到 v{rollbackVersion}？</AlertDialogTitle><AlertDialogDescription>服务端将把该版本恢复为当前正文，并创建新的历史版本。现有版本记录会保留。</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction disabled={busy} onClick={(event) => { event.preventDefault(); void rollback() }}>{busy ? '恢复中…' : '确认恢复'}</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
  </div>
}
