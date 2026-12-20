/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { waitFor } from '@testing-library/react'

// Execute the two real modal sections in jsdom without starting polling, SSE or an HTTP server.
const source = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../static/app.js'), 'utf8')
const modalStart = source.indexOf('function openModal(')
const modalEnd = source.indexOf('/* ---------------- refresh & polling', modalStart)
const publishStart = source.indexOf('let publication=null;')
const publishEnd = source.indexOf('/* ---------------- draft history', publishStart)
const create = new Function('state', 'chapterOf', 'api', 'toast', 'errToast', 'refresh', 'esc', '$',
  source.slice(modalStart, modalEnd) + source.slice(publishStart, publishEnd)
  + '\nreturn { openPublish, closeModal, closeStalePublication }')
const files = [{ format: 'txt', exportId: 'txt-first' }, { format: 'md', exportId: 'md-next' }]
const snapshot = { novelId: 'n', chapterId: 'c', chapterNumber: 1, updatedAt: 'r1', receipts: files }

function fixture() {
  document.body.innerHTML = '<div id="modal" hidden><div id="modalTitle"></div><div id="modalBody"></div><div id="modalFoot"></div></div>'
  const state = { selected: 'c', novel: { id: 'n' } }
  const chapter = { id: 'c', novel_id: 'n', number: 1, updated_at: 'r1', status: 'EXPORTED' }
  const api = vi.fn().mockResolvedValue(snapshot)
  const err = vi.fn()
  const dialog = create(state, () => chapter, api, vi.fn(), err, vi.fn(), String, (id: string) => document.getElementById(id))
  const select = () => document.querySelector<HTMLSelectElement>('#pExport')!
  const submit = () => document.querySelector<HTMLButtonElement>('#modalFoot button.primary')!
  const open = () => dialog.openPublish('c', 'n', 1)
  return { state, chapter, dialog, api, err, select, submit, open }
}

describe('legacy publication confirmation', () => {
  afterEach(() => { document.body.replaceChildren() })

  it('binds the chosen earlier format to the exact chapter revision and preserves retries', async () => {
    const { open, api, select, submit, err } = fixture()
    await open()
    expect(submit().disabled).toBe(true)
    select().value = 'txt-first'
    select().dispatchEvent(new Event('change'))
    document.querySelector<HTMLInputElement>('#pPlatform')!.value = 'offline'
    api.mockRejectedValueOnce(new Error('reply lost'))
    submit().click()
    await waitFor(() => expect(err).toHaveBeenCalledOnce())
    submit().click()
    expect(api.mock.calls[1][0]).toBe('/api/chapters/c/publish')
    expect(JSON.parse(api.mock.calls[1][1].body)).toMatchObject({
      novelId: 'n', chapterNumber: 1, expectedUpdatedAt: 'r1', exportId: 'txt-first',
    })
    expect(api.mock.calls[2]).toEqual(api.mock.calls[1])
  })

  it('drops previous choices when reopened and refuses a changed chapter', async () => {
    const { open, api, select, submit, chapter, dialog } = fixture()
    api.mockResolvedValueOnce({ ...snapshot, receipts: [files[0]] })
    await open()
    expect(select().value).toBe('txt-first')
    dialog.closeModal()
    await open()
    expect(select().value).toBe('')
    select().value = 'md-next'
    select().dispatchEvent(new Event('change'))
    document.querySelector<HTMLInputElement>('#pPlatform')!.value = 'offline'
    chapter.updated_at = 'r2'
    submit().click()
    expect(document.getElementById('modal')!.hidden).toBe(true)
    expect(api).toHaveBeenCalledTimes(2)
  })

  it('does not resurrect an old list after a project change or a delayed response', async () => {
    const { open, api, state, dialog } = fixture()
    let done!: (result: typeof snapshot) => void
    api.mockReturnValueOnce(new Promise((resolve) => { done = resolve }))
    const pending = open()
    state.novel.id = 'another'
    dialog.closeStalePublication()
    done(snapshot)
    await pending
    expect(document.getElementById('modal')!.hidden).toBe(true)
    expect(api).toHaveBeenCalledTimes(1)
  })
})
