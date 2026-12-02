# 需求任务看板 · 设计与实现细节

> 版本 0.11.1。本文记录插件结构、数据模型、状态流转、HTTP/SSE 契约、会话编排与 Agent 工具。

## 1. 目标与边界

需求任务看板把「需求」作为第一等对象：

1. 创建需求时唤起一个需求会话，可多轮沟通；需求会话强制只读，不改代码，讨论稳定后把最终方案写入「需求文档」。
2. 创建/编辑需求时选择「任务拆分粒度」：不拆任务 / 按项目或端 / 按模块 / 按功能点。选择「不拆任务」时不生成 review 卡、不显示拆卡区，需求完成即通过；其他粒度要求一个前端、一个后端、一个 H5 各自一张卡，可指定执行项目。
2. 需求会话把拆分建议写入「任务拆卡草稿」；用户可直接按草稿（或手动）拆成若干任务卡，需求未完成会自动标记完成；每张任务卡对应一个新的任务会话（拆卡时自动带需求文档节选）。
3. 拆卡时可写「任务文档」（可直接领取执行的内容）；任务会话读取它，并可继续补充；review 审查时一并读取。
4. 创建需求时（粒度不是「不拆任务」）同步创建一张 review 任务卡并休眠；需求下普通任务卡全部完成后自动触发审查会话。
5. 任务完成后需要调整：到需求会话提出，需求会话用工具把调整内容直接发送到对应任务会话并重开该卡。
6. 人通过侧边栏看板操作，Agent 通过 `liteboard_*` 工具读写同一份数据，SSE 让多窗口实时同步。

非目标（本版本）：多用户协作、登录鉴权、列内排序、执行日志归档。

## 2. 结构

```
dsh-lite-kanban/
├── package.json          # dsh.bundle + dsh.client 声明、exports、files
├── cordis.patch.yml      # bundle 插入的插件行
├── index.js              # Host：JSON 存储、HTTP、SSE、会话编排、liteboard_* 工具
├── client.js             # Web：sidebar.panellist 入口 + main 整页看板
├── locale/zh.json        # 插件管理器的中文标题/描述/详情入口
├── locale/en.json
├── icon.svg
├── docs/DETAIL.md
├── README.md
└── LICENSE
```

### 2.1 Host 半插件

- 导出 `name`、`inject = ['tools']`、`apply(ctx)`。
- `apply` 内创建 `TaskStore`（`$DSH_HOME/dsh-lite-kanban.json`），订阅变更后向 SSE 广播 `state`。
- `ctx.inject(['agents'], ...)` 创建 `SessionRuntime`，监听 `session/event` 的 `turn/end` 结算需求/任务。
- `ctx.inject(['webServer', 'workspaceRegistry'], ...)` 注册路由与项目列表。
- Agent 工具通过 `ctx.tools.register` 注册，`output` 使用字符串 schema。

### 2.2 Client 半插件

```js
window.__ModuleLoader__.load({
  id: 'dsh-lite-kanban',
  factory(require) {
    const React = require('react')
    return { inject: ['slots'], apply(ctx) { /* slots.register(...) */ } }
  },
})
```

挂载两个槽位：

- `sidebar.panellist`：`{ id: 'dsh-lite-kanban', order: 20, label: () => '需求任务看板' }` + 图标（含未完成徽标）。
- `main`：`{ name: 'main', key: 'dsh-lite-kanban' }` + `Board` 组件。

## 3. 数据模型（version 2）

```json
{
  "version": 2,
  "revision": 12,
  "requirements": [{
    "id": "r...", "title": "...", "description": "...", "document": "...", "projectId": "<workspace id>",
    "status": "pending|running|done",
    "granularity": "none|project|module|fine",
    "model": { "provider": "...", "model": "...", "reasoningEffort": "..." },
    "taskModel": { "provider": "...", "model": "...", "reasoningEffort": "..." },
    "reviewModel": { "provider": "...", "model": "...", "reasoningEffort": "..." },
    "permission": "workspace-write",
    "autoStart": false, "scheduleAt": 0, "scheduleFiredAt": "",
    "scheduleAttempts": 0, "scheduleError": "",
    "trashedAt": null,
    "branch": "", "baseBranch": "", "worktreePath": "",
    "taskDrafts": [{ "id": "d...", "title": "...", "description": "...", "document": "...", "projectId": "<workspace id>" }],
    "sessionId": "s...", "sessionHistory": [], "sessionError": "",
    "completionEpoch": 0, "latestReview": null, "reviewTaskId": "t...",
    "version": 1, "createdAt": "...", "updatedAt": "...", "finishedAt": "...",
    "comments": []
  }],
  "tasks": [{
    "id": "t...", "requirementId": "r...", "kind": "normal|review", "draftId": "d...",
    "title": "...", "description": "...", "document": "...", "status": "pending|running|done",
    "urgency": "urgent|normal|relaxed", "projectId": "<workspace id>",
    "permission": "workspace-write",
    "needsAttention": { "reason": "会话已结束，但未调用 liteboard_complete_task", "at": "..." },
    "model": { "provider": "...", "model": "..." },
    "blockedBy": ["t..."],
    "sessionId": "s...", "sessionHistory": [], "sessionError": "",
    "order": 1000, "version": 1, "createdAt": "...", "updatedAt": "...",
    "startedAt": "...", "finishedAt": "...",
    "comments": [],
    "review": { "round": 1, "epoch": 1, "verdict": "pass", "summary": "...", "findings": [], "at": "..." }
  }],
  "sessionLinks": [{ "sessionId": "s...", "kind": "requirement|task|review", "requirementId": "r...", "taskId": "t...", "title": "...", "createdAt": "..." }]
}
```

