import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { opsApi } from '@/api/novels'
import { UsagePage } from './UsagePage'

const notifyError = vi.fn()
const refresh = vi.fn()
let usageStatus: 'ready' | 'loading' | 'unavailable' = 'ready'
vi.mock('@/state/WorkspaceContext', () => ({ useWorkspace: () => ({
  novel: { title: '本地样书' }, notifyError, refresh, usageStatus,
  usage: [{ input_tokens: 4, output_tokens: 0, usage_known: 0, request_status: 'failed' },
    { input_tokens: 8, output_tokens: 3, usage_known: null, request_status: 'succeeded' }],
}) }))
vi.mock('@/api/novels', () => ({ opsApi: { usage: vi.fn(async () => [
  { date: '2026-01-01', requests: 4, succeeded: 2, failed: 1, unconfirmed: 1, input_tokens: 12, output_tokens: 3, duration_ms: 1000, unknown_requests: 2 },
]) } }))

afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); usageStatus = 'ready' })

it('distinguishes unreported usage and marks counts as a lower bound', async () => {
  render(<UsagePage />)
  expect(await screen.findByText(/有 2 次请求用量不完整/)).toBeInTheDocument()
  expect(screen.getByText('用量不完整 2 次')).toBeInTheDocument()
  expect(screen.getByText(/已知下限/)).toBeInTheDocument()
  expect(screen.getByText(/2 次成功 · 1 次失败 · 1 次结果未确认/)).toBeInTheDocument()
})

it('hides previous counts and distinguishes missing current usage from known empty records', async () => {
  usageStatus = 'unavailable'
  const { rerender } = render(<UsagePage />)
  expect(await screen.findByText(/当前用量暂不可用/)).toBeInTheDocument()
  expect(screen.queryByText('请求数')).not.toBeInTheDocument()
  expect(screen.queryByText('用量不完整 2 次')).not.toBeInTheDocument()
  expect(screen.getByText(/缺失值不代表免费/)).toBeInTheDocument()
  usageStatus = 'loading'
  rerender(<UsagePage />)
  expect(screen.getByText(/正在读取本书用量/)).toBeInTheDocument()
  expect(screen.queryByText('输入 / 输出')).not.toBeInTheDocument()
  usageStatus = 'ready'
  rerender(<UsagePage />)
  expect(screen.getByText('输入 / 输出')).toBeInTheDocument()
  expect(screen.getByText('用量不完整 2 次')).toBeInTheDocument()
})

it('does not treat a failed daily report as zero and retries both scopes', async () => {
  vi.mocked(opsApi.usage).mockRejectedValueOnce(new Error('offline'))
  render(<UsagePage />)
  expect(await screen.findByText(/近 30 天统计暂不可用/)).toBeInTheDocument()
  expect(screen.queryByText('服务端暂时没有请求用量记录。')).not.toBeInTheDocument()
  expect(screen.queryByText(/0 次成功/)).not.toBeInTheDocument()
  expect(screen.getByText('用量不完整 2 次')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '刷新' }))
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(await screen.findByText(/2 次成功 · 1 次失败/)).toBeInTheDocument()
  expect(screen.queryByText(/近 30 天统计暂不可用/)).not.toBeInTheDocument()
})

it('drops a stuck daily read after the deadline and ignores its late reply', async () => {
  vi.useFakeTimers()
  let release!: () => void
  vi.mocked(opsApi.usage).mockReturnValueOnce(new Promise((resolve) => {
    release = () => resolve([])
  }))
  render(<UsagePage />)
  await act(async () => { await vi.advanceTimersByTimeAsync(10001) })
  expect(screen.getByText(/近 30 天统计暂不可用/)).toBeInTheDocument()
  await act(async () => { release() })
  expect(screen.queryByText('服务端暂时没有请求用量记录。')).not.toBeInTheDocument()
  expect(screen.getByText(/近 30 天统计暂不可用/)).toBeInTheDocument()
})

it('rejects totals missing mandatory counts and separates a confirmed empty report', async () => {
  vi.mocked(opsApi.usage).mockResolvedValueOnce([{} as never]).mockResolvedValueOnce([])
  render(<UsagePage />)
  expect(await screen.findByText(/近 30 天统计暂不可用/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '刷新' }))
  expect(await screen.findByText('服务端暂时没有请求用量记录。')).toBeInTheDocument()
})

it('reports authorization expiry instead of treating it as an empty month', async () => {
  const refusal = Object.assign(new Error('expired'), { status: 401 })
  vi.mocked(opsApi.usage).mockRejectedValueOnce(refusal)
  render(<UsagePage />)
  expect(await screen.findByText(/近 30 天统计暂不可用/)).toBeInTheDocument()
  expect(notifyError).toHaveBeenCalledWith(refusal)
  expect(screen.queryByText('服务端暂时没有请求用量记录。')).not.toBeInTheDocument()
})
