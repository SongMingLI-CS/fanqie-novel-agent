import { useState, type ReactNode } from 'react'
import {
  BookOpenText, ChartNoAxesCombined, CircleHelp, Clock3, Command, Gauge, LibraryBig,
  Plus, Settings2, Sparkles, SunMoon, Workflow,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent,
  SidebarGroupLabel, SidebarHeader, SidebarInset, SidebarMenu, SidebarMenuButton,
  SidebarMenuItem, SidebarProvider, SidebarRail, SidebarTrigger,
} from '@/components/ui/sidebar'
import { useWorkspace } from '@/state/WorkspaceContext'
import { novelsApi } from '@/api/novels'
import { useHashRoute, type PageKey } from '@/hooks/useHashRoute'
import { useTheme } from '@/hooks/useTheme'

const primaryNav: Array<{ key: PageKey; label: string; icon: typeof BookOpenText }> = [
  { key: 'overview', label: '概览', icon: ChartNoAxesCombined },
  { key: 'write', label: '章节创作', icon: BookOpenText },
  { key: 'workflow', label: 'Agent 工作流', icon: Workflow },
  { key: 'bible', label: 'Story Bible', icon: LibraryBig },
  { key: 'history', label: '版本历史', icon: Clock3 },
  { key: 'usage', label: '任务用量', icon: Gauge },
]