- `version` 每次修改 +1；`update/complete/delete/reopen` 必须带 `ifVersion`，冲突返回 409。
- 需求的 `model`、`taskModel`、`reviewModel` 均可为 `null`；`taskModel` / `reviewModel` 是本次新增字段，旧数据缺字段时按 `null` 处理，读取不报错、不追溯改写已有任务卡与 review 卡。
- `permission`：需求/任务会话权限，取值 `read-only | workspace-write | danger-full-access`；需求级作为任务卡默认值，任务卡可覆盖，缺省 `workspace-write`。
- `needsAttention`：任务会话结束但未完成任务、或执行失败/会话异常时写入 `{ reason, at }`；看板显示「需确认」徽标，重新开始/完成/重开时清除。
- `trashedAt` 软删除；`GET /state` 不返回已删除需求/任务；删除需求可传 `withTasks: true` 级联删除其任务卡。
- 写入为「临时文件 + rename」原子替换，并保留上一版 `.bak`；主文件损坏时归档为 `.corrupt-<时间戳>` 并尝试从 `.bak` 恢复；version 1 数据启动时自动补齐字段（不整表重置）；软删数据保留 30 天后在下一次写入时物理清理。

### 3.1 状态与派生 phase

- 需求 `status`：`pending`（会话未运行/失败）、`running`、`done`。
- 任务 `status`：`pending`（待执行）、`running`、`done`。
- 需求派生 `phase`：`pending / running / ready_to_split / tasks / review_pending / reviewing / passed / changes_requested / rework / blocked / no_split`；最新审查结论为 `blocked` 且 epoch 未推进时显示「审查阻塞」。

### 3.2 流转规则

