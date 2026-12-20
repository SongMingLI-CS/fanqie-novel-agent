import { describe, expect, it } from 'vitest'
import { diffLines } from './diff'

describe('diffLines', () => {
  it('keeps equal context and identifies added, removed, and changed text', () => {
    expect(diffLines('开头\n旧句\n结尾', '开头\n新句\n结尾')).toEqual([
      { kind: 'same', oldText: '开头', newText: '开头' },
      { kind: 'changed', oldText: '旧句', newText: '新句' },
      { kind: 'same', oldText: '结尾', newText: '结尾' },
    ])
  })

  it('handles insertions and removals', () => {
    expect(diffLines('甲\n乙', '甲\n丙\n乙')).toEqual([
      { kind: 'same', oldText: '甲', newText: '甲' },
      { kind: 'added', oldText: '', newText: '丙' },
      { kind: 'same', oldText: '乙', newText: '乙' },
    ])
  })
})
