import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'

const repositoryDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const screenshotsDir = path.join(repositoryDir, 'output', 'playwright')
const authToken = 'playwright-local-e2e-token'

test('authenticated writing, review, history, export, publish, generation and SSE', async ({ page, request }) => {
  mkdirSync(screenshotsDir, { recursive: true })
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.setViewportSize({ width: 1440, height: 960 })
  await page.goto('/')

  await expect(page.getByText('需要服务端访问凭证')).toBeVisible()
  await page.getByRole('button', { name: '设置' }).click()
  await page.getByLabel('API Token').fill(authToken)
  await page.getByRole('button', { name: '保存并重新连接' }).click()
  await expect(page.getByText('端到端验收项目', { exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: /^浅色/ }).click()

  await page.getByRole('button', { name: 'Story Bible' }).click()
  await page.getByRole('tab', { name: 'JSON' }).click()
  const bible = page.getByLabel('Story Bible JSON')
  await bible.fill(JSON.stringify({ premise: '一封新线索将林舟带进旧城区。', characters: [{ name: '林舟', role: '书店店主' }] }, null, 2))
  await page.getByRole('button', { name: '保存版本' }).click()
  await expect(page.getByText('Story Bible 已保存为 v2')).toBeVisible()

  await page.getByRole('button', { name: '章节创作' }).click()
  const writerFixtureNovelsResponse = await request.get('/api/novels', { headers: { Authorization: `Bearer ${authToken}` } })
  const writerFixtureNovels = await writerFixtureNovelsResponse.json() as Array<{ id: string; title: string }>
  const writerFixtureNovel = writerFixtureNovels.find((item) => item.title === '端到端验收项目')!
  const writerFixtureChaptersResponse = await request.get(`/api/novels/${writerFixtureNovel.id}/chapters`, { headers: { Authorization: `Bearer ${authToken}` } })
  const writerFixtureChapters = await writerFixtureChaptersResponse.json() as Array<{ id: string }>
  const writerFixtureChapterResponse = await request.get(`/api/chapters/${writerFixtureChapters[0].id}`, { headers: { Authorization: `Bearer ${authToken}` } })
  const writerFixtureChapter = await writerFixtureChapterResponse.json() as { id: string; content: string }
  await page.evaluate((chapterId) => {
    sessionStorage.setItem(`novelAgentChapterDraft:${chapterId}`, JSON.stringify({ revision: `${chapterId}:legacy`, value: { title: '', content: '' } }))
  }, writerFixtureChapter.id)
  await page.locator('.chapter-item').first().click()
  await expect(page.getByLabel('章节正文')).toBeVisible()
  await expect(page.getByLabel('章节正文')).toHaveValue(writerFixtureChapter.content)
  await expect(page.getByText('事件流：connected')).toBeVisible({ timeout: 15000 })
  await page.getByRole('tab', { name: '事件' }).click()
  await expect(page.getByText('llm.text')).toBeVisible()
  await page.getByRole('button', { name: '回放本章事件' }).click()
  await expect(page.getByText(/已回放 3 条事件/).first()).toBeVisible({ timeout: 15000 })
  await page.waitForTimeout(4500)
  await page.setViewportSize({ width: 1680, height: 1000 })
  await page.screenshot({ path: path.join(screenshotsDir, 'workbench-desktop.png'), fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  const toolbarActions = page.locator('.writer-toolbar-actions')
  await expect.poll(() => toolbarActions.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
  await expect.poll(() => page.getByRole('button', { name: '生成下一章' }).last().evaluate((element) => {
    const bounds = element.getBoundingClientRect()
    return bounds.left >= 0 && bounds.right <= window.innerWidth
  })).toBe(true)
  await page.screenshot({ path: path.join(screenshotsDir, 'workbench-mobile.png'), fullPage: true })
  await page.setViewportSize({ width: 1440, height: 960 })

  const content = [
    '林舟在雨停后推开旧书店的门，门铃发出一声迟缓的轻响。',
    '柜台上的灯还亮着，暖色光线落在摊开的地图边缘。',
    '他把沾湿的信放到桌上，封口处的红蜡印着陌生徽记。',
    '街道尽头传来电车声，仿佛有人正在夜色里赶来。',
    '林舟沿着信纸上的地址走向旧城区，巷口的灯牌已经熄灭。',
  ].join('\n\n')
  await page.getByLabel('章节标题').fill('雨后的来信（修订）')
  await page.getByLabel('章节正文').fill(content)
  await page.getByRole('button', { name: '概览' }).click()
  await page.getByRole('button', { name: '章节创作' }).click()
  await expect(page.getByLabel('章节正文')).toHaveValue(content)
  const workspaceNovelsResponse = await request.get('/api/novels', { headers: { Authorization: `Bearer ${authToken}` } })
  const workspaceNovels = await workspaceNovelsResponse.json() as Array<{ id: string; title: string }>
  const workspaceNovel = workspaceNovels.find((item) => item.title === '端到端验收项目')!
  const workspaceChaptersResponse = await request.get(`/api/novels/${workspaceNovel.id}/chapters`, { headers: { Authorization: `Bearer ${authToken}` } })
  const workspaceChapters = await workspaceChaptersResponse.json() as Array<{ id: string }>
  const currentChapterResponse = await request.get(`/api/chapters/${workspaceChapters[0].id}`, { headers: { Authorization: `Bearer ${authToken}` } })
  const currentChapter = await currentChapterResponse.json() as { id: string; updated_at: string }
  const concurrentEdit = await request.patch(`/api/chapters/${currentChapter.id}`, {
    headers: { Authorization: `Bearer ${authToken}` },
    data: { title: '后台并发版本', content: '后台保存的更新内容', expectedUpdatedAt: currentChapter.updated_at },
  })
  expect(concurrentEdit.ok()).toBeTruthy()
  await expect(page.getByText('服务器版本已更新，当前编辑未覆盖')).toBeVisible({ timeout: 12000 })
  await page.getByRole('button', { name: '保存正文' }).click()
  await expect(page.getByText('服务器版本已经更新')).toBeVisible()
  await page.getByRole('button', { name: '继续检查' }).click()
  await expect(page.getByLabel('章节正文')).toHaveValue(content)
  await page.getByRole('button', { name: '保存正文' }).click()
  await page.getByRole('button', { name: '确认覆盖并保存' }).click()
  await expect(page.getByText('章节已保存')).toBeVisible()

  await page.getByRole('button', { name: '版本历史' }).click()
  await expect(page.getByText('版本内容比较')).toBeVisible()
  await expect(page.locator('.diff-added').first()).toBeVisible()
  await page.getByRole('button', { name: '恢复' }).last().click()
  await expect(page.getByText('恢复到 v1？')).toBeVisible()
  await page.getByRole('button', { name: '确认恢复' }).click()
  await expect(page.getByText(/已恢复到 v1/)).toBeVisible()

  const novelResponse = await request.get('/api/novels', { headers: { Authorization: `Bearer ${authToken}` } })
  expect(novelResponse.ok()).toBeTruthy()
  const novels = await novelResponse.json() as Array<{ id: string; title: string }>
  const fixtureNovel = novels.find((item) => item.title === '端到端验收项目')
  expect(fixtureNovel).toBeTruthy()
  const chaptersResponse = await request.get(`/api/novels/${fixtureNovel!.id}/chapters`, { headers: { Authorization: `Bearer ${authToken}` } })
  const chapters = await chaptersResponse.json() as Array<{ id: string; status: string }>
  const chapter = chapters[0]
  expect(chapter.status).toBe('REVIEWING')

  await page.getByRole('button', { name: '章节创作' }).click()
  await page.getByRole('button', { name: '人工审查' }).click()
  await expect(page.getByText('审查未通过：1 项问题')).toBeVisible({ timeout: 10000 })
  await expect(page.getByRole('button', { name: '移除错误标记并重审' })).toBeVisible()
  await page.screenshot({ path: path.join(screenshotsDir, 'foreshadowing-review-actions.png'), fullPage: true })
  await page.getByRole('button', { name: '移除错误标记并重审' }).click()
  await expect(page.getByText('伏笔标记已处理，审查通过')).toBeVisible({ timeout: 10000 })
  await expect(page.getByText('审查通过')).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '批准' }).click()
  await expect.poll(async () => {
    const result = await request.get(`/api/chapters/${chapter.id}`, { headers: { Authorization: `Bearer ${authToken}` } })
    return (await result.json() as { status: string }).status
  }).toBe('DRAFT_READY')
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: '导出', exact: true }).click()
  const file = await download
  expect(file.suggestedFilename()).toMatch(/\.txt$/)
  expect(await file.failure()).toBeNull()
  await page.getByRole('button', { name: '发布确认' }).click()
  await page.getByLabel('操作人').fill('验收人')
  await page.getByRole('button', { name: '确认已人工发布' }).click()
  await expect(page.getByText('人工发布记录已确认')).toBeVisible()
  await expect.poll(async () => {
    const result = await request.get(`/api/chapters/${chapter.id}`, { headers: { Authorization: `Bearer ${authToken}` } })
    return (await result.json() as { status: string }).status
  }).toBe('PUBLISHED_MANUALLY')

  await page.getByRole('button', { name: '概览' }).click()
  const bookDownload = page.waitForEvent('download')
  await page.getByRole('button', { name: '导出全书 TXT' }).click()
  expect(await (await bookDownload).failure()).toBeNull()

  await page.getByRole('button', { name: /新建小说/ }).click()
  await page.getByLabel('书名').fill('取消任务验收项目')
  const longStoryBible = JSON.stringify(Object.fromEntries(
    Array.from({ length: 100 }, (_, index) => [`lore_${index}`, `第 ${index} 条世界观设定`]),
  ), null, 2)
  await page.getByLabel(/初始 Story Bible/).fill(longStoryBible)
  const createDialog = page.getByRole('dialog')
  await expect.poll(() => createDialog.evaluate((element) => {
    const bounds = element.getBoundingClientRect()
    return bounds.top >= 0 && bounds.bottom <= window.innerHeight
  })).toBe(true)
  await expect(createDialog.getByRole('button', { name: '创建项目' })).toBeInViewport()
  await createDialog.screenshot({ path: path.join(screenshotsDir, 'create-novel-long-bible.png') })
  await page.getByRole('button', { name: '创建项目' }).click()
  await expect(page.getByText('取消任务验收项目', { exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: '章节创作' }).click()
  await page.getByLabel('目标字数').fill('1700')
  await page.getByRole('combobox', { name: 'Agent 阶段配置' }).click()
  await page.getByRole('option', { name: '大纲 → 正文', exact: true }).click()
  await page.getByRole('button', { name: '生成下一章' }).last().click()
  await expect(page.getByRole('button', { name: '取消任务' })).toBeVisible({ timeout: 10000 })
  const latestNovelResponse = await request.get('/api/novels', { headers: { Authorization: `Bearer ${authToken}` } })
  const latestNovels = await latestNovelResponse.json() as Array<{ id: string; title: string }>
  const generatedNovel = latestNovels.find((item) => item.title === '取消任务验收项目')!
  const jobsResponse = await request.get(`/api/novels/${generatedNovel.id}/jobs`, { headers: { Authorization: `Bearer ${authToken}` } })
  const jobs = await jobsResponse.json() as Array<{ id: string; status: string; config: string | Record<string, unknown> }>
  const queuedJob = jobs[0]
  const runConfig = typeof queuedJob.config === 'string' ? JSON.parse(queuedJob.config) as Record<string, unknown> : queuedJob.config
  expect(runConfig.stages).toEqual(['outline', 'chapter'])
  expect(runConfig.targetWords).toBe(1700)
  await page.getByRole('button', { name: '取消任务' }).click()
  await expect.poll(async () => {
    const result = await request.get(`/api/jobs/${queuedJob.id}`, { headers: { Authorization: `Bearer ${authToken}` } })
    return (await result.json() as { status: string }).status
  }).toBe('CANCELLED')

  await page.goto('http://127.0.0.1:8878/#/settings')
  await expect(page).toHaveTitle('Novel Agent · 创作工作台')
  expect(pageErrors).toEqual([])
})
