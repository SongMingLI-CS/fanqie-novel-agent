import { useState } from 'react'
import { Check, KeyRound, MonitorCog, Moon, Sun } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { useTheme, type ThemeMode } from '@/hooks/useTheme'
import { useWorkspace } from '@/state/WorkspaceContext'

const themeOptions: Array<{ value: ThemeMode; label: string; icon: typeof Sun; description: string }> = [
  { value: 'system', label: '跟随系统', icon: MonitorCog, description: '使用当前操作系统的浅色或深色设置。' },
  { value: 'light', label: '浅色', icon: Sun, description: '暖白背景与低饱和香槟金强调色。' },
  { value: 'dark', label: '深色', icon: Moon, description: '石墨背景和柔和的低亮度强调色。' },
]

export function SettingsPage() {
  const { mode, setMode, resolved } = useTheme()
  const { token, setToken, eventConnection, refresh } = useWorkspace()
  const [draft, setDraft] = useState(token)
  const [saving, setSaving] = useState(false)
  async function saveToken() {
    setSaving(true)
    try {
      setToken(draft)
      await refresh()
      toast.info(draft.trim() ? '已更新本页凭证，请查看连接状态' : '已清除本页凭证')
    } finally { setSaving(false) }
  }
  return <div className="page-pad">
    <div className="page-head"><div><h1 className="page-title">设置</h1><p className="page-subtitle">管理工作台主题和本地服务访问鉴权。</p></div><Badge variant="outline">当前显示：{resolved === 'dark' ? '深色' : '浅色'}</Badge></div>
    <div className="grid max-w-4xl gap-4">
      <Card><CardHeader><CardTitle className="text-sm">外观主题</CardTitle><CardDescription>支持浅色、深色以及跟随系统偏好。</CardDescription></CardHeader><CardContent><div className="grid gap-2 sm:grid-cols-3">{themeOptions.map(({ value, label, icon: Icon, description }) => <button key={value} type="button" className={`rounded-lg border p-3 text-left transition-colors ${mode === value ? 'border-primary bg-accent' : 'hover:bg-muted'}`} aria-pressed={mode === value} onClick={() => setMode(value)}><div className="flex items-center justify-between"><Icon className="size-4" />{mode === value && <Check className="size-4 text-primary" />}</div><div className="mt-3 text-sm font-medium">{label}</div><div className="mt-1 text-xs leading-5 text-muted-foreground">{description}</div></button>)}</div></CardContent></Card>
      <Card><CardHeader><CardTitle className="flex items-center gap-2 text-sm"><KeyRound className="size-4" />本地服务鉴权</CardTitle><CardDescription>凭证保存在当前标签页的会话中。禁用浏览器存储时，刷新后需重新输入。请在共用设备上手动清除凭证。</CardDescription></CardHeader><CardContent><div className="grid gap-3"><label className="grid max-w-lg gap-1.5 text-sm">API Token<Input type="password" autoComplete="new-password" value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="服务端启用 NOVEL_AUTH_TOKEN 时填写" /></label><div className="flex flex-wrap items-center gap-3"><Button onClick={() => void saveToken()} disabled={saving || draft === token}>{saving ? '连接中…' : '保存并重新连接'}</Button><Badge variant={eventConnection === 'unauthorized' ? 'destructive' : eventConnection === 'connected' ? 'default' : 'outline'}>事件流：{eventConnection}</Badge></div><p className="m-0 max-w-2xl text-xs leading-5 text-muted-foreground">鉴权失败时页面会显示服务端 401 原因。清空并保存令牌可恢复匿名模式。如果服务端要求令牌，匿名请求仍会被拒绝。</p></div></CardContent></Card>
      <Card><CardHeader><CardTitle className="text-sm">工作台信息</CardTitle></CardHeader><CardContent className="grid gap-2 text-sm"><div className="flex justify-between"><span>前端路由</span><span className="text-muted-foreground">URL Hash（兼容 Python 静态服务）</span></div><div className="flex justify-between"><span>主题持久化</span><span className="text-muted-foreground">浏览器本地偏好</span></div><div className="flex justify-between"><span>后端工作状态</span><span className="text-muted-foreground">SQLite + Worker + SSE</span></div></CardContent></Card>
    </div>
  </div>
}
