import { describe, expect, it } from 'vitest'
import { SseDecoder } from './sse'

describe('SseDecoder', () => {
  it('keeps partial frames across chunks and decodes ordered JSON events', () => {
    const decoder = new SseDecoder()
    expect(decoder.push('data: {"id":1,"type":"llm.delta","payload":{"text":"春"}}\r')).toEqual([])
    expect(
      decoder.push(
        '\n\r\ndata: {"id":2,"type":"chapter.ready","payload":{"chapter":1}}\n\n',
      ),
    ).toEqual([
      { id: 1, type: 'llm.delta', payload: { text: '春' } },
      { id: 2, type: 'chapter.ready', payload: { chapter: 1 } },
    ])
  })

  it('ignores heartbeat comments and malformed frames without losing the next event', () => {
    const decoder = new SseDecoder()
    expect(
      decoder.push(
        ': ping\n\ndata: not-json\n\ndata: {"id":3,"type":"agent.run","payload":{}}\n\n',
      ),
    ).toEqual([{ id: 3, type: 'agent.run', payload: {} }])
  })
})
