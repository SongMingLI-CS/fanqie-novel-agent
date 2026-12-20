import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { chaptersApi, type ExportChoice } from '@/api/novels'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { Chapter } from '@/types/api'

type PublishProps = {
  chapter: Chapter
  title: string
  onClose: () => void
  onPublished: () => void
  onError: (error: unknown) => void
}

export function PublishDialog(props: PublishProps) {
  const { novel_id, id, number, updated_at, status } = props.chapter
  if (status !== 'EXPORTED') return null
  return <PublishForm key={JSON.stringify([novel_id, id, number, updated_at])} {...props} />
}

function PublishForm({ chapter, title, onClose, onPublished, onError }: PublishProps) {
  const { id, novel_id, number, updated_at } = chapter
  const [choices, setChoices] = useState<ExportChoice[] | null>(null)
  const [selection, setSelection] = useState('')
  const [problem, setProblem] = useState('')
  const [platform, setPlatform] = useState('番茄小说')
  const [operator, setOperator] = useState('')
  const [externalUrl, setExternalUrl] = useState('')
  const [notes, setNotes] = useState('')
  const [saving, setSaving] = useState(false)
  const retry = useRef<{ intent: string; publishedAt: string } | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    void chaptersApi.exportChoices({ id, novel_id, number, updated_at }, controller.signal).then((items) => {
      if (controller.signal.aborted) return
      setChoices(items)
      if (items.length === 1) setSelection(items[0].exportId)
      if (!items.length) setProblem('当前稿件没有可核验的文件，请重新导出并核对实际发布版本。')
    }).catch(() => {
      if (!controller.signal.aborted) setProblem('无法核对当前稿件的导出记录，请刷新后重新确认。')
    })
    return () => controller.abort()
  }, [id, novel_id, number, updated_at])

  const selected = choices?.find((file) => file.exportId === selection)
  const ready = Boolean(selected && operator.trim() && platform.trim() && !saving)
  async function submit() {
    if (!selected || !ready) return
    const fields = { exportId: selected.exportId, platform: platform.trim(), operator: operator.trim(),
      externalUrl: externalUrl.trim() || undefined, notes: notes.trim() || undefined }
    const intent = JSON.stringify(fields)
    if (retry.current?.intent !== intent) retry.current = { intent, publishedAt: new Date().toISOString() }
    setSaving(true)
    try {
      await chaptersApi.publish(chapter, { ...fields, publishedAt: retry.current.publishedAt })
      toast.success('人工发布记录已确认')
      onClose()
      onPublished()
    } catch (error) { onError(error) } finally { setSaving(false) }
  }
  return <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose() }}><DialogContent className="max-h-[90dvh] overflow-y-auto">
    <DialogHeader><DialogTitle>确认人工发布</DialogTitle><DialogDescription>请核对《{title}》第 {number} 章实际上传的文件。确认后仅登记人工发布记录，服务端不会代为发布。</DialogDescription></DialogHeader>
    {problem ? <p role="alert" className="text-sm text-destructive">{problem}</p> :
      <label className="grid gap-1.5 text-sm">实际发布的导出文件
        <select aria-label="实际发布的导出文件" className="h-9 rounded-md border border-input bg-background px-2 text-sm" value={selection}
          disabled={saving || !choices?.length} onChange={(event) => setSelection(event.target.value)}>
          {choices?.length !== 1 && <option value="">{choices ? '请选择实际上传的格式' : '正在核对导出记录…'}</option>}
          {choices?.map((item) => <option key={item.exportId} value={item.exportId}>{item.format.toUpperCase()} · {item.exportId.slice(0, 8)}</option>)}
        </select>
      </label>}
    <label className="grid gap-1.5 text-sm">发布平台<Input disabled={saving} value={platform} onChange={(event) => setPlatform(event.target.value)} /></label>
    <label className="grid gap-1.5 text-sm">操作人<Input disabled={saving} value={operator} onChange={(event) => setOperator(event.target.value)} placeholder="填写实际操作人" /></label>
    <label className="grid gap-1.5 text-sm">发布链接（可选）<Input disabled={saving} value={externalUrl} onChange={(event) => setExternalUrl(event.target.value)} /></label>
    <label className="grid gap-1.5 text-sm">备注（可选）<Input disabled={saving} value={notes} onChange={(event) => setNotes(event.target.value)} /></label>
    <DialogFooter><Button disabled={saving} variant="outline" onClick={onClose}>取消</Button><Button onClick={() => void submit()} disabled={!ready}>{saving ? '提交中…' : '确认已人工发布'}</Button></DialogFooter>
  </DialogContent></Dialog>
}
