import { lazy, Suspense } from 'react'
import { AppShell } from '@/components/layout/AppShell'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useTheme } from '@/hooks/useTheme'
import type { PageKey } from '@/hooks/useHashRoute'

const BiblePage = lazy(() => import('@/components/pages/BiblePage').then((module) => ({ default: module.BiblePage })))
const HistoryPage = lazy(() => import('@/components/pages/HistoryPage').then((module) => ({ default: module.HistoryPage })))
const OverviewPage = lazy(() => import('@/components/pages/OverviewPage').then((module) => ({ default: module.OverviewPage })))
const SettingsPage = lazy(() => import('@/components/pages/SettingsPage').then((module) => ({ default: module.SettingsPage })))
const UsagePage = lazy(() => import('@/components/pages/UsagePage').then((module) => ({ default: module.UsagePage })))
const WorkflowPage = lazy(() => import('@/components/pages/WorkflowPage').then((module) => ({ default: module.WorkflowPage })))
const WriterPage = lazy(() => import('@/components/pages/WriterPage').then((module) => ({ default: module.WriterPage })))

function pageContent(page: PageKey) {
  switch (page) {
    case 'write': return <WriterPage />
    case 'workflow': return <WorkflowPage />
    case 'bible': return <BiblePage />
    case 'history': return <HistoryPage />
    case 'usage': return <UsagePage />
    case 'settings': return <SettingsPage />
    default: return <OverviewPage />
  }
}

export default function App() {
  const { resolved } = useTheme()
  return <TooltipProvider delayDuration={350}>
    <AppShell>{(page) => <Suspense fallback={<div className="page-pad text-sm text-muted-foreground" role="status">正在打开工作区…</div>}>{pageContent(page)}</Suspense>}</AppShell>
    <Toaster theme={resolved} position="top-center" duration={2200} closeButton />
  </TooltipProvider>
}
