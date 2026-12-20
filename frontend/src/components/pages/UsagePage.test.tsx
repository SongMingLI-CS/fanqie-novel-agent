import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { UsagePage } from './UsagePage'

const notifyError = vi.fn()
vi.mock('@/state/WorkspaceContext', () => ({ useWorkspace: () => ({
  novel: { title: '本地样书' }, notifyError,
  usage: [{ input_tokens: 4, output_tokens: 0, usage_known: 0, request_status: 'failed' },
    { input_tokens: 8, output_tokens: 3, usage_known: null, request_status: 'succeeded' }],
}) }))
vi.mock('@/api/novels', () => ({ opsApi: { usage: async () => [
  { date: '2026-01-01', requests: 4, succeeded: 2, failed: 1, unconfirmed: 1, input_tokens: 12, output_tokens: 3, duration_ms: 1000, unknown_requests: 2 },
] } }))

afterEach(cleanup)

it('distinguishes unreported usage and marks counts as a lower bound', async () => {
  render(<UsagePage />)
  expect(await screen.findByText(/有 2 次请求用量不完整/)).toBeInTheDocument()
  expect(screen.getByText('用量不完整 2 次')).toBeInTheDocument()
  expect(screen.getByText(/已知下限/)).toBeInTheDocument()
  expect(screen.getByText(/2 次成功 · 1 次失败 · 1 次结果未确认/)).toBeInTheDocument()
})
