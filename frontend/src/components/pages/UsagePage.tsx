import { useEffect, useMemo, useState } from 'react'
import { Activity, CircleAlert, Gauge, RefreshCw, Timer, Workflow } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import { opsApi } from '@/api/novels'
import { useWorkspace } from '@/state/WorkspaceContext'
import type { UsageDay } from '@/types/api'

export function UsagePage() {
  const { novel, usage: novelUsage, notifyError } = useWorkspace()
  const [usage, setUsage] = useState<UsageDay[]>([])
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    let active = true
    void opsApi.usage(30).then((value) => { if (active) setUsage(value) }).catch((error) => { if (active) notifyError(error) }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [notifyError])
  const totals = useMemo(() => usage.reduce((sum, day) => ({
    requests: sum.requests + day.requests,
    succeeded: sum.succeeded + day.succeeded,
    failed: sum.failed + day.failed,
    unconfirmed: sum.unconfirmed + (day.unconfirmed ?? 0),
    input: sum.input + day.input_tokens,
    output: sum.output + day.output_tokens,
    duration: sum.duration + day.duration_ms,
    unknown: sum.unknown + (day.unknown_requests ?? day.requests),
  }), { requests: 0, succeeded: 0, failed: 0, unconfirmed: 0, input: 0, output: 0, duration: 0, unknown: 0 }), [usage])
  const maxRequests = Math.max(1, ...usage.map((day) => day.requests))
  const currentUsage = novelUsage.reduce((sum, item) => ({
    calls: sum.calls + 1,
    input: sum.input + item.input_tokens,
    output: sum.output + item.output_tokens,
    failures: sum.failures + (item.request_status === 'failed' ? 1 : 0),
    unknown: sum.unknown + (item.usage_known === 1 ? 0 : 1),
  }), { calls: 0, input: 0, output: 0, failures: 0, unknown: 0 })
  return <div className="page-pad">
    <div className="page-head"><div><h1 className="page-title">任务用量</h1><p className="page-subtitle">统计来自 ops API 与当前小说已记录的模型请求，不展示估算值。</p></div><Button variant="outline" onClick={() => { setLoading(true); void opsApi.usage(30).then(setUsage).catch(notifyError).finally(() => setLoading(false)) }}><RefreshCw />刷新</Button></div>
    {!loading && totals.unknown > 0 && <p role="status" className="mb-3 text-sm text-muted-foreground">
      近 30 天有 {totals.unknown} 次请求用量不完整。输入和输出数量仅为已知下限。
    </p>}
    <div className="stat-grid">{[{ label: '最近 30 天请求', value: totals.requests, note: `${totals.succeeded} 次成功 · ${totals.failed} 次失败${totals.unconfirmed ? ` · ${totals.unconfirmed} 次结果未确认` : ''}`, icon: Activity }, { label: '输入 Token', value: totals.input, note: '近 30 天累计', icon: Workflow }, { label: '输出 Token', value: totals.output, note: '近 30 天累计', icon: Gauge }, { label: '平均耗时', value: totals.requests ? `${(totals.duration / totals.requests / 1000).toFixed(1)} 秒` : '—', note: '只按服务端已记录时长计算', icon: Timer }].map(({ label, value, note, icon: Icon }) => <Card key={label}><CardContent className="p-4"><div className="flex items-center justify-between text-muted-foreground"><span className="text-xs">{label}</span><Icon className="size-4" /></div><div className="stat-value">{loading ? '…' : typeof value === 'number' ? value.toLocaleString() : value}</div><div className="stat-note">{note}</div></CardContent></Card>)}</div>
    <div className="two-col"><Card><CardHeader><CardTitle className="text-sm">每日请求趋势</CardTitle></CardHeader><CardContent className="grid gap-3 pt-0">{usage.length ? [...usage].reverse().map((day) => <div key={day.date} className="grid grid-cols-[90px_1fr_42px] items-center gap-3 text-xs"><span className="text-muted-foreground">{day.date}</span><Progress value={(day.requests / maxRequests) * 100} /><span className="text-right tabular-nums">{day.requests}</span></div>) : <div className="py-8 text-center text-sm text-muted-foreground">{loading ? '正在加载统计…' : '服务端暂时没有请求用量记录。'}</div>}</CardContent></Card>
      <Card><CardHeader><CardTitle className="text-sm">当前项目请求</CardTitle></CardHeader><CardContent className="grid gap-3 pt-0"><div className="flex justify-between text-sm"><span>小说</span><span className="max-w-52 truncate text-muted-foreground">{novel?.title ?? '未选择'}</span></div><div className="flex justify-between text-sm"><span>请求数</span><span className="text-muted-foreground">{currentUsage.calls}</span></div><div className="flex justify-between text-sm"><span>输入 / 输出</span><span className="text-muted-foreground">{currentUsage.input.toLocaleString()} / {currentUsage.output.toLocaleString()}</span></div><div className="flex justify-between text-sm"><span>用量不完整 {currentUsage.unknown} 次</span></div><div className="flex justify-between text-sm"><span>失败请求</span><Badge variant={currentUsage.failures ? 'destructive' : 'outline'}>{currentUsage.failures}</Badge></div><div className="mt-2 border-t pt-3 text-xs leading-5 text-muted-foreground"><CircleAlert className="mr-1 inline size-3.5" />这里只统计本地已记录的用量。缺失值不代表免费，实际费用以服务商账单为准。</div></CardContent></Card></div>
  </div>
}
