# 需求级模型字段 · 接口说明（供前端联调）

需求任务看板新增两个需求级、相互独立的可选模型字段：

| 字段 | 含义 | 作用范围 |
| --- | --- | --- |
| `taskModel` | 任务卡模型 | 需求下新建 / 拆出的任务卡未单独指定模型时，作为默认执行模型 |
| `reviewModel` | review 卡模型 | 该需求自动生成 review 卡时，作为审查会话执行模型 |

两者都可与需求会话模型 `model` 不同，也可彼此不同；均为选填，`null` 表示未指定。

## 1. 数据结构

```json
{
  "provider": "magpie",
  "model": "opencode-go/deepseek-v4.1-flash",
  "reasoningEffort": "high"
}
```

- `provider`、`model`：必填非空字符串。
- `reasoningEffort`：可选；若模型声明了可用推理强度，则必须是其中之一。
- 字段整体可为 `null`（未指定）或省略（创建时不设置）。
- 服务端只接受对象或 JSON 字符串形式；字段缺省为 `null`。

## 2. 创建需求

`POST /dsh-lite-kanban/requirements`

请求体新增：

```json
{
  "title": "示例需求",
  "projectId": "<workspace id>",
  "model": { "provider": "magpie", "model": "opencode-go/deepseek-v4.1-flash" },
  "taskModel": { "provider": "deepseek-account", "model": "deepseek-chat", "reasoningEffort": "high" },
  "reviewModel": null
}
```

- `taskModel` / `reviewModel` 可同时传、只传一个或不传。
- 校验通过后与需求一起持久化；不合法时返回 400，且不会创建需求（不会留下半成品，也不会创建分支/工作树）。
- 模型清单不可用（`sessionController.modelCatalog()` 无分组）时返回 503。

## 3. 更新需求

`POST /dsh-lite-kanban/requirements/:id/update`

```json
{
  "ifVersion": 3,
  "taskModel": { "provider": "deepseek-account", "model": "deepseek-chat" },
  "reviewModel": { "provider": "magpie", "model": "opencode-go/deepseek-v4.1-flash" }
}
```

- 字段缺省 = 不修改；传 `null` = 清空为未指定。
- 有需求编辑权限者才可提交；服务端按 `ifVersion` 做版本校验（409 版本冲突）。
- 与创建相同，先校验清单再写库。

## 4. 读取需求

- `GET /dsh-lite-kanban/state`：每条需求都带 `taskModel`、`reviewModel`；旧需求为 `null`。
- `GET /dsh-lite-kanban/requirements/:id`：同上，并带任务卡与 review 卡。
- 工具 `liteboard_get_requirement` 文本输出「需求会话模型 / 任务卡模型 / review 卡模型」三行，空值显示「未指定（按默认继承）」。

## 5. 校验与错误

| 场景 | HTTP | 文案示例 |
| --- | --- | --- |
| provider/model 缺失或不完整 | 400 | `任务卡模型：模型必须同时包含 provider 与 model` |
| provider 不可路由 | 400 | `任务卡模型的模型提供商不可用：xxx` |
| provider/model 不在清单 | 400 | `任务卡模型不在可选模型清单内：p / m` |
| reasoningEffort 不在该模型清单 | 400 | `review 卡模型的推理强度不可用：xxx` |
| 模型清单整体不可用 | 503 | `无法校验任务卡模型：当前模型清单不可用，请稍后重试` |

错误文案始终点明是「任务卡模型」还是「review 卡模型」。留空不校验、不报错。

## 6. 执行模型解析优先级

- 任务卡实际执行模型：任务卡自身 `model` > 需求 `taskModel` > 需求 `model` > 看板/部署默认。
- review 卡实际执行模型：需求 `reviewModel` > 需求 `model` > 看板/部署默认。
- 需求会话本身仍使用需求 `model`，不受影响。

## 7. 兼容性

- 历史需求没有这两个字段，读取按 `null` 处理，行为与旧版一致。
- 已存在的任务卡与已生成的 review 卡不会被追溯改写。
- 未使用该能力时，创建/执行流程与旧版一致。
- `taskModel` 只在「新建任务卡 / 拆卡」时写入新卡；后续修改需求 `taskModel` 不会回填已有任务卡。
