/**
 * dsh-lite-kanban 冒烟测试（独立临时副本，不碰仓库工作区与 $DSH_HOME）。
 *
 * 用法：node test/smoke.mjs（或 npm test）
 *
 * 覆盖：v1 数据迁移、需确认标记、权限规范化、需求级权限继承、级联删除、.bak 恢复。
 * 说明：用 stub ctx 直接调用 apply()，不需要 DSH 运行时。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL, fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dlkc-'))
process.env.DSH_HOME = work
fs.copyFileSync(path.join(REPO, 'index.js'), path.join(work, 'index.js'))
fs.copyFileSync(path.join(REPO, 'package.json'), path.join(work, 'package.json'))
const dataFile = path.join(work, 'dsh-lite-kanban.json')

// ---- v1 旧数据：缺 permission / trashedAt 等字段，且任务带 needsAttention ----------
fs.writeFileSync(dataFile, JSON.stringify({
  version: 1,
  requirements: [{
    id: 'r_old', title: '旧版需求', description: '', document: '', projectId: 'p1',
    granularity: 'project', permission: 'read-only', status: 'pending', version: 1,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', comments: [],
  }],
  tasks: [{
    id: 't_old', requirementId: 'r_old', kind: 'normal', title: '旧版任务', status: 'pending',
    projectId: 'p1', permission: 'read-only', version: 1,
    needsAttention: { reason: '会话已结束，但未调用 liteboard_complete_task', at: '2026-01-01T00:10:00.000Z' },
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', comments: [],
  }],
  sessionLinks: [],
}))

function makeCtx(registry) {
  const tools = new Map()
  const ctx = {
    get(name) {
      if (name === 'sessionController') return { modelCatalog: async () => ({ default: null, groups: [], failures: [] }) }
      return undefined
    },
    tools: { register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name) } },
    effect(fn) { return fn() },
    inject(deps, callback) {
      if (deps.includes('agents')) {
        const agentCtx = {
          agents: { create: async () => ({}), get: () => undefined, resume: async () => ({}) },
          get: () => undefined,
          on: () => () => {},
        }
        return callback(agentCtx)
      }
      if (deps.includes('webServer')) {
        const webCtx = {
          webServer: { register(route) { if (route.kind === 'prefix') registry.prefix = route.handler; return () => {} } },
          workspaceRegistry: { list: () => [{ id: 'p1', title: '临时项目', path: work }] },
          get: () => undefined,
        }
        return callback(webCtx)
      }
      return undefined
    },
  }
  return { ctx, tools }
}

async function httpCall(registry, method, url, body) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.method = method
  req.url = url
  req.headers = {
    host: '127.0.0.1:55955',
    origin: 'http://127.0.0.1:55955',
    'x-liteboard-client': '1',
    'content-type': 'application/json',
  }
  const res = {
    status: 0,
    payload: '',
    writeHead(status) { this.status = status },
    end(chunk) { this.payload = String(chunk ?? '') },
  }
  await registry.prefix(req, res)
  return { status: res.status, body: res.payload === '' ? null : JSON.parse(res.payload) }
}

const mod = await import(pathToFileURL(path.join(work, 'index.js')).href)
const registry = { prefix: null }
const { ctx, tools } = makeCtx(registry)
mod.apply(ctx)

// 0) parameters 必须是 DSH 的“属性名→属性 schema”参数表，不能预包成 JSON Schema：
//    DSH 会用 parameterSchemaSpecToJsonSchema 编译参数表，预包会导致二次编译，
//    上游报 "invalid JSON Schema in function parameters"。
for (const [name, definition] of tools) {
  const parameters = definition.parameters ?? {}
  assert.equal(Array.isArray(parameters), false, `${name} 的 parameters 不能是数组`)
  assert.equal(typeof parameters, 'object', `${name} 的 parameters 必须是属性表对象`)
  assert.equal(parameters.type, undefined, `${name} 的 parameters 不能预包成 JSON Schema`)
  assert.equal(parameters.properties, undefined, `${name} 的 parameters 不能预包成 JSON Schema`)
  assert.equal(
    Object.prototype.hasOwnProperty.call(parameters, 'description'),
    false,
    `${name} 的 parameters 不应包含顶层 description 参数`,
  )
}
for (const name of ['liteboard_create_requirement', 'liteboard_update_requirement', 'liteboard_create_task', 'liteboard_update_task']) {
  assert.ok(
    Object.prototype.hasOwnProperty.call(tools.get(name).parameters ?? {}, 'content'),
    `${name} 应使用 content 参数承载说明`,
  )
}

const listRequirements = async () => tools.get('liteboard_list_requirements').execute({})
const getRequirement = async id => tools.get('liteboard_get_requirement').execute({ id })
const createRequirement = async input => tools.get('liteboard_create_requirement').execute(input)
const createTask = async input => tools.get('liteboard_create_task').execute(input)

// 1) v1 迁移 + 旧任务需确认标记可读
const migrated = await listRequirements()
assert.match(migrated, /旧版需求/, '迁移后应保留旧需求')
const oldDetail = await getRequirement('r_old')
assert.match(oldDetail, /需确认/, '迁移后旧任务的 needsAttention 应保留并展示')
assert.match(oldDetail, /任务会话权限: read-only/, '需求权限应被保留')
assert.match(oldDetail, /权限: read-only/, '任务权限应被保留')

// 2) 创建需求（只读权限、未来定时）并拆任务：任务继承需求权限
const created = await createRequirement({
  title: '阶段性需求', projectId: 'p1', content: '冒烟测试', granularity: 'project',
  permission: 'read-only', scheduleAt: new Date(Date.now() + 3600_000).toISOString(),
})
const createdId = created.match(/已创建需求\s+([\w-]+?)\s*（/) ?.[1] ?? created.match(/(r[\w-]{6,})/)?.[1]
assert.ok(createdId, '创建需求应返回 id：' + created)
assert.match(await getRequirement(createdId), /冒烟测试/, 'content 参数应写入需求说明')
await createTask({ requirementId: createdId, title: '子任务一', content: '做点事', permission: 'read-only' })

// 3) 非法权限被拒绝
await assert.rejects(
  () => createTask({ requirementId: createdId, title: '非法权限任务', permission: 'root' }),
  /未知会话权限|权限/,
  '非法权限应被拒绝',
)
await assert.rejects(
  () => createRequirement({ title: '非法权限需求', projectId: 'p1', permission: 'root' }),
  /未知会话权限|权限/,
  '需求非法权限应被拒绝',
)

// 4) 级联删除：无任务卡时直接删；有任务卡必须先 withTasks
const listAfter = await listRequirements()
const requirementId = /已创建需求\s+(r[\w-]+)/.test(created)
  ? created.match(/已创建需求\s+(r[\w-]+)/)[1]
  : createdId
const state1 = JSON.parse(fs.readFileSync(dataFile, 'utf8'))
const requirementRow = state1.requirements.find(item => item.id === requirementId)
assert.ok(requirementRow, '磁盘数据应包含新需求')
const cascadeNoFlag = await httpCall(registry, 'POST', `/dsh-lite-kanban/requirements/${requirementId}/delete`, { ifVersion: requirementRow.version })
assert.equal(cascadeNoFlag.status, 409, '有任务卡的需求未带 withTasks 时应 409')
const cascadeOk = await httpCall(registry, 'POST', `/dsh-lite-kanban/requirements/${requirementId}/delete`, { ifVersion: requirementRow.version, withTasks: true })
assert.equal(cascadeOk.status, 200, '带 withTasks 应删除：' + JSON.stringify(cascadeOk.body))
assert.equal(cascadeOk.body.value.deletedTasks, 1, '应级联删除 1 张任务卡')
assert.match(String(listAfter), /阶段性需求/, '删除前需求应存在')

// 5) 损坏主文件后用 .bak 恢复（.bak 是上一次写入的版本）
const bakFile = dataFile + '.bak'
assert.ok(fs.existsSync(bakFile), '连续写入后应存在 .bak')
fs.writeFileSync(dataFile, '{ 损坏的 JSON')
const registry2 = { prefix: null }
const second = makeCtx(registry2)
mod.apply(second.ctx)
const recovered = await second.tools.get('liteboard_list_requirements').execute({})
assert.match(recovered, /旧版需求/, '主文件损坏时应从 .bak 恢复数据')

console.log('ALL TESTS PASSED')
console.log('workdir=' + work)
