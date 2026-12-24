# React 创作工作台改造方案

日期：2026-10-17
工作分支：`codex/frontend-modernization`

## 当前交互契约

前端目前由 `static/index.html`、`static/app.css`、`static/app.js` 组成。页面把项目选择、生成参数、Agent 时间线、章节目录、任务用量和 Story Bible 纵向堆叠在同一侧栏；正文阅读区另占主列。`app.js` 负责 API、轮询、SSE、编辑器、差异算法、回放和 DOM 拼接，状态集中在一个可变对象中。服务端仍通过 `BaseHTTPRequestHandler` 提供 JSON API 与静态文件，业务状态保存在 SQLite，由独立 Worker 处理模型调用。

重要接口：

| 能力 | 当前接口 | 主要响应/请求 |
| --- | --- | --- |
| 小说列表/详情/创建 | `GET /api/novels`、`GET /api/novels/<id>`、`POST /api/novels` | 新建传 `title`、`genre`、`volume`、`storyBible` |
| 章节列表/搜索/详情 | `GET /api/novels/<id>/chapters?light=1&limit=500&q=`、`GET /api/chapters/<id>` | 轻量列表省略正文；详情返回正文 |
| 任务和模型用量 | `GET /api/novels/<id>/jobs`、`GET /api/novels/<id>/usage`、`GET /api/jobs/<id>` | 数据来自真实 SQLite 记录 |
| Agent 运行 | `GET /api/novels/<id>/runs/latest`、`GET /api/novels/<id>/chapters/<n>/timeline` | 最近 run/stagesDetail、按事件序排列的回放事件 |
| 生成控制 | `POST /api/novels/<id>/chapters/generate`、`continue`、`pause`；`POST /api/jobs/<id>/cancel` | `config.stages`、`targetWords`；状态门禁以服务端响应为准 |
| 草稿与审查 | `PATCH /api/chapters/<id>`、`POST .../review`、`approve`、`rewrite` | 修改会失效旧审查；批准依赖最新审查通过；重写会删除最新未发布草稿 |
| 版本历史 | `GET /api/chapters/<id>/history`、`POST .../rollback` | 回滚为新版本；已发布章节不可回滚 |
| 导出/发布确认 | `POST /api/chapters/<id>/export`、`/publish`；`POST /api/novels/<id>/export-book` | 章节支持 txt/md/json/docx；整本仅 txt/md；发布由用户手动完成后确认 |
| Story Bible | `PATCH /api/novels/<id>/story-bible` | 传 `{ storyBible: object }`，服务端递增版本 |
| 运维数据 | `GET /api/ops/metrics`、`usage?days=N`、`audit?limit=&action=&novel_id=` | 所有统计和轨迹均为真实聚合/记录 |
| SSE | `GET /api/events?novel_id=<id>&since=<event-id>` | 响应帧为 `data: {id,type,payload,created_at}`；事件包含 `llm.delta`、`llm.text`、`agent.stage`、`agent.run`、`checkpoint.saved`、`chapter.status`、`chapter.ready` |

鉴权是所有 `/api/*` 的可选 Bearer Token，token 目前存于 `localStorage`。健康检查和静态页面公开。章节创建、批准、导出、发布、回滚和终态锁定的规则由 Python 服务端校验，前端只负责解释返回的冲突原因。

审查发现的契约问题：前端和 README 调用 `/api/novels/<id>/runs/latest`，而 `server.py` 当前路由条件没有匹配该路径，导致这一请求 404，并会连带拒绝当前页面的整组刷新。实施时为文档规定的路径补回归测试并修正路由。

当前测试没有独立前端组件或浏览器用例。Python HTTP 测试覆盖鉴权、静态资源、事件流、章节门禁、导出/发布和历史回滚；新前端将补充 Vitest 组件/状态测试与 Playwright 浏览器验收。

## 组件映射与保留清单

