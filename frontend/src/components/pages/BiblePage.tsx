import { useMemo, useState } from 'react'
import { AlertCircle, Braces, Check, Plus, Save, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { novelsApi } from '@/api/novels'
import { useDraftBuffer } from '@/hooks/useDraftBuffer'
import { useWorkspace } from '@/state/WorkspaceContext'

function toText(value: unknown) { return typeof value === 'string' ? value : JSON.stringify(value, null, 2) }
function parseField(input: string, previous: unknown): { valid: boolean; value: unknown } {
  if (typeof previous === 'string') return { valid: true, value: input }
  try { return { valid: true, value: JSON.parse(input) as unknown } } catch { return { valid: false, value: previous } }
}

function BibleEditor({ novelId, remoteBible, version }: { novelId: string; remoteBible: Record<string, unknown>; version: number }) {
  const { notifyError, refresh } = useWorkspace()
  const draft = useDraftBuffer(remoteBible, `${novelId}:${version}`)
  const [tab, setTab] = useState('fields')
  const [localJson, setJsonText] = useState<string | null>(null)
  const [fieldDrafts, setFieldDrafts] = useState<Record<string, string>>({})
  const [newKey, setNewKey] = useState('')
  const [dirtyDialog, setDirtyDialog] = useState(false)
  const [saving, setSaving] = useState(false)
  const data = draft.value
  const jsonText = draft.dirty && localJson !== null ? localJson : JSON.stringify(data, null, 2)
  const validation = useMemo(() => {
    if (tab !== 'json') return ''
    try {
      const value: unknown = JSON.parse(jsonText)
      if (!value || typeof value !== 'object' || Array.isArray(value)) return 'Story Bible 的根节点必须是 JSON 对象。'
      return ''
    } catch (error) { return `JSON 语法错误：${error instanceof Error ? error.message : String(error)}` }
  }, [jsonText, tab])
  const hasInvalidFields = Object.keys(fieldDrafts).length > 0
  const dirty = draft.dirty || hasInvalidFields || Boolean(validation)

  function changeField(key: string, input: string) {
    const parsed = parseField(input, data[key])
    if (!parsed.valid) {
      setFieldDrafts((current) => ({ ...current, [key]: input }))
      // Mark malformed intermediate input as a local edit without changing
      // the last valid value or its JSON type.
      draft.markDirty()
      return
    }
    setFieldDrafts((current) => {
      const next = { ...current }
      delete next[key]
      return next
    })
    draft.setValue({ ...data, [key]: parsed.value })
  }
  function removeField(key: string) {
    const next = { ...data }; delete next[key]; draft.setValue(next)
    setFieldDrafts((old) => {
      const fields = { ...old }
      delete fields[key]
      return fields
    })
  }
  function addField() {
    const key = newKey.trim()
    if (!key || Object.hasOwn(data, key)) return
    draft.setValue({ ...data, [key]: '' }); setNewKey('')
  }
  async function save() {
    if (hasInvalidFields || draft.conflict || saving) return
    let next = data
    if (tab === 'json') {
      try {
        const parsed: unknown = JSON.parse(jsonText)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('根节点必须是 JSON 对象')
        next = parsed as Record<string, unknown>
      } catch (error) { notifyError(error); return }
    }
    setSaving(true)
    try {
      const expectedVersion = Number(draft.revision.slice(novelId.length + 1))
      const result = await novelsApi.updateBible(novelId, next, expectedVersion)
      draft.acknowledge(result.novel.story_bible, `${novelId}:${result.version}`)
      toast.success(`Story Bible 已保存为 v${result.version}`)
      await refresh({ quiet: true })
    } catch (error) { notifyError(error) } finally { setSaving(false) }
  }
  function reset() {
    draft.reset()
    setFieldDrafts({})
    setJsonText(null)
  }

  function changeJson(input: string) {
    setJsonText(input)
    try {
      const parsed: unknown = JSON.parse(input)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        draft.setValue(parsed as Record<string, unknown>)
        return
      }
    } catch { /* keep the raw invalid text visible while protecting the draft */ }
    draft.markDirty()
  }

  function changeTab(value: string) {
    if (tab === 'json' && validation) return
    if (tab === 'fields' && hasInvalidFields) return
    if (value === 'json') setJsonText(JSON.stringify(data, null, 2))
    if (value === 'fields' && tab === 'json') {
      try { draft.setValue(JSON.parse(jsonText) as Record<string, unknown>) } catch { /* guarded above */ }
    }
    setTab(value)
  }

  return <>
    <div className="page-head"><div><h1 className="page-title">Story Bible</h1><p className="page-subtitle">为 Agent 提供稳定的世界观、人物和剧情约束。</p></div><div className="flex items-center gap-2"><Badge variant="outline">版本 v{version}</Badge><Button variant="outline" onClick={() => dirty ? setDirtyDialog(true) : reset()} disabled={!dirty || saving}><Trash2 />放弃修改</Button><Button onClick={() => void save()} disabled={!dirty || draft.conflict || saving || Boolean(validation) || hasInvalidFields}><Save />{saving ? '保存中…' : '保存版本'}</Button></div></div>
    {draft.conflict && <div className="error-banner mb-4"><AlertCircle className="size-4" /><div><strong>服务端版本已变化</strong><div className="mt-1 text-sm">已保留本地编辑。请先复制需要保留的文字，再放弃修改、载入新版本并合并。</div></div></div>}
    <Card><CardHeader className="pb-2"><CardTitle className="flex items-center gap-2 text-sm"><Braces className="size-4" />结构化资料编辑</CardTitle></CardHeader><CardContent>
      <Tabs value={tab} onValueChange={changeTab}>
        <div className="flex flex-wrap items-center justify-between gap-3"><TabsList><TabsTrigger value="fields">字段表单</TabsTrigger><TabsTrigger value="json">JSON</TabsTrigger></TabsList><span className="text-xs text-muted-foreground">{Object.keys(data).length} 个顶层字段{dirty ? ' · 有未保存修改' : ''}</span></div>
        <TabsContent value="fields" className="mt-5"><div className="bible-fields">{Object.entries(data).map(([key, value]) => <div className="bible-field" key={key}><div className="flex items-center justify-between gap-2"><label className="text-xs font-medium" htmlFor={`bible-${key}`}>{key}</label><Button size="icon-sm" variant="ghost" aria-label={`删除字段 ${key}`} onClick={() => removeField(key)}><Trash2 /></Button></div><Textarea id={`bible-${key}`} className={typeof value === 'object' ? 'font-mono text-xs' : ''} rows={typeof value === 'object' ? 5 : 2} value={fieldDrafts[key] ?? toText(value)} onChange={(event) => changeField(key, event.target.value)} />{fieldDrafts[key] !== undefined && <p className="text-xs text-destructive">请输入有效 JSON；修正前不会覆盖该字段。</p>}</div>)}
          <div className="flex flex-wrap items-center gap-2 border-t pt-4"><Input value={newKey} onChange={(event) => setNewKey(event.target.value)} className="max-w-xs" placeholder="新增字段名，如 characters" onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addField() } }} /><Button variant="outline" onClick={addField} disabled={!newKey.trim() || Object.hasOwn(data, newKey.trim())}><Plus />添加字段</Button></div>
        </div></TabsContent>
        <TabsContent value="json" className="mt-5"><Textarea aria-label="Story Bible JSON" value={jsonText} onChange={(event) => changeJson(event.target.value)} className="json-editor" spellCheck={false} />{validation && <p className="mt-2 text-xs text-destructive">{validation}</p>}</TabsContent>
      </Tabs>
      <div className="mt-5 flex items-center gap-2 border-t pt-4 text-xs text-muted-foreground"><Check className="size-4" />Story Bible 由现有后端持久化；保存失败时本地编辑会继续保留。</div>
    </CardContent></Card>
    <AlertDialog open={dirtyDialog} onOpenChange={setDirtyDialog}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>放弃未保存的 Story Bible 修改？</AlertDialogTitle><AlertDialogDescription>当前页面中的字段编辑和 JSON 编辑都会恢复为服务端版本。</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>继续编辑</AlertDialogCancel><AlertDialogAction onClick={() => { reset(); setDirtyDialog(false) }}>放弃修改</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
  </>
}

export function BiblePage() {
  const { novel } = useWorkspace()
  if (!novel) return <div className="page-pad"><div className="empty-state"><div className="empty-state-inner"><Braces className="size-8" /><h2>选择小说查看 Story Bible</h2><p>保存的故事设定会影响后续章节生成和人工审查。</p></div></div></div>
  return <div className="page-pad"><BibleEditor key={novel.id} novelId={novel.id} remoteBible={novel.story_bible ?? {}} version={novel.story_bible_version} /></div>
}
