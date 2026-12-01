# 需求任务看板 · dsh-lite-kanban

给 [DeepSeek Harness](https://github.com/deepseek-ai) Web GUI 的轻量「需求 → 会话 → 任务卡」看板插件：**侧边栏入口 + 整页看板**，需求先整体执行，可多轮沟通后按草稿拆任务卡（运行中也能直接拆），每张卡对应一个会话，全部完成后由 review 卡审查。

> 当前版本 **0.11.0**：需求/会话/任务卡/review 全链路已打通；需求会话强制只读（只产出需求文档与拆卡草稿）、支持多轮沟通、单句需求 AI 扩写、按项目分组、草稿默认折叠并可勾选拆卡（运行中自动完成需求）、任务卡默认折叠、支持前置依赖拦截、任务会话权限可选（默认 `workspace-write`，可显式提权到 `danger-full-access`）、任务完成后调整内容直接发回任务会话；新增需求/任务可选模型与需求级「任务卡模型 / review 卡模型」、需求可创建独立分支与工作树、需求可定时执行（失败自动重试 3 次）、拆卡后可自动开始任务（同项目串行、第一张完成后才接续下一张）；新增任务拆分粒度（不拆/按项目端/按模块/按功能点）与跨项目拆卡（前端/后端/H5 各一张卡）；新增「需确认」回退提示、审查「阻塞」阶段、需求级联删除与 30 天回收站、数据自动备份/版本迁移；数据落本地 JSON。

## 功能

- **侧边栏入口**：侧栏出现「需求任务看板」，带未完成数量徽标。
- **需求即会话**：新建需求时立即唤起一个需求会话（设了未来定时则到点再唤起）；需求可直接按草稿拆卡，未完成时自动标记完成。
- **任务拆分粒度**：创建/编辑需求可选「不拆任务 / 按项目或端 / 按模块 / 按功能点」；选「不拆任务」时不生成 review 卡、不显示拆卡区，需求完成即通过。
- **跨项目拆卡**：草稿与任务卡都可指定执行项目；一个需求涉及前端、后端、H5 时，可拆成三张卡并分别在各自项目目录执行（同一项目的任务在需求工作树里执行）。
- **需求会话只读**：需求会话被设为 `read-only`，不改代码、只产出需求文档与拆卡草稿（权限不可用时退化为提示词约束）。
- **多轮沟通 + 需求文档**：需求会话保持在线，可反复讨论；稳定后把最终内容写入「需求文档」，拆任务卡时自动带上下文。
- **模型选择**：新建/编辑需求可分别选需求会话模型、任务卡模型、review 卡模型（后两者选填，留空按继承）；任务卡执行模型按「任务卡自身 → 需求任务卡模型 → 需求会话模型 → 默认」，review 卡按「review 卡模型 → 需求会话模型 → 默认」；未使用该能力时行为与旧版一致。
- **独立分支与工作树**：新建需求时可勾选「创建新分支与工作树」，在该项目仓库创建 `liteboard/<需求>-<id>` 分支并检出到 `$DSH_HOME/dsh-lite-kanban-worktrees/<需求id>`；同一项目的需求/任务会话在工作树里执行，跨项目任务在各自项目目录执行；不勾选则直接在当前目录执行。
- **定时执行**：需求可设定时时间，到点后未开始的需求自动唤起需求会话，已拆卡的需求自动开始依赖已满足的任务；触发失败会记录原因并自动重试（最多 3 次），看板可一键「取消定时」。
- **拆卡后自动开始**：需求勾选「拆卡后自动开始任务」后，拆卡会按顺序启动第一张依赖已满足的任务；**只有该任务会话显式调用 `liteboard_complete_task` 后**，才会在会话结束后自动接续下一张。会话结束但未调用完成工具、或执行失败时，任务退回待执行并标记「需确认」（看板黄色徽标 + 需求页汇总横幅），停止自动接续，不自动重试；确认后重跑或手动完成即可恢复。同一项目同时只跑一个自动任务，避免多个会话同时改同一目录。
- **拆卡草稿区整体折叠**：草稿区默认收起，点「展开」一次性查看全部草稿，点「收起」恢复；不影响下方任务卡的查看与创建。点「选择拆卡…」勾选草稿一次拆成任务卡，或点单张「拆卡…」只带该草稿。需求未完成时会自动标记完成。
- **插件自带 AI 扩写**：创建需求时若说明只有一句话，自动调用看板内置扩写（走需求选择的模型或 DSH 默认模型，无需额外插件），也可手动点「AI 扩写」；失败时按原文创建。
- **任务文档随卡执行**：拆卡时写清可执行内容，任务会话读取并可继续补充；review 审查时一并读取。
- **任务卡默认折叠**：看板只显示标题与摘要，点击展开说明、文档字数与前置完成情况；待执行且前置未完成时显示 🔒。
- **前置依赖拦截**：任务卡可设置同需求的前置任务；前置未全部完成时不能开始执行（HTTP 409），循环依赖会被拒绝；删除被其他任务依赖的前置卡会被拒绝（HTTP 409），需先解除依赖。
- **接口访问约束**：写接口要求看板客户端请求头 `x-liteboard-client: 1` 与 JSON 请求体，并校验同源 `Origin`；缺少时返回 403/415，避免本机其它进程直接改看板。
- **任务会话权限**：需求级默认 `workspace-write`（只能改项目目录），也可在需求或任务卡上显式选择 `read-only` / `danger-full-access`；任务卡可覆盖需求设置，且只有待执行状态能改。审查会话固定 `workspace-write`。任务会话同时组合 DSH 默认 agent preset，因此具备 `read/edit/pwsh/run_code` 等完整工具。
- **任务调整回路由**：任务完成后到需求会话提调整，需求会话用 `liteboard_adjust_task` 把调整内容直接发送到对应任务会话并重开该卡。
- **一键跳会话**：需求头与任务详情都能直接跳到对应会话，回来继续操作看板。
- **任务卡三列**：待执行 / 执行中 / 完成，拖拽即流转；每张任务是独立会话。
- **review 卡**：创建需求时同步生成并休眠；需求下任务全部完成后自动触发审查会话。
- **审查结论**：`pass | changes_requested | blocked`，写回 review 卡与需求最新结论。
- **项目分组**：左侧需求列表按 DSH workspace（项目）分组，标题即项目名。
- **Agent 工具**：`liteboard_*` 系列读写同一份数据；Agent 可创建需求、拆卡、开始/完成任务、提交审查结论。
- **实时同步**：多个窗口通过 SSE 立即同步。
- **本地存储**：默认写 `$DSH_HOME/dsh-lite-kanban.json`，不需要数据库。

## 安装

要求：DSH 0.2.2-rc.5（其他版本未验证）、Node.js ≥ 20。

先克隆本仓库：

```bash
git clone https://github.com/sadaseww/dsh-lite-kanban.git
```

然后在本机 DSH 会话中让 Agent 安装克隆目录：

```text
plugin_manager install_bundle target="<克隆目录的绝对路径>"
```

例如：

```text
plugin_manager install_bundle target="D:\tools\dsh-lite-kanban"
```

安装后刷新 Web GUI（必要时重启 DSH），侧边栏应出现「需求任务看板」。

## 使用

1. 点侧边栏「需求任务看板」打开整页看板。
2. 「+ 新建需求」：选项目、填标题/说明、选任务拆分粒度（默认按项目或端；不需要拆任务选「不拆任务」）、选任务会话权限（默认工作区可写）；只有一句话时会自动扩写（可取消勾选）；可按需选择需求会话模型、任务卡模型与 review 卡模型（后两者选填，留空按继承）、勾选创建分支与工作树、勾选拆卡后自动开始、设定定时执行时间。创建后立即唤起需求会话（设了未来定时则到点唤起），可与它多轮沟通，把最终方案写入需求文档。
3. 需求会话产出的「任务拆卡草稿」默认整体收起在需求文档下方，点「展开」查看内容；收起不影响下方任务卡。确认要拆时点「选择拆卡…」勾选草稿（默认全选）后提交；也可以点单张草稿的「拆卡…」只拆这一张。需求未完成会自动标记完成。
4. 在任务卡区「+ 拆任务卡」手动填写，或直接按草稿拆；把卡从待执行拖到执行中会启动任务会话。任务卡默认折叠，点击展开；可在详情里勾选前置任务，前置未完成时不能开始。
5. 全部任务完成后审查卡自动触发；可点「发起审查」重跑，或「提交审查结论」手动写回。
6. 已完成的卡需要调整时，点任务详情「去需求会话」提出调整，需求会话会把调整内容发回该任务会话并重开卡。
7. 在会话里对 Agent 说「用 liteboard_list_requirements 看看需求」，它读写同一份数据。

## Agent 工具

| 工具 | 作用 |
| --- | --- |
| `liteboard_list_requirements` | 列出需求（可按项目过滤） |
| `liteboard_get_requirement` | 读取需求详情、任务卡与 review |
| `liteboard_create_requirement` | 创建需求（可传粒度/需求会话模型/任务卡模型/review 卡模型/自动开始/定时/分支；粒度不是「不拆」时同时建 review 卡并唤起需求会话，未来定时则到点唤起） |
| `liteboard_update_requirement` | 更新需求标题/说明/需求文档/粒度/三类模型/自动开始/定时 |
| `liteboard_save_task_drafts` | 保存需求会话产出的任务拆卡草稿（每项可带执行项目 `projectId`） |
| `liteboard_split_tasks` | 按草稿直接拆任务卡（需求未完成会自动完成；可传 `draftIds`） |
| `liteboard_complete_requirement` | 标记需求完成（需 `ifVersion`） |
| `liteboard_create_task` | 拆任务卡（可带 `draftId` / 任务文档 / `blockedBy` / 模型 / `projectId`；未指定模型时继承需求的「任务卡模型」；需求未完成会自动完成） |
| `liteboard_update_task` | 更新任务卡标题/说明/任务文档/前置依赖/模型 |
| `liteboard_adjust_task` | 把调整内容发送到任务会话并重开任务卡 |
| `liteboard_start_task` | 开始任务（创建任务会话） |
| `liteboard_complete_task` | 标记任务完成（需 `ifVersion`） |
| `liteboard_list_tasks` | 列出任务卡 |
| `liteboard_comment_add` | 追加评论 |
| `liteboard_review_submit` | 提交审查结论 |

## 数据与接口

- 数据文件：`$DSH_HOME/dsh-lite-kanban.json`，结构 `{ version: 2, revision, requirements, tasks, sessionLinks }`；写入采用「临时文件 + rename」原子替换，并保留一份 `.bak` 备份。
- 旧版（version 1）数据启动时自动补齐新字段（不整表重置）；主文件损坏会归档为 `.corrupt-<时间戳>` 并尝试从 `.bak` 恢复。
- 删除为软删除（`trashedAt`），看板与 `GET /state` 不再展示；超过 30 天的软删数据在下次写入时物理清理。删除需求会级联删除其任务卡（需显式 `withTasks: true`），删除任务卡会释放对应草稿以便重新拆卡。
- 定时触发失败会记录 `scheduleError` 并最多自动重试 3 次；需求更新时重新设置定时会重置重试计数。
- HTTP：
  - `GET /dsh-lite-kanban/state`（需求带派生 `phase`、任务卡、项目）
  - `GET /dsh-lite-kanban/projects`
  - `GET /dsh-lite-kanban/models`（模型目录，来自 `sessionController.modelCatalog()`）
  - `POST /dsh-lite-kanban/requirements`（可带 `model` / `taskModel` / `reviewModel` / `permission` / `autoStart` / `scheduleAt` / `createBranch` / `branch`；`taskModel`、`reviewModel` 为 `{ provider, model, reasoningEffort? }`，非法模型 400、清单不可用 503；`permission` 为 `read-only|workspace-write|danger-full-access`，默认 `workspace-write`）
  - `GET|POST /dsh-lite-kanban/requirements/:id/[...]`（`update|start|complete|delete|review|review-start|split`；`update` 同样接受 `taskModel` / `reviewModel` / `permission`，传 `null` 表示清空；`delete` 可带 `withTasks: true` 级联删除任务卡，否则有任务卡时 409）
  - `POST /dsh-lite-kanban/requirements/:id/drafts`（保存拆卡草稿）
  - `POST /dsh-lite-kanban/requirements/:id/split`（按草稿直接拆卡；不传 `draftIds` 拆全部未拆草稿）
  - `POST /dsh-lite-kanban/tasks`（可带 `draftId` / `permission`）
  - `GET|POST /dsh-lite-kanban/tasks/:id/[...]`（`update|adjust|start|complete|reopen|delete|comment`；`update` 可改 `permission`，但仅限待执行卡）
  - `GET /dsh-lite-kanban/events`（SSE）
- 版本冲突返回 `409` + `code: "version_conflict"`。

## 开发

- `index.js`：Host 半插件（存储、路由、SSE、会话编排、Agent 工具）。
- `client.js`：浏览器半插件（`sidebar.panellist` + `main` 槽位）。
- 纯 JS，无构建步骤；改完把包重新安装/重载即可。

```powershell
node --check index.js
node --check client.js
npm test
```

`npm test` 运行 `test/smoke.mjs`：用临时目录 + stub ctx 验证 v1 数据迁移、「需确认」标记、权限规范化与继承、级联删除、`.bak` 恢复，不依赖 DSH 运行时。

## 已知限制

- 已知限制：需求/任务的「完成」可手动标记；需求会话结束不会自动完成（支持多轮沟通）；未做执行日志与产物归档。
- 会话结束但未完成任务时会退回待执行并标记「需确认」，需人工确认后重跑或手动完成（不自动重试）。
- 审查由独立会话执行，结论依赖 Agent 调用工具或用户手动提交。
- 拖拽只支持整列移动，不支持列内排序；左侧需求列表支持关键词搜索。
- 单人本地使用，无鉴权与多用户协作。
- UI 文案目前仅中文，locale 英文只覆盖插件管理器标题/描述。

## License

MIT