- 创建需求：写需求 + review 卡（粒度不是 `none` 时；`kind: review`，休眠）→ 未设未来定时则立即启动需求会话并设为 `read-only`，需求转 `running`；设了未来 `scheduleAt` 则先保持 `pending`，到点由扫描器启动。粒度 `none` 不建 review，需求完成后直接 `no_split`。
- 需求会话 `turn/end` 成功 → 只清 `sessionError`、记 `lastSessionAt`，状态保持 `running`（支持多轮沟通）；失败 → 记录 `sessionError`。需求完成由用户手动确认（或工具），不随会话结束自动完成。
- 需求会话产出草稿：`liteboard_save_task_drafts` 整体替换 `taskDrafts`；拆卡用 `draftId` 时标题/说明/文档默认取草稿，同一草稿只能拆一张卡（重复拆 409）。
- 直接拆卡：`POST /requirements/:id/split`（工具 `liteboard_split_tasks`）按草稿直接建卡；不传 `draftIds` 时拆全部未拆草稿，已拆过的草稿跳过，全部已拆则 409。需求若尚未完成，会先自动置为 `done` 并写系统评论。看板草稿区默认整体收起，点「展开」查看全部草稿（不影响下方任务卡）；「选择拆卡…」勾选多张，单张「拆卡…」预选该草稿。
- 手动拆卡：`POST /tasks` 不再要求需求已完成；需求未完成时同样自动完成。
- 任务项目：任务卡有 `projectId`，缺省继承需求项目；`split`/手动建卡/草稿都可指定。任务会话 cwd：任务项目与需求项目相同且需求有工作树时用需求工作树，否则用该任务项目的路径。需求编辑中可从「不拆任务」改为其他粒度（自动补 review 卡）；已有普通任务时不能改回「不拆任务」。
- 开始任务：`pending → running`，先检查 `blockedBy` 中的前置任务是否全部 `done`，否则 409（「前置任务未完成，暂不能执行」）；通过后创建任务会话并设权限（任务卡 `permission` → 需求 `permission` → 默认 `workspace-write`）。完成：`running → done`，`completionEpoch + 1`。
- 模型：需求可设 `model`（需求会话模型）、`taskModel`（任务卡默认模型）、`reviewModel`（review 卡模型），三者相互独立、均可为空。任务卡可设 `model` 覆盖。解析优先级：任务卡实际模型 = 任务卡 `model` > 需求 `taskModel` > 需求 `model` > 看板/部署默认；review 卡实际模型 = 需求 `reviewModel` > 需求 `model` > 看板/部署默认。创建/更新需求时若传了模型，必须在 `sessionController.modelCatalog()` 的清单内（provider/model/reasoningEffort 均校验），否则 400 且不落库；清单不可用返回 503。`GET /models` 代理同一份清单，供前端选择。
- 分支与工作树：创建需求时 `createBranch: true` 才执行；要求项目路径是 git 仓库，`branch` 缺省为 `liteboard/<slug>-<需求id>`，工作树放 `$DSH_HOME/dsh-lite-kanban-worktrees/<需求id>`；同一项目的需求/任务会话 cwd 优先用 `worktreePath`，跨项目任务用各自项目路径。创建失败直接 400，需求不落库。
- 自动开始：需求 `autoStart: true` 时，`split`、`complete_requirement`、任务会话 `turn/end` 后调用 `pumpAutoStarts`（200ms 防抖），按 `order` 启动依赖已满足的第一张 `pending` 任务；已有 `running` 任务时不并发启动，且同一项目同时只允许一个自动任务运行（项目级串行锁，避免多需求同时改同一目录）。任务会话结束时只有该任务已是 `done`（即 agent 显式调用过 `liteboard_complete_task`）才继续下一张；成功结束但未调用完成工具、或执行失败时，任务退回 `pending`、写入 `needsAttention` 并停止接续，不自动重试；插件启动 1.5s 后会对账一次，恢复重启前未接续的自动任务。
- 定时执行：进程内每 15s 扫描 `scheduleAt` 已到且 `scheduleFiredAt` 为空的需求；`pending` 启动需求会话，`done` 启动依赖满足的任务；`running` 跳过。失败不标记触发，`scheduleAttempts + 1` 并写 `scheduleError`，最多 3 次；成功才置 `scheduleFiredAt` 并清空错误。需求更新重新设置定时会重置计数；看板可「取消定时」。
- 前置依赖：`blockedBy` 只允许同需求的普通任务，最多 30 个、去重、不能依赖自己，更新时沿依赖链检出循环（400）；任务卡默认折叠，前置未完成时显示 🔒 且「开始执行」禁用。
- 重开：`done → running` 需填原因，写评论，`completionEpoch + 1`。
- 调整：`adjust` 把任务置回 `running`、写系统评论、`version + 1`，再把调整内容发送到原任务会话：优先复用 live handle，其次 `agents.resume`，最后新建；发送失败只记录 `sessionError`，任务保持 running。
- 自动审查：普通卡 ≥ 1 且全部 `done`，review 不在 `running`，且 `completionEpoch > latestReview.epoch` 时启动 review 会话。
- review 会话结束但未提交结论 → review 回 `pending`，可重跑或手动提交。
- 提交结论：`pass | changes_requested | blocked`，写回 review 卡 `review` 字段、系统评论与需求 `latestReview`；`pass` 使需求 `phase = passed`；`blocked` 且 epoch 未推进时 `phase = blocked`（「审查阻塞」），重开/调整任务推进 epoch 后恢复审查流程。
- 删除需求：默认因有任务卡返回 409；`withTasks: true` 时连同普通任务卡与 review 卡一起软删，并释放所有相关会话 handle；工作树按既有逻辑清理，分支保留。

## 4. HTTP 契约