function CreateNovelDialog() {
  const { refresh, selectNovel, notifyError } = useWorkspace()
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [form, setForm] = useState({ title: '', genre: '', volume: '', storyBible: '' })

  async function createNovel() {
    const title = form.title.trim()
    if (!title) return
    let storyBible: Record<string, unknown> = {}
    try {
      if (form.storyBible.trim()) {
        const parsed: unknown = JSON.parse(form.storyBible)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Story Bible 必须是 JSON 对象')
        storyBible = parsed as Record<string, unknown>
      }
    } catch (error) {
      notifyError(error)
      return
    }
    setSaving(true)
    try {
      const created = await novelsApi.create({ title, genre: form.genre.trim(), volume: form.volume.trim(), storyBible })
      selectNovel(created.id)
      await refresh()
      setForm({ title: '', genre: '', volume: '', storyBible: '' })
      setOpen(false)
    } catch (error) {
      notifyError(error)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button variant="outline" size="sm" className="w-full justify-start gap-2"><Plus className="size-4" />新建小说</Button></DialogTrigger>
      <DialogContent className="create-novel-dialog sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>创建小说项目</DialogTitle>
          <DialogDescription>先建立项目资料，之后可在 Story Bible 中补充世界观和人物。</DialogDescription>
        </DialogHeader>
        <div className="create-novel-form">
          <div className="grid gap-3">
            <label className="grid gap-1.5 text-sm">书名<Input autoFocus value={form.title} onChange={(event) => setForm({ ...form, title: event.target.value })} placeholder="例如：雾城来信" /></label>
            <div className="grid grid-cols-2 gap-3">
              <label className="grid gap-1.5 text-sm">题材<Input value={form.genre} onChange={(event) => setForm({ ...form, genre: event.target.value })} placeholder="都市 / 悬疑" /></label>
              <label className="grid gap-1.5 text-sm">卷名<Input value={form.volume} onChange={(event) => setForm({ ...form, volume: event.target.value })} placeholder="第一卷" /></label>
            </div>
            <label className="grid gap-1.5 text-sm">初始 Story Bible（JSON，可留空）<Textarea value={form.storyBible} onChange={(event) => setForm({ ...form, storyBible: event.target.value })} rows={5} className="create-novel-story-bible font-mono text-xs" placeholder={'{\n  "premise": "..."\n}'} /></label>
          </div>
        </div>
        <DialogFooter><Button variant="outline" onClick={() => setOpen(false)}>取消</Button><Button onClick={() => void createNovel()} disabled={saving || !form.title.trim()}>{saving ? '正在创建…' : '创建项目'}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function AppShell({ children }: { children: (page: PageKey) => ReactNode }) {
  const { page, navigate } = useHashRoute()
  const { novels, novel, selectNovel, refresh, error, clearError, refreshing, loading, chapters, eventConnection, usageStatus } = useWorkspace()
  const { mode } = useTheme()

  return (
    <SidebarProvider className="app-frame">
      <Sidebar collapsible="icon" variant="sidebar">
        <SidebarHeader>
          <div className="sidebar-brand"><span className="brand-mark"><Command className="size-4" /></span><span>Novel Agent</span></div>
          <div className="project-select-wrap">
            <Select value={novel?.id ?? ''} onValueChange={(id) => { selectNovel(id); void refresh() }}>
              <SelectTrigger className="w-full bg-card"><SelectValue placeholder="选择小说项目" /></SelectTrigger>
              <SelectContent>{novels.map((item) => <SelectItem key={item.id} value={item.id}>{item.title}</SelectItem>)}</SelectContent>
            </Select>
            {eventConnection !== 'unauthorized' && <div className="mt-2"><CreateNovelDialog /></div>}
          </div>
        </SidebarHeader>
        <SidebarContent>
          <SidebarGroup>
            <SidebarGroupLabel>工作区</SidebarGroupLabel>
            <SidebarGroupContent><SidebarMenu>
              {primaryNav.map(({ key, label, icon: Icon }) => <SidebarMenuItem key={key}><SidebarMenuButton isActive={page === key} onClick={() => navigate(key)} tooltip={label}><Icon /><span>{label}</span>{key === 'write' && chapters.length > 0 ? <span className="nav-count">{chapters.length}</span> : null}</SidebarMenuButton></SidebarMenuItem>)}
            </SidebarMenu></SidebarGroupContent>
          </SidebarGroup>
          <SidebarGroup>
            <SidebarGroupLabel>偏好</SidebarGroupLabel>
            <SidebarGroupContent><SidebarMenu>
              <SidebarMenuItem><SidebarMenuButton isActive={page === 'settings'} onClick={() => navigate('settings')} tooltip="设置"><Settings2 /><span>设置</span></SidebarMenuButton></SidebarMenuItem>
            </SidebarMenu></SidebarGroupContent>
          </SidebarGroup>
        </SidebarContent>
        <SidebarFooter><div className="side-bottom"><div className="flex items-center gap-2"><span className={`size-1.5 rounded-full ${eventConnection === 'connected' ? 'bg-emerald-600' : eventConnection === 'unauthorized' ? 'bg-destructive' : 'bg-muted-foreground'}`} />{eventConnection === 'connected' ? '实时连接正常' : eventConnection === 'unauthorized' ? '鉴权失败' : '正在连接事件流'}</div><div className="mt-1.5 flex items-center gap-1"><SunMoon className="size-3" />{mode === 'system' ? '跟随系统主题' : `${mode === 'dark' ? '深色' : '浅色'}主题`}</div></div></SidebarFooter>
        <SidebarRail />
      </Sidebar>
      <SidebarInset className="workspace-main">
        <header className="topbar">
          <SidebarTrigger className="-ml-2" />
          <span className="topbar-title">{primaryNav.find((item) => item.key === page)?.label ?? (page === 'settings' ? '设置' : '概览')}</span>
          <span className="topbar-spacer" />
          <span className="topbar-meta"><span className={`size-1.5 rounded-full ${refreshing ? 'bg-amber-500' : 'bg-emerald-600'}`} />{eventConnection === 'unauthorized' ? '请重新连接' : loading ? '正在同步' : refreshing ? '更新中' : usageStatus === 'unavailable' ? '当前用量暂不可用' : '工作区已同步'}</span>
          <span className="topbar-meta"><Sparkles className="size-3.5" />{novel?.title ?? '尚未选择项目'}</span>
        </header>
        {error && <div className="mx-4 mt-3"><Card className="error-banner"><CircleHelp className="mt-0.5 size-4 shrink-0" /><div className="min-w-0 flex-1"><strong>{error.title}</strong><div className="mt-1 text-sm">{error.message}</div>{error.fix && <div className="mt-1 text-xs opacity-80">{error.fix}</div>}</div><Button variant="ghost" size="sm" onClick={clearError}>关闭</Button></Card></div>}
        <div className="workspace-content" key={eventConnection === 'unauthorized' ? 'locked' : 'active'}>
          {eventConnection === 'unauthorized' && page !== 'settings'
            ? <div className="page-pad" role="alert">访问凭证已失效。<Button variant="link" onClick={() => navigate('settings')}>重新连接</Button></div>
            : children(page)}
        </div>
      </SidebarInset>
    </SidebarProvider>
  )
}
