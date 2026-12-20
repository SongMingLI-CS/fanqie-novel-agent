import { ApiError } from '@/api/client'

export type ErrorNotice = {
  title: string
  message: string
  fix?: string
  kind: 'config' | 'offline' | 'warning' | 'error'
}

export function explainError(error: unknown): ErrorNotice {
  const message = error instanceof Error ? error.message : String(error)
  const code = error instanceof ApiError ? error.code : ''
  if (/DEEPSEEK_API_KEY is not configured/.test(message)) {
    return { kind: 'config', title: '缺少 DeepSeek API Key', message: '服务端读不到 DEEPSEEK_API_KEY。', fix: '在服务端 .env 中设置真实密钥，然后重启 server 与 worker。' }
  }
  if (/DEEPSEEK_API_KEY has surrounding whitespace/.test(message)) {
    return { kind: 'config', title: 'API Key 首尾包含空格', message: '服务端拒绝使用带首尾空格的密钥。', fix: '去掉密钥前后的空格后重启 server 与 worker。' }
  }
  if (/DEEPSEEK_BASE_URL is not configured/.test(message)) {
    return { kind: 'config', title: '缺少 DeepSeek 服务地址', message: '服务端没有读取到 DEEPSEEK_BASE_URL。', fix: '在服务端 .env 设置 DEEPSEEK_BASE_URL=https://api.deepseek.com 并重启进程。' }
  }
  if (/DEEPSEEK_MODEL is not configured/.test(message)) {
    return { kind: 'config', title: '缺少 DeepSeek 模型配置', message: '服务端没有读取到 DEEPSEEK_MODEL。', fix: '在服务端 .env 设置模型名称并重启 server 与 worker。' }
  }
  if (/DeepSeek HTTP 401|http_401/.test(message)) {
    return { kind: 'config', title: 'DeepSeek 鉴权失败', message: '模型供应商拒绝了服务端凭证。', fix: '核对服务端 DEEPSEEK_API_KEY 后重启进程。' }
  }
  if (error instanceof ApiError && error.status === 401) {
    return { kind: 'config', title: '需要服务端访问凭证', message: '服务端启用了 NOVEL_AUTH_TOKEN。', fix: '打开「设置」并输入由服务端管理员提供的访问凭证。' }
  }
  if (error instanceof ApiError && error.network) {
    return { kind: 'offline', title: '无法连接本地服务端', message: '请确认 Python 服务正在运行。', fix: '在项目根目录启动 `python -m novel_agent.server`，另开终端启动 `python -m novel_agent.worker`。' }
  }
  if (/DeepSeek HTTP 429|http_429/.test(message)) {
    return { kind: 'warning', title: '模型请求触发限流', message, fix: '稍等片刻后重试，并检查账号额度。' }
  }
  if (code === 'foreshadowing_generation_failed') {
    const details = error instanceof ApiError ? error.details : {}
    const friendlyMessage = details.category === 'invalid_foreshadowing'
      ? '模型返回的内容不符合伏笔格式。'
      : message
    return { kind: 'error', title: 'AI 伏笔生成失败', message: friendlyMessage, fix: '没有修改章节或 Story Bible。检查模型配置后可以重试，也可以直接移除错误标记。' }
  }
  if (/timeout|timed out/i.test(message)) {
    return { kind: 'warning', title: '模型请求超时', message, fix: '检查网络连接，必要时调大 NOVEL_REQUEST_TIMEOUT。' }
  }
  const conflictText: Record<string, string> = {
    confirm_previous_chapter_first: '请先完成前一章的批准、导出和人工发布确认，再继续生成。',
    chapter_cannot_be_approved: '当前审查未通过，服务端拒绝批准。请查看审查问题并重新审查。',
    chapter_not_ready_for_export: '章节尚未通过审查或未达到可导出状态。',
    chapter_already_published: '已人工发布的章节不可回滚或重写。',
    chapter_is_terminal: '已发布或已取消的章节正文不可再修改。',
    chapter_changed_since_load: '章节已变化。请保留本地编辑，核对新版本后重试。',
    job_configuration_conflict: '本章已有配置不同的任务，已保留原配置。请先查看任务队列。',
    chapter_review_outdated: '故事设定有更新，请重新审查并批准本稿。',
    chapter_already_exported: '本章已导出，请先核对已交付的稿件。',
    export_missing_or_changed: '交付文件不存在或校验失败，请重新导出后再确认。',
    chapter_busy: '章节正在生成，请等待任务结束或取消任务。',
    novel_is_paused: '小说已暂停，请先继续写作。',
    story_bible_changed_since_load: 'Story Bible 已被其他操作更新，请刷新后重试。',
    foreshadowing_marker_not_found: '这条错误标记已不在本章中，请刷新章节后再试。',
    foreshadowing_key_already_exists: 'AI 生成的伏笔标识已存在于 Story Bible，未保存任何修改。请重试生成。',
  }
  if (conflictText[message] || conflictText[code]) {
    const detail = error instanceof ApiError ? error.details : {}
    const number = detail.chapterNumber
    const suffix = typeof number === 'number' ? `（第 ${number} 章）` : ''
    return { kind: 'warning', title: '服务端状态限制', message: `${conflictText[message] || conflictText[code]}${suffix}` }
  }
  return { kind: 'error', title: '操作失败', message }
}
