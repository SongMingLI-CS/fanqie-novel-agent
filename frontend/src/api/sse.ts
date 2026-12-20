import type { NovelEvent } from '@/types/api'

export class SseDecoder {
  private buffer = ''

  push(chunk: string): NovelEvent[] {
    this.buffer += chunk
    const events: NovelEvent[] = []
    let boundary: RegExpExecArray | null
    const delimiter = /\r?\n\r?\n/g
    while ((boundary = delimiter.exec(this.buffer)) !== null) {
      const frame = this.buffer.slice(0, boundary.index)
      this.buffer = this.buffer.slice(boundary.index + boundary[0].length)
      delimiter.lastIndex = 0
      const dataLines = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
      if (!dataLines.length) continue
      try {
        const value = JSON.parse(dataLines.join('\n')) as Partial<NovelEvent>
        if (typeof value.id === 'number' && Number.isSafeInteger(value.id) && value.id > 0
            && typeof value.type === 'string' && (value.novel_id === undefined || typeof value.novel_id === 'string')) {
          events.push({
            id: value.id,
            novel_id: value.novel_id,
            type: value.type,
            payload: value.payload && typeof value.payload === 'object' ? value.payload : {},
            created_at: value.created_at,
          })
        }
      } catch {
        // A malformed frame should not prevent later frames from being read.
      }
    }
    return events
  }
}