统一返回 `{ ok: true, value }` 或 `{ ok: false, error: { code, message, currentVersion? } }`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/dsh-lite-kanban/state` | 需求（带 phase）+ 任务卡 + 项目 + revision |
| GET | `/dsh-lite-kanban/projects` | 当前 DSH workspace 列表 |
| GET | `/dsh-lite-kanban/models` | 模型目录（provider/group/model/reasoning） |
| POST | `/dsh-lite-kanban/enhance` | 需求草稿扩写（`{ draft, model? }`，返回 `{ text }`；插件自带，不依赖外部插件） |
| POST | `/dsh-lite-kanban/requirements` | 创建需求（可带 granularity/model/taskModel/reviewModel/autoStart/scheduleAt/createBranch/branch） |
| GET | `/dsh-lite-kanban/requirements/:id` | 需求 + 任务 + review |
| POST | `/dsh-lite-kanban/requirements/:id/update` | 修改需求（标题/说明/需求文档/粒度/模型/taskModel/reviewModel/permission/autoStart/scheduleAt；有任务卡时禁换项目） |
| POST | `/dsh-lite-kanban/requirements/:id/start` | 重新执行需求会话 |
| POST | `/dsh-lite-kanban/requirements/:id/complete` | 手动标记需求完成 |
| POST | `/dsh-lite-kanban/requirements/:id/delete` | 软删除需求（有任务卡时 409；`withTasks: true` 级联删除任务卡） |
| POST | `/dsh-lite-kanban/requirements/:id/review` | 提交审查结论 |
| POST | `/dsh-lite-kanban/requirements/:id/review-start` | 手动触发审查 |
| POST | `/dsh-lite-kanban/requirements/:id/drafts` | 保存任务拆卡草稿 |
| POST | `/dsh-lite-kanban/requirements/:id/split` | 按草稿直接拆卡（可带 `draftIds`；需求未完成会自动完成） |
| POST | `/dsh-lite-kanban/tasks` | 拆任务卡（可带 `draftId` / `projectId`；需求未完成会自动完成；不拆任务粒度 409） |
| GET | `/dsh-lite-kanban/tasks/:id` | 任务详情 |
| POST | `/dsh-lite-kanban/tasks/:id/update` | 修改任务（可改 `permission`，仅限待执行卡） |
| POST | `/dsh-lite-kanban/tasks/:id/adjust` | 把调整内容发送到任务会话并重开 |
| POST | `/dsh-lite-kanban/tasks/:id/start` | 开始任务并建会话 |
| POST | `/dsh-lite-kanban/tasks/:id/complete` | 标记任务完成 |
| POST | `/dsh-lite-kanban/tasks/:id/reopen` | 重开任务 |
| POST | `/dsh-lite-kanban/tasks/:id/delete` | 软删除任务 |
| POST | `/dsh-lite-kanban/tasks/:id/comment` | 追加评论 |
| GET | `/dsh-lite-kanban/events` | SSE：`hello` + `state` + 心跳 |

请求体上限 256 KiB。

写接口（POST）要求请求头 `x-liteboard-client: 1` 且 `content-type` 为 JSON，否则 403 / 415；若带 `Origin`，必须与请求 `Host` 同源（或命中环境变量 `DSH_LITE_KANBAN_ORIGIN` 的逗号分隔白名单），否则 403。GET/SSE 只做同源校验。该约束用于阻止本机其它网页或进程直接改写看板，不等同于登录鉴权。

删除需求时默认执行 `git worktree remove --force` + `worktree prune` 清理该需求的工作树，创建时新建的分支保留；请求体 `keepWorktree: true` 可跳过清理。删除任务卡前会检查是否有同需求任务通过 `blockedBy` 依赖它，有则 409。

## 5. 会话编排

- 每个需求/任务/审查会话在创建时同时写 `sessionLinks`，`session/event` 的 `turn/end` 按 `sessionId` 找到归属结算。
- `agents.create({ sessionId, meta: { cwd }, agentOptions: { provider, model } })`；`cwd`：任务项目===需求项目且需求有 `worktreePath` 时用工作树，否则用任务项目路径（需求会话用需求项目/工作树）；模型按任务 → 需求 taskModel → 需求 model → 默认，审查会话按需求 reviewModel → 需求 model → 默认。
- 需求会话建好后 `permissionPresets.set(session, 'read-only')` 强制只读；任务会话建好后按「任务卡 `permission` → 需求 `permission` → `workspace-write`」设置，审查会话固定 `workspace-write`；权限服务不可用时退化为提示词约束（`danger-full-access` 需显式选择，且定时/自动接续同样沿用卡上权限）。
- 会话创建统一组合 DSH 默认 agent preset：`agentPresets.resolve(undefined)` 取默认 preset，`meta.agentPreset` 记录到会话头，`setup` 中 `agentPresets.mount` 挂载工具与人格；`resume` 同样挂载。缺 preset 服务时退化为裸宿主组合（只有插件工具），因此该服务不可用时任务会话会缺 `read/edit/pwsh`。
- 启动一轮：先 `agent.inject(...)` 写插件上下文行（`source.kind = 'dsh-lite-kanban'`），再 `agent.followup(...)` 写正文并唤醒。
- 需求会话可多次唤醒做多轮沟通；**turn/end 后不 dispose 需求会话 handle**，保持 live，GUI 继续发消息时由会话控制器复用同一 Agent；任务/审查会话是一次性的，dispose 延迟到事件回调之后（`setTimeout 0`），避免在 loop 派发事件时等待自身退出。
- 任务 framing 自动带需求文档前 6000 字与任务文档前 8000 字，审查正文带需求文档前 8000 字与各任务文档前 2000 字；调整 framing 额外标注「任务调整」。
- 看板跳会话：客户端优先 `uiWorkspace.openSession(id)`，回退 `sessions.open(id)`，成功后 `layout.selectPanel(null)` 关闭看板。
- 失败会把状态退回 `pending` 并记录错误，任务还会追加系统评论。
- 需求列表按项目（DSH workspace）分组渲染；创建需求时单句说明可调用插件自带 `POST /dsh-lite-kanban/enhance` 扩写（使用所选模型或 DSH 默认模型），失败按原文创建。

## 6. Agent 工具

- 统一 `liteboard_` 前缀，避免与 `taskboard_*` 冲突。
- 读接口返回文本摘要；写接口要求 `ifVersion` 防止覆盖。
- `liteboard_create_requirement` 会真实创建需求会话（只读），可传 `granularity`、需求会话模型 `modelProvider`/`modelName`、任务卡模型 `taskModelProvider`/`taskModelName`/`taskModelReasoningEffort`、review 卡模型 `reviewModelProvider`/`reviewModelName`/`reviewModelReasoningEffort`；需求级模型参数 provider 与 model 必须同时提供，只传一个会报错，两个都传空字符串表示清空。`liteboard_update_requirement` 写需求文档/粒度/三类模型；`liteboard_save_task_drafts` 写拆卡草稿（每项可带 `projectId`）；`liteboard_split_tasks` 按草稿直接拆卡（可传 `draftIds`，需求未完成会自动完成），任务卡默认继承需求 `taskModel`；`liteboard_create_task` 可用 `draftId` 从草稿拆卡、可带 `blockedBy` / `projectId`；`liteboard_update_task` 写任务文档、前置依赖与项目；`liteboard_adjust_task` 把调整内容发回任务会话；`liteboard_review_submit` 用于审查会话写回结论。
- 需求/任务说明统一走 `content` 参数（`liteboard_create_requirement` / `liteboard_update_requirement` / `liteboard_create_task` / `liteboard_update_task`）：参数若叫 `description` 会与 function calling 顶层的 `description` 字段撞名，桥接层把参数定义对象当成 description 后上游校验报 `not of type "string"`；旧 `description` 入参仍兼容。

## 7. 主题与样式

- 优先使用 shell 的 `--dsw-*` 变量并提供浅色回退值；`body[data-ds-dark-theme]` 切换暗色回退。
- 类名统一 `dlk-` 前缀，避免污染全局样式。

## 8. 已知限制与后续

- 需求完成由用户确认（会话结束不自动完成，以便多轮沟通）；用户直接拆卡时需求会自动完成。任务只有在会话显式调用 `liteboard_complete_task` 后才算完成；会话结束未调用完成工具或执行失败时退回 `pending`、写 `needsAttention`，不自动推进下一张，需人工确认后重跑或手动完成。
- 需求会话只读是「permissionPresets 强制 + 提示词约束」双保险；权限服务缺失时只能靠提示词约束。
- 拆卡草稿由需求会话产出，同一草稿只能拆一张卡；草稿不随需求文档自动生成，需会话调用工具或人工补写。粒度 `none` 的需求没有 review 卡与草稿区，完成后直接 `no_split`。
- 调整发送复用原任务会话（live → resume → 新建）；原会话不可恢复时会新建，旧会话记入 `sessionHistory`。
- 需求会话保活依赖 DSH 的 `ctx.agents.get`/会话控制器复用 live Agent；插件卸载或删除需求时会释放对应 handle。
- 单句 AI 扩写由插件自身完成：`POST /dsh-lite-kanban/enhance` 通过 `ctx.llm.prepareCall` 调用所选模型或默认模型，不依赖 `dsh-prompt-rewriter`；模型不可用时按钮报错、创建仍按原文走。
- 审查会话结论依赖 Agent 调工具或用户手动提交，没有对 diff 的自动采集。
- 仅整列拖拽，无列内排序；左侧需求列表支持关键词搜索；无批量操作。
- 单用户本地，无鉴权/CSRF（与现有本地插件一致）；数据备份与版本迁移只覆盖主文件与 `.bak`，不做多副本。
- 后续：执行日志、列内排序、i18n、Release 打包、需求会话空闲回收。