| 旧功能/信息 | 新位置 | 真实数据/交互 |
| --- | --- | --- |
| 小说创建、切换、项目列表 | 可折叠 `WorkspaceSidebar` + `NovelSwitcher` + `CreateNovelDialog` | `GET/POST /api/novels` |
| 章节阅读、搜索、上一章/下一章 | `WriterPage` 的章节目录和正文编辑区 | 轻量列表、服务端搜索、按需详情加载、阅读位置恢复 |
| 正文编辑、专注阅读 | `ChapterEditor` / 专注模式 | `PATCH /api/chapters/<id>` 携带 `expectedUpdatedAt`；草稿跨页面会话恢复，后台更新冲突时明确确认覆盖 |
| 生成参数、创建下一章、继续、暂停 | `GenerationControls`（工作区头部与工作流页） | 阶段数组和目标字数传现有 `config`；显示服务端冲突原因 |
| Agent 时间线与任务状态 | `AgentInspector`、`WorkflowPage`、`JobsPanel` | `runs/latest`、jobs 及 SSE 驱动；取消和重试调用真实端点 |
| SSE 实时增量、断线续接、打字机 | `useNovelEvents`、`useTypewriter` | 稳定的 `AbortController`/游标 ref，不随渲染重置；重连使用最后消费事件 ID |
| 生成过程回放 | `StageInspector` 事件页 | `timeline` API；按事件顺序回放，并对正文输出逐字展示 |
| 审查结果、批准、重审 | `ReviewPanel`、章节操作区 | 显示 blockingIssues/issues/warnings；操作可用性与禁用原因对齐服务端状态 |
| 导出、人工发布确认 | `ExportMenu`、`PublishDialog` | 章节 txt/md/json/docx、整本 txt/md；发布表单只记录人工确认 |
| 草稿历史、差异、回滚 | `VersionHistoryPage`、`DraftDiffDialog` | history API、真实版本内容；危险回滚二次确认，发布后明确锁定原因 |
| Story Bible JSON/字段表单 | `StoryBiblePage` 的 `JsonEditor`、`BibleFieldForm` | 保留任意对象/数组值、增删字段和服务端版本；未保存编辑不被轮询覆盖 |
| 任务/用量、全局运维概览 | `UsagePage`、`OverviewPage` | 当前小说 usage + `/api/ops/*` 数据；空数据据实展示为零/空态 |
| 主题、鉴权、连接状态 | `SettingsPage` / `AppHeader` | light/dark/system；保留旧 token 和阅读位置 localStorage 键；错误横幅说明配置修复步骤 |

## 目标架构

在 `frontend/` 建立独立 React + TypeScript + Vite 项目，使用 Tailwind CSS v4、shadcn/ui 生成并维护真实组件源码、Lucide 图标。路由用 hash（`#/overview`、`#/write` 等），与 Python 服务的静态文件路由兼容，不需要 History fallback。

按职责拆分：`src/api/` 请求客户端和按资源组织的 API；`src/types/` 数据契约；`src/hooks/` 查询/轮询、SSE、主题与阅读位置；`src/components/` 共享工作台、导航和业务组件；`src/pages/` 概览、章节创作、工作流、Story Bible、历史、用量、设置。页面只组合业务组件，避免大 App 组件承载全部状态。

查询数据与用户编辑草稿分开。后台刷新更新服务器快照；正文和 Story Bible 编辑器持有独立草稿，dirty 时不重置输入。正文草稿会保存在当前浏览器会话，页面切换后可恢复。章节保存使用服务端 `updated_at` 条件；如果保存期间出现并发修改，服务端返回 409，界面保留草稿并在覆盖前再次确认。Story Bible 新版本到达时保留本地草稿并显示冲突。生成和回放任务状态放在稳定 hook/ref 中，React 重渲染只更新视图，不重建 SSE 连接。

桌面为三列创作布局：可折叠导航、章节目录、正文编辑/阅读主区和可收起 Agent 面板。平板采用抽屉章节目录；手机用 Sheet 提供目录与 Agent 面板。专注模式只保留正文与退出控件。亮色令牌使用暖白、石墨文字和香槟金强调；暗色使用石墨底色和低饱和强调。界面中文字体与正文衬线字体分别设置，动画遵守减少动态效果偏好。

Vite 开发服务器将 `/api` 与健康检查代理到 `NOVEL_API_TARGET`（默认 `http://127.0.0.1:8787`）。生产构建输出到 `frontend/dist`，扩展 `resolve_static_dir()` 使显式 `NOVEL_STATIC_DIR` 优先，其次是已构建 `frontend/dist`，再回退到未修改的旧 `static/`。旧前端保留在原位置；未构建 React bundle 时原 UI 仍可启动。Python 静态路由继续提供构建资源，hash 路由避免 SPA fallback 依赖。

## 迁移步骤与验收

1. 在本分支补 `/runs/latest` HTTP 回归测试，核实旧测试基线；为静态目录选择行为补测试。
2. 创建 `frontend/` Vite/React/TS/Tailwind/shadcn 工程，建立 API types/client、测试工具和构建脚本。
3. 完成导航、主题、鉴权、错误横幅和真实数据加载，再完成章节创作三栏工作区与专注模式。
4. 迁移生成控制、SSE/断线续接、真实 Agent 面板、逐字正文与回放。
5. 迁移章节编辑、审查审批、导出发布门禁、历史差异回滚、Story Bible JSON/表单和用量视图。
6. 更新 Python 静态目录选择与 README；旧 `static/` 不改名、不删除，提供明确回退方式。
7. 运行 TypeScript 检查、lint、Vitest、Vite production build、Python 全量 unittest 和 Playwright 桌面/移动端流程；使用隔离数据目录和显式测试配置，验证错误、401 鉴权和章节保存 409 并发门禁。
8. 保存验收截图和结果，检查 Git diff 与工作区状态，报告限制；保留分支供用户检查，不合并主分支。
