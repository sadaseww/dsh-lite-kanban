/**
 * 需求任务看板（dsh-lite-kanban）Host 半插件。
 *
 * 模型（B 方案）：需求 → 需求会话 → 拆任务卡 → 每卡一个会话 → 全部完成后
 * 由创建需求时同步生成的 review 任务卡进行审查。
 *
 * 职责：
 * - 在 $DSH_HOME 下维护一份本地 JSON 数据（requirements / tasks / sessionLinks）；
 * - 注册 /dsh-lite-kanban 前缀 HTTP 路由与 SSE 实时事件流；
 * - 通过 ctx.agents 创建需求/任务/审查会话，并监听 session/event 结算；
 * - 注册 liteboard_* Agent 工具，让会话语义上可以读写同一块看板。
 *
 * 客户端渲染在 ./client.js，通过 sidebar.panellist + main 槽位挂载。
 */

import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const name = 'dsh-lite-kanban'
export const inject = ['tools']

const ROUTE_PREFIX = '/dsh-lite-kanban'
const SSE_PATH = `${ROUTE_PREFIX}/events`
const URGENCIES = ['urgent', 'normal', 'relaxed']
const REQUIREMENT_STATUSES = ['pending', 'running', 'done']
const TASK_STATUSES = ['pending', 'running', 'done']
const VERDICTS = ['pass', 'changes_requested', 'blocked']
const GRANULARITIES = ['none', 'project', 'module', 'fine']
const GRANULARITY_LABELS = {
  none: '不拆任务',
  project: '按项目/端',
  module: '按模块',
  fine: '按功能点',
}
const MAX_BODY_BYTES = 256 * 1024
const SOURCE_KIND = 'dsh-lite-kanban'
/** 数据文件格式版本：新增字段只做向后兼容补齐，不再整表重置。 */
const DATA_VERSION = 2
/** 软删除实体保留时间：超过后启动时物理清理。 */
const TRASH_TTL_MS = 30 * 24 * 60 * 60 * 1000
const PERMISSIONS = ['read-only', 'workspace-write', 'danger-full-access']
/** 任务会话默认权限：够用且不越出项目目录；无人值守的自动/定时执行也沿用。 */
const DEFAULT_TASK_PERMISSION = 'workspace-write'

/** 数据文件：默认 $DSH_HOME/dsh-lite-kanban.json。 */
function dataFilePath() {
  const home = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
  return path.join(home, 'dsh-lite-kanban.json')
}

function httpError(status, message, extra = {}) {
  const error = new Error(message)
  error.status = status
  Object.assign(error, extra)
  return error
}

function nowIso() {
  return new Date().toISOString()
}

function newId(prefix) {
  return `${prefix}${randomUUID().replace(/-/g, '').slice(0, 10)}`
}

function normalizeTitle(value) {
  const title = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (title.length === 0) throw httpError(400, '标题不能为空')
  if (title.length > 200) throw httpError(400, '标题不能超过 200 个字符')
  return title
}

function normalizeDescription(value) {
  if (value === undefined || value === null) return ''
  const text = String(value)
  if (text.length > 5000) throw httpError(400, '描述不能超过 5000 个字符')
  return text
}

function normalizeDocument(value) {
  if (value === undefined || value === null) return ''
  const text = String(value)
  if (text.length > 20000) throw httpError(400, '需求文档不能超过 20000 个字符')
  return text
}

function normalizeModel(value) {
  if (value === undefined || value === null || value === '') return null
  let parsed = value
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      throw httpError(400, '模型参数必须是 { provider, model } 对象')
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw httpError(400, '模型参数必须是 { provider, model } 对象')
  }
  const provider = String(parsed.provider ?? '').trim()
  const model = String(parsed.model ?? '').trim()
  if (provider === '' || model === '') throw httpError(400, '模型必须同时包含 provider 与 model')
  const reasoningEffort = String(parsed.reasoningEffort ?? '').trim()
  return { provider, model, ...(reasoningEffort !== '' ? { reasoningEffort } : {}) }
}

/** 需求级模型字段：参数不合法时在文案里点明是「任务卡模型」还是「review 卡模型」。 */
function normalizeRequirementModel(value, label) {
  try {
    return normalizeModel(value)
  } catch (error) {
    if (Number.isInteger(error?.status)) throw httpError(error.status, `${label}：${error.message}`)
    throw error
  }
}

function formatModelRef(model) {
  if (model === null || model === undefined) return '未指定（按默认继承）'
  const effort = model.reasoningEffort ? `，推理强度 ${model.reasoningEffort}` : ''
  return `${model.provider} / ${model.model}${effort}`
}

function normalizeAutoStart(value) {
  return value === true || value === 'true' || value === 1 || value === '1'
}

function normalizeScheduleAt(value) {
  if (value === undefined || value === null || value === '') return null
  const time = typeof value === 'number' ? value : Date.parse(String(value))
  if (!Number.isFinite(time)) throw httpError(400, '定时执行时间不是合法时间')
  return Math.floor(time)
}

function normalizeBranchName(value) {
  const branch = String(value ?? '').trim()
  if (branch === '') return ''
  if (branch.length > 120) throw httpError(400, '分支名不能超过 120 个字符')
  if (!/^[A-Za-z0-9._/-]+$/.test(branch)) throw httpError(400, '分支名只能包含字母、数字、点、下划线、斜杠和短横线')
  if (branch.startsWith('-') || branch.startsWith('/') || branch.endsWith('/') || branch.includes('..') || branch.includes('//')) {
    throw httpError(400, '分支名格式不合法')
  }
  return branch
}

function projectSlug(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'requirement'
}

async function runGit(cwd, args) {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true, maxBuffer: 1024 * 1024 })
    return String(stdout ?? '').trim()
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error).trim()
    throw httpError(400, `git 操作失败：${detail.slice(0, 500)}`)
  }
}

async function gitSucceeds(cwd, args) {
  try {
    await execFileAsync('git', args, { cwd, windowsHide: true, maxBuffer: 1024 * 1024 })
    return true
  } catch {
    return false
  }
}

function normalizeGranularity(value) {
  if (value === undefined || value === null || value === '') return 'project'
  const granularity = String(value).trim()
  if (!GRANULARITIES.includes(granularity)) {
    throw httpError(400, `未知任务拆分粒度：${granularity}（可选 ${GRANULARITIES.join(' / ')}）`)
  }
  return granularity
}

function normalizeDrafts(value) {
  if (value === undefined || value === null) return []
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      throw httpError(400, `任务拆卡草稿必须是数组（收到字符串，且无法解析为 JSON：${value.slice(0, 120)}）`)
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) value = [value]
  if (!Array.isArray(value)) throw httpError(400, `任务拆卡草稿必须是数组（收到 ${typeof value}）`)
  return value.slice(0, 30).map(item => ({
    id: newId('d'),
    title: normalizeTitle(item?.title),
    description: normalizeDescription(item?.description),
    document: normalizeDocument(item?.document),
    projectId: normalizeProjectId(item?.projectId),
  }))
}

function normalizeBlockedBy(value, data, requirementId, selfId) {
  if (value === undefined || value === null) return []
  let list = value
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list)
    } catch {
      throw httpError(400, '前置任务必须是任务 id 数组')
    }
  }
  if (list !== null && typeof list === 'object' && !Array.isArray(list)) list = [list]
  if (!Array.isArray(list)) throw httpError(400, '前置任务必须是任务 id 数组')
  const ids = [...new Set(list.map(item => String(item).trim()).filter(Boolean))].slice(0, 30)
  const byId = new Map(data.tasks.map(task => [task.id, task]))
  for (const id of ids) {
    if (id === selfId) throw httpError(400, '任务不能依赖自己')
    const dependency = byId.get(id)
    if (dependency === undefined || dependency.trashedAt !== undefined) throw httpError(400, `前置任务不存在：${id}`)
    if (dependency.kind !== 'normal' || dependency.requirementId !== requirementId) {
      throw httpError(400, `前置任务必须属于同一需求的普通任务卡：${id}`)
    }
  }
  if (selfId) {
    const reaches = (fromId, targetId, seen = new Set()) => {
      if (fromId === targetId) return true
      if (seen.has(fromId)) return false
      seen.add(fromId)
      const current = byId.get(fromId)
      if (current === undefined || !Array.isArray(current.blockedBy)) return false
      return current.blockedBy.some(next => reaches(next, targetId, seen))
    }
    if (ids.some(id => reaches(id, selfId))) throw httpError(400, '前置任务存在循环依赖')
  }
  return ids
}

function normalizeProjectId(value) {
  if (value === undefined || value === null) return ''
  return String(value).trim()
}

function normalizeUrgency(value) {
  if (value === undefined || value === null || value === '') return 'normal'
  if (!URGENCIES.includes(value)) throw httpError(400, `未知紧急度：${String(value)}`)
  return value
}

function normalizeVerdict(value) {
  if (!VERDICTS.includes(value)) throw httpError(400, `未知审查结论：${String(value)}`)
  return value
}

/** 任务会话权限：需求级作为默认值，任务卡可单独覆盖。 */
function normalizePermission(value, fallback = DEFAULT_TASK_PERMISSION) {
  if (value === undefined || value === null || value === '') return fallback
  const permission = String(value).trim()
  if (!PERMISSIONS.includes(permission)) {
    throw httpError(400, `未知会话权限：${permission}（可选 ${PERMISSIONS.join(' / ')}）`)
  }
  return permission
}

function requireString(value, field) {
  const text = String(value ?? '').trim()
  if (text.length === 0) throw httpError(400, `${field}不能为空`)
  return text
}

function assertVersion(entity, rawVersion, label) {
  const version = Number(rawVersion)
  if (!Number.isInteger(version) || version !== entity.version) {
    throw httpError(409, `${label}已被更新，请刷新后重试`, { code: 'version_conflict', currentVersion: entity.version })
  }
}

function visibleTasks(data) {
  return data.tasks.filter(task => task.trashedAt === undefined)
}

function findRequirement(data, id, includeTrashed = false) {
  const requirement = data.requirements.find(item => item.id === id && (includeTrashed || item.trashedAt === undefined))
  if (requirement === undefined) throw httpError(404, '需求不存在或已删除')
  return requirement
}

function findTask(data, id, includeTrashed = false) {
  const task = data.tasks.find(item => item.id === id && (includeTrashed || item.trashedAt === undefined))
  if (task === undefined) throw httpError(404, '任务卡不存在或已删除')
  return task
}

function normalTasksOf(data, requirementId) {
  return visibleTasks(data).filter(task => task.requirementId === requirementId && task.kind === 'normal')
}

function reviewTaskOf(data, requirementId) {
  return visibleTasks(data).find(task => task.requirementId === requirementId && task.kind === 'review')
}

function buildReviewTask(requirementId, title, urgency = 'normal') {
  return {
    id: newId('t'),
    requirementId,
    kind: 'review',
    title: `审查：${title}`,
    description: '',
    status: 'pending',
    urgency,
    model: null,
    sessionId: '',
    sessionHistory: [],
    sessionError: '',
    order: 0,
    version: 1,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    comments: [],
    review: { round: 0, epoch: 0 },
  }
}

/** 需要拆卡但还没有 review 卡时补建一张（例如粒度从 none 改为 project）。 */
function ensureReviewTask(data, requirement, urgency = 'normal') {
  const existing = reviewTaskOf(data, requirement.id)
  if (existing !== undefined) return existing
  const review = buildReviewTask(requirement.id, requirement.title, urgency)
  data.tasks.push(review)
  requirement.reviewTaskId = review.id
  return review
}

/** 需求当前阶段（派生字段，供 UI 展示）。 */function requirementPhase(requirement, data) {
  if (requirement.trashedAt !== undefined) return 'deleted'
  if (requirement.status === 'pending') return 'pending'
  if (requirement.status === 'running') return 'running'
  if (requirement.granularity === 'none') return 'no_split'
  const review = reviewTaskOf(data, requirement.id)
  if (review?.status === 'running') return 'reviewing'
  const last = requirement.latestReview
  const normal = normalTasksOf(data, requirement.id)
  if (last?.verdict === 'pass' && normal.length > 0 && normal.every(task => task.status === 'done') && last.epoch >= requirement.completionEpoch) return 'passed'
  if (last?.verdict === 'blocked') {
    if (normal.some(task => task.status !== 'done')) return 'tasks'
    if (normal.length > 0 && last.epoch < requirement.completionEpoch) return 'review_pending'
    return 'blocked'
  }
  if (last?.verdict === 'changes_requested') {
    if (normal.some(task => task.status !== 'done')) return 'rework'
    if (normal.length > 0 && last.epoch < requirement.completionEpoch) return 'review_pending'
    return 'changes_requested'
  }
  if (normal.length === 0) return 'ready_to_split'
  if (normal.every(task => task.status === 'done')) return 'review_pending'
  return 'tasks'
}

function formatRequirement(requirement, data) {
  const phase = requirementPhase(requirement, data)
  return `${requirement.id} [${phase}] ${requirement.title}（v${requirement.version}）`
}

function formatTask(task) {
  const attention = task.needsAttention ? ' · 需确认' : ''
  return `${task.id} [${task.kind === 'review' ? 'review' : task.status}] ${task.title}（v${task.version}，会话 ${task.sessionId || '未创建'}${attention}）`
}

/** 把磁盘数据补齐到当前结构：旧版本只补缺失字段，不再整表重置。 */
function migrateData(parsed) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  if (!Array.isArray(parsed.requirements) || !Array.isArray(parsed.tasks)) return null
  const version = Number.isInteger(parsed.version) ? parsed.version : 0
  if (version > DATA_VERSION) return null
  const data = {
    requirements: parsed.requirements.filter(item => item !== null && typeof item === 'object'),
    tasks: parsed.tasks.filter(item => item !== null && typeof item === 'object'),
    sessionLinks: Array.isArray(parsed.sessionLinks)
      ? parsed.sessionLinks.filter(item => item !== null && typeof item === 'object' && typeof item.sessionId === 'string')
      : [],
  }
  for (const requirement of data.requirements) {
    if (typeof requirement.id !== 'string' || requirement.id === '') return null
    requirement.description = typeof requirement.description === 'string' ? requirement.description : ''
    requirement.document = typeof requirement.document === 'string' ? requirement.document : ''
    requirement.granularity = GRANULARITIES.includes(requirement.granularity) ? requirement.granularity : 'project'
    requirement.status = TASK_STATUSES.includes(requirement.status) ? requirement.status : 'pending'
    requirement.completionEpoch = Number.isFinite(requirement.completionEpoch) ? requirement.completionEpoch : 0
    requirement.latestReview = requirement.latestReview ?? null
    requirement.taskDrafts = Array.isArray(requirement.taskDrafts) ? requirement.taskDrafts : []
    requirement.sessionHistory = Array.isArray(requirement.sessionHistory) ? requirement.sessionHistory : []
    requirement.sessionError = typeof requirement.sessionError === 'string' ? requirement.sessionError : ''
    requirement.comments = Array.isArray(requirement.comments) ? requirement.comments : []
    requirement.autoStart = normalizeAutoStart(requirement.autoStart)
    requirement.scheduleAt = Number.isFinite(requirement.scheduleAt) ? requirement.scheduleAt : null
    requirement.scheduleFiredAt = requirement.scheduleFiredAt ?? null
    requirement.scheduleError = typeof requirement.scheduleError === 'string' ? requirement.scheduleError : ''
    requirement.permission = PERMISSIONS.includes(requirement.permission) ? requirement.permission : DEFAULT_TASK_PERMISSION
    requirement.model = requirement.model ?? null
    requirement.taskModel = requirement.taskModel ?? null
    requirement.reviewModel = requirement.reviewModel ?? null
    requirement.version = Number.isInteger(requirement.version) ? requirement.version : 1
  }
  let order = 0
  for (const task of data.tasks) {
    if (typeof task.id !== 'string' || task.id === '') return null
    task.kind = task.kind === 'review' ? 'review' : 'normal'
    task.status = TASK_STATUSES.includes(task.status) ? task.status : 'pending'
    task.blockedBy = Array.isArray(task.blockedBy) ? task.blockedBy : []
    task.sessionHistory = Array.isArray(task.sessionHistory) ? task.sessionHistory : []
    task.sessionError = typeof task.sessionError === 'string' ? task.sessionError : ''
    task.comments = Array.isArray(task.comments) ? task.comments : []
    task.needsAttention = task.needsAttention ?? null
    task.permission = PERMISSIONS.includes(task.permission) ? task.permission : null
    task.version = Number.isInteger(task.version) ? task.version : 1
    if (!Number.isFinite(task.order)) task.order = task.kind === 'review' ? 0 : (order += 1000)
  }
  return data
}

/** 物理清理超过保留期的软删除实体（默认 30 天）。 */
function pruneTrash(data) {
  const cutoff = Date.now() - TRASH_TTL_MS
  const stale = item => item?.trashedAt !== undefined && Date.parse(item.trashedAt) < cutoff
  const requirements = data.requirements.filter(item => !stale(item))
  const tasks = data.tasks.filter(item => !stale(item))
  const changed = requirements.length !== data.requirements.length || tasks.length !== data.tasks.length
  data.requirements = requirements
  data.tasks = tasks
  return changed
}

/** 启动对账：丢弃指向已不存在实体的会话链接。 */
function pruneSessionLinks(data) {
  const alive = new Set()
  for (const requirement of data.requirements) {
    if (requirement.sessionId) alive.add(requirement.sessionId)
    for (const entry of requirement.sessionHistory ?? []) if (entry?.sessionId) alive.add(entry.sessionId)
  }
  for (const task of data.tasks) {
    if (task.sessionId) alive.add(task.sessionId)
    for (const entry of task.sessionHistory ?? []) if (entry?.sessionId) alive.add(entry.sessionId)
  }
  const links = data.sessionLinks.filter(link => alive.has(link.sessionId))
  const changed = links.length !== data.sessionLinks.length
  data.sessionLinks = links
  return changed
}

class TaskStore {
  constructor(file) {
    this.file = file
    this.data = { requirements: [], tasks: [], sessionLinks: [] }
    this.revision = 0
    this.loaded = false
    this.queue = Promise.resolve()
    this.listeners = new Set()
  }

  async load() {
    if (this.loaded) return
    this.loaded = true
    const candidates = [this.file, `${this.file}.bak`]
    for (const candidate of candidates) {
      let raw
      try {
        raw = await fs.readFile(candidate, 'utf8')
      } catch (error) {
        if (error?.code !== 'ENOENT' && candidate === this.file) {
          console.warn(`[dsh-lite-kanban] 读取数据失败（${this.file}）：`, error?.message ?? error)
        }
        continue
      }
      try {
        const parsed = JSON.parse(raw)
        const loaded = migrateData(parsed)
        if (loaded === null) throw new Error('数据结构无法识别')
        this.data = loaded
        if (Number.isInteger(parsed?.revision)) this.revision = parsed.revision
        if (candidate !== this.file) {
          console.warn(`[dsh-lite-kanban] 主数据文件不可用，已从备份恢复：${candidate}`)
          await this.persist()
        }
        break
      } catch (error) {
        if (candidate === this.file) {
          const archive = `${this.file}.corrupt-${Date.now()}`
          try {
            await fs.rename(candidate, archive)
            console.warn(`[dsh-lite-kanban] 数据文件损坏，已备份为 ${archive}，尝试读取备份`)
          } catch {
            console.warn('[dsh-lite-kanban] 数据文件损坏且无法备份：', error?.message ?? error)
          }
        } else {
          console.warn('[dsh-lite-kanban] 备份数据同样不可用，将以空看板启动：', error?.message ?? error)
        }
      }
    }
    const prunedTrash = pruneTrash(this.data)
    const prunedLinks = pruneSessionLinks(this.data)
    if (prunedTrash || prunedLinks) await this.persist()
  }

  onChange(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  snapshot() {
    return {
      revision: this.revision,
      requirements: structuredClone(this.data.requirements),
      tasks: structuredClone(this.data.tasks),
      sessionLinks: structuredClone(this.data.sessionLinks),
    }
  }

  async run(mutator) {
    const job = async () => {
      await this.load()
      const result = mutator(this.data)
      this.revision += 1
      await this.persist()
      this.emit()
      return structuredClone(result)
    }
    const pending = this.queue.then(job, job)
    this.queue = pending.then(() => undefined, () => undefined)
    return pending
  }

  async persist() {
    await fs.mkdir(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.${process.pid}.tmp`
    const payload = { version: DATA_VERSION, revision: this.revision, ...this.data }
    await fs.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8')
    // 覆盖前保留上一份完整数据：主文件损坏时启动可回退。
    try {
      await fs.copyFile(this.file, `${this.file}.bak`)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    await fs.rename(tmp, this.file)
  }

  emit() {
    for (const listener of this.listeners) {
      try {
        listener({ revision: this.revision })
      } catch {
        // 单个订阅者异常不影响其它订阅者
      }
    }
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(httpError(413, '请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(httpError(400, '请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

const CLIENT_REQUEST_HEADER = 'x-liteboard-client'

/** 仅允许同源页面或显式配置的来源调用；写操作额外要求自定义请求头与 JSON。 */
function assertRequestAllowed(req, options = {}) {
  const origin = req.headers.origin
  if (origin !== undefined) {
    const expected = [`http://${req.headers.host ?? ''}`, `https://${req.headers.host ?? ''}`]
    const configured = String(process.env.DSH_LITE_KANBAN_ORIGIN ?? '')
      .split(',')
      .map(item => item.trim())
      .filter(Boolean)
    if (origin === 'null' || ![...expected, ...configured].includes(origin)) {
      throw httpError(403, '请求来源不被允许')
    }
  }
  if (options.mutating === true) {
    if (req.headers[CLIENT_REQUEST_HEADER] !== '1') throw httpError(403, '缺少看板客户端请求头')
    const contentType = String(req.headers['content-type'] ?? '')
    if (!contentType.toLowerCase().includes('application/json')) throw httpError(415, '请求体必须是 application/json')
  }
}

function sendError(res, error) {
  const status = Number.isInteger(error?.status) ? error.status : 500
  const body = {
    ok: false,
    error: {
      code: typeof error?.code === 'string' ? error.code : status === 500 ? 'internal_error' : 'invalid_input',
      message: error?.message ?? '服务器内部错误',
    },
  }
  if (error?.currentVersion !== undefined) body.error.currentVersion = error.currentVersion
  sendJson(res, status, body)
}

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
}

/** 判断一次 turn/end 是否以错误收尾（与 dsh-taskboard 的判定一致）。 */
function turnEndError(data) {
  if (typeof data !== 'object' || data === null) return undefined
  const reason = data.reason
  if (typeof reason !== 'object' || reason === null) return undefined
  if (reason.kind !== 'error') return undefined
  const message = reason?.error?.message
  return typeof message === 'string' && message.length > 0 ? message : '会话执行失败'
}

/** 会话运行时：负责建会话、发首轮消息、结算与清理。 */
class SessionRuntime {
  constructor(ctx, store) {
    this.ctx = ctx
    this.store = store
    this.handles = new Map()
    this.disposed = false
    this.presetId = undefined
    this.presetReady = undefined
  }

  get workspaceRegistry() {
    try { return this.ctx.get('workspaceRegistry') } catch { return undefined }
  }

  projectPath(projectId) {
    const workspace = this.workspaceRegistry?.get?.(projectId)
    if (workspace?.path) return workspace.path
    try {
      const fallback = this.ctx.get('workingDirectory')?.defaultDirectory
      if (typeof fallback === 'string' && fallback.length > 0) return fallback
    } catch {
      // 忽略
    }
    return process.cwd()
  }

  projectLabel(projectId) {
    try {
      const workspace = this.workspaceRegistry?.get?.(projectId)
      if (typeof workspace?.title === 'string' && workspace.title.length > 0) return workspace.title
    } catch {
      // 忽略
    }
    return projectId
  }

  projectList() {
    try {
      const list = this.workspaceRegistry?.list?.()
      if (Array.isArray(list)) {
        return list
          .filter(item => typeof item?.id === 'string' && item.id.length > 0)
          .map(item => ({ id: item.id, title: typeof item.title === 'string' ? item.title : item.id, path: item.path ?? '' }))
      }
    } catch {
      // 忽略
    }
    return []
  }

  modelOptions() {
    try {
      const selection = this.ctx.get('agentDefaultModel')?.currentSelection?.()
      if (selection?.provider !== undefined && selection?.model !== undefined) {
        return {
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort !== undefined ? { reasoningEffort: selection.reasoningEffort } : {}),
        }
      }
    } catch {
      // 忽略
    }
    return undefined
  }

  /** 组合 DSH 默认 agent preset：没有它，程序化会话只有插件工具，没有 read/edit/pwsh。 */
  async ensurePreset() {
    if (this.presetReady !== undefined) return this.presetReady
    this.presetReady = (async () => {
      try {
        const presets = this.ctx.get('agentPresets')
        if (presets === undefined || typeof presets.resolve !== 'function') return undefined
        const resolved = await presets.resolve(this.presetId)
        if (resolved === undefined || typeof resolved.id !== 'string') return undefined
        return {
          agentPreset: resolved.id,
          setup: async agentCtx => {
            await presets.mount(agentCtx, resolved.id)
          },
        }
      } catch (error) {
        console.warn('[dsh-lite-kanban] 组合 agent preset 失败，将使用裸宿主组合：', error?.message ?? error)
        return undefined
      }
    })()
    return this.presetReady
  }

  async createAgent({ sessionId, cwd, title, model: explicitModel }) {
    const agents = this.ctx.agents
    if (agents === undefined || typeof agents.create !== 'function') {
      throw httpError(503, '会话服务（ctx.agents）不可用')
    }
    const model = explicitModel ?? this.modelOptions()
    const composition = await this.ensurePreset()
    const handle = await agents.create({
      sessionId,
      meta: { cwd, ...(composition !== undefined ? { agentPreset: composition.agentPreset } : {}) },
      ...(model !== undefined ? { agentOptions: model } : {}),
      ...(composition !== undefined ? { setup: composition.setup } : {}),
    })
    try {
      const workspace = this.workspaceRegistry?.get?.(this.currentProjectId)
      if (typeof workspace?.attachSession === 'function') await workspace.attachSession(sessionId)
    } catch {
      // 会话挂载失败不影响运行
    }
    try {
      const sessions = this.ctx.get('sessions')
      const sessionTitle = this.ctx.get('sessionTitle')
      const session = sessions?.get?.(sessionId)
      if (session !== undefined && typeof sessionTitle?.rename === 'function') sessionTitle.rename(session, title)
    } catch {
      // 标题重命名失败不影响运行
    }
    this.handles.set(sessionId, handle)
    return handle
  }

  /** 需求会话强制只读：只产出需求文档与拆卡草稿，不允许改代码。 */
  setSessionPermission(sessionId, permission) {
    try {
      const sessions = this.ctx.get('sessions')
      const presets = this.ctx.get('permissionPresets')
      const session = sessions?.get?.(sessionId)
      if (session !== undefined && typeof presets?.set === 'function') presets.set(session, permission)
    } catch {
      // 权限服务不可用时退化为提示词约束
    }
  }

  async startRequirement(requirementId) {
    const snapshot = this.store.snapshot()
    const requirement = findRequirement(snapshot, requirementId)
    this.currentProjectId = requirement.projectId
    const sessionId = newId('s')
    const cwd = requirement.worktreePath || this.projectPath(requirement.projectId)
    const title = `需求：${requirement.title}`
    const handle = await this.createAgent({ sessionId, cwd, title, model: requirement.model ?? null })
    this.setSessionPermission(sessionId, 'read-only')
    await this.store.run(data => {
      const current = findRequirement(data, requirementId)
      if (current.sessionId) current.sessionHistory.push({ sessionId: current.sessionId, replacedAt: nowIso() })
      current.sessionId = sessionId
      current.status = 'running'
      current.sessionError = ''
      current.startedAt = current.startedAt || nowIso()
      current.updatedAt = nowIso()
      current.version += 1
      data.sessionLinks.push({ sessionId, kind: 'requirement', requirementId, title, createdAt: nowIso() })
    })
    this.send(handle, {
      framing: [
        '[需求任务看板 · 需求会话]',
        `需求：${requirement.title}`,
        requirement.projectId ? `项目：${requirement.projectId}` : '',
        `任务拆分粒度：${GRANULARITY_LABELS[requirement.granularity] ?? requirement.granularity ?? '按项目/端'}`,
        '这是可多轮沟通的需求会话，并被强制设为只读：禁止修改任何代码或文件，只产出需求文档与任务拆卡草稿。',
        requirement.granularity === 'none'
          ? '本需求设置为「不拆任务」：不要保存拆卡草稿、不要拆任务卡；讨论稳定后只写需求文档，需求完成后直接通过。'
          : requirement.granularity === 'module'
            ? '拆卡要求：按模块拆分，每个可独立开发和验收的模块一张任务卡；标题写清模块名，不要按单个函数或单个接口拆。'
            : requirement.granularity === 'fine'
              ? '拆卡要求：按功能点拆分，每个可独立验收的功能点一张任务卡；标题写清功能点，不要按单个函数拆。'
              : '拆卡要求：按项目/端拆分。一个前端、一个后端、一个 H5 等每个独立项目/端各自一张任务卡，不要把多个端混在一张卡里；每张卡在 projectId 写所属项目 id。可用项目见下方列表。',
        this.projectList().length > 0
          ? `可用项目（保存草稿时用 projectId 指定）：\n${this.projectList().map(item => `- ${item.id} | ${item.title}`).join('\n')}`
          : '',
        '讨论稳定后，先调用工具 liteboard_update_requirement 把最终需求文档写入 document 字段（界面也可编辑），后续拆任务卡以它为依据。',
        requirement.granularity === 'none'
          ? ''
          : '再调用工具 liteboard_save_task_drafts 保存任务拆卡草稿：每项包含 title、projectId（可选，跨项目时必填）与可直接执行的 document；用户可在界面上直接拆卡。',
        requirement.granularity === 'none'
          ? ''
          : '用户明确要求直接拆卡时，调用工具 liteboard_split_tasks 按草稿拆任务卡（会把需求自动标记完成；可传 draftIds 只拆部分）。不要用 liteboard_create_task 逐张建卡。',
        '任务完成后若用户要求调整：先与用户确认调整内容，再调用工具 liteboard_adjust_task 把调整内容直接发送到对应任务会话。',
        '需求是否完成由用户确认；除用户要求直接拆卡外，不要自行把需求标记完成。',
      ].filter(Boolean).join('\n'),
      body: requirement.description || `请先整体执行需求：${requirement.title}`,
    })
    return sessionId
  }

  async startTask(taskId) {
    const snapshot = this.store.snapshot()
    const task = findTask(snapshot, taskId)
    const requirement = findRequirement(snapshot, task.requirementId)
    if (task.kind !== 'normal') throw httpError(400, 'review 任务卡由系统启动')
    const taskProjectId = task.projectId || requirement.projectId
    const useRequirementWorktree = taskProjectId === requirement.projectId && Boolean(requirement.worktreePath)
    this.currentProjectId = taskProjectId
    const sessionId = newId('s')
    const cwd = useRequirementWorktree ? requirement.worktreePath : this.projectPath(taskProjectId)
    const title = `任务：${task.title}`
    // 先原子地把任务置为执行中，再做可能较慢的会话创建：避免自动串行在创建窗口内启动第二张卡。
    await this.store.run(data => {
      const current = findTask(data, taskId)
      if (current.status !== 'pending') throw httpError(409, '只有待执行的任务卡可以开始执行')
      current.status = 'running'
      current.sessionError = ''
      current.needsAttention = null
      current.startedAt = nowIso()
      current.finishedAt = undefined
      current.updatedAt = nowIso()
      current.version += 1
    })
    let handle
    try {
      handle = await this.createAgent({ sessionId, cwd, title, model: task.model ?? requirement.taskModel ?? requirement.model ?? null })
    } catch (error) {
      await this.store.run(data => {
        const current = findTask(data, taskId)
        if (current.status !== 'running') return undefined
        current.status = 'pending'
        current.startedAt = undefined
        current.sessionError = (error?.message ?? String(error)).slice(0, 500)
        current.updatedAt = nowIso()
        current.version += 1
        return undefined
      })
      throw error
    }
    this.setSessionPermission(sessionId, task.permission ?? requirement.permission ?? DEFAULT_TASK_PERMISSION)
    await this.store.run(data => {
      const current = findTask(data, taskId)
      if (current.sessionId) current.sessionHistory.push({ sessionId: current.sessionId, replacedAt: nowIso() })
      current.sessionId = sessionId
      current.sessionError = ''
      current.updatedAt = nowIso()
      current.version += 1
      data.sessionLinks.push({ sessionId, kind: 'task', requirementId: requirement.id, taskId, title, createdAt: nowIso() })
    })
    this.send(handle, {
      framing: [
        '[需求任务看板 · 任务会话]',
        `所属需求：${requirement.title}`,
        `任务卡：${task.title}`,
        `执行项目：${this.projectLabel(taskProjectId)}（${taskProjectId}）`,
        requirement.document ? `需求文档（拆卡依据，节选）：\n${String(requirement.document).slice(0, 6000)}` : '',
        task.document ? `任务文档（本卡可执行内容）：\n${String(task.document).slice(0, 8000)}` : '',
        '任务文档由会话产出与维护：需要补充时调用工具 liteboard_update_task 更新 document 字段；执行完成后调用工具 liteboard_complete_task。',
      ].filter(Boolean).join('\n'),
      body: task.document || task.description || `请执行任务：${task.title}`,
    })
    return sessionId
  }

  async startReview(requirementId) {
    const snapshot = this.store.snapshot()
    const requirement = findRequirement(snapshot, requirementId)
    const review = reviewTaskOf(snapshot, requirementId)
    if (review === undefined) throw httpError(409, '该需求缺少 review 任务卡')
    const normal = normalTasksOf(snapshot, requirementId)
    if (normal.length === 0 || normal.some(task => task.status !== 'done')) {
      throw httpError(409, '需求下的任务卡尚未全部完成')
    }
    const round = (requirement.latestReview?.round ?? 0) + 1
    const epoch = requirement.completionEpoch
    this.currentProjectId = requirement.projectId
    const sessionId = newId('s')
    const cwd = requirement.worktreePath || this.projectPath(requirement.projectId)
    const title = `审查：${requirement.title}`
    const handle = await this.createAgent({ sessionId, cwd, title, model: requirement.reviewModel ?? requirement.model ?? null })
    this.setSessionPermission(sessionId, 'workspace-write')
    await this.store.run(data => {
      const current = findRequirement(data, requirementId)
      const currentReview = reviewTaskOf(data, requirementId)
      currentReview.sessionId = sessionId
      currentReview.status = 'running'
      currentReview.sessionError = ''
      currentReview.startedAt = currentReview.startedAt || nowIso()
      currentReview.review = { ...(currentReview.review ?? {}), round, epoch, startedAt: nowIso() }
      currentReview.updatedAt = nowIso()
      currentReview.version += 1
      current.updatedAt = nowIso()
      current.version += 1
      data.sessionLinks.push({ sessionId, kind: 'review', requirementId, taskId: currentReview.id, title, createdAt: nowIso() })
    })
    const taskLines = normal.map((task, index) => {
      const document = task.document ? `\n   任务文档：${String(task.document).slice(0, 2000)}` : ''
      return `${index + 1}. [${task.status}] ${task.title}\n   ${task.description || '（无描述）'}${document}`
    }).join('\n')
    this.send(handle, {
      framing: [
        '[需求任务看板 · 审查会话]',
        `需求：${requirement.title}`,
        '这是 review 任务卡会话：请审查需求下的全部任务卡成果。',
        '必须调用工具 liteboard_review_submit 提交结论（verdict=pass|changes_requested|blocked）；界面上也提供提交入口。',
      ].join('\n'),
      body: [
        requirement.description ? `需求说明：\n${requirement.description}` : '需求说明：（无）',
        requirement.document ? `需求文档：\n${String(requirement.document).slice(0, 8000)}` : '需求文档：（无）',
        '',
        `第 ${round} 轮审查，任务清单：`,
        taskLines,
      ].join('\n'),
    })
    return { sessionId, round }
  }

  /** 把需求会话产出的调整内容发送到任务会话：优先复用 live，其次 resume，最后新建。 */
  async ensureTaskSession(taskId, adjustment) {
    const snapshot = this.store.snapshot()
    const task = findTask(snapshot, taskId)
    const requirement = findRequirement(snapshot, task.requirementId)
    const taskProjectId = task.projectId || requirement.projectId
    const useRequirementWorktree = taskProjectId === requirement.projectId && Boolean(requirement.worktreePath)
    this.currentProjectId = taskProjectId
    let handle
    let sessionId = task.sessionId
    if (sessionId) {
      handle = this.handles.get(sessionId)
      if (handle === undefined) {
        try {
          const live = this.ctx.agents.get?.(sessionId)
          if (live !== undefined) handle = { agent: live }
        } catch {
          // 忽略，继续尝试 resume
        }
      }
      if (handle === undefined) {
        try {
          const model = task.model ?? requirement.taskModel ?? requirement.model ?? this.modelOptions()
          const composition = await this.ensurePreset()
          handle = await this.ctx.agents.resume({
            resumeSessionId: sessionId,
            ...(model !== undefined ? { agentOptions: model } : {}),
            ...(composition !== undefined ? { setup: composition.setup } : {}),
          })
          this.handles.set(sessionId, handle)
        } catch (error) {
          console.warn('[dsh-lite-kanban] 恢复任务会话失败，将新建会话：', error?.message ?? error)
        }
      }
    }
    if (handle === undefined) {
      sessionId = newId('s')
      const cwd = useRequirementWorktree ? requirement.worktreePath : this.projectPath(taskProjectId)
      const title = `任务：${task.title}`
      handle = await this.createAgent({ sessionId, cwd, title, model: task.model ?? requirement.taskModel ?? requirement.model ?? null })
      await this.store.run(data => {
        const current = findTask(data, taskId)
        if (current.sessionId) current.sessionHistory.push({ sessionId: current.sessionId, replacedAt: nowIso() })
        current.sessionId = sessionId
        current.sessionError = ''
        current.updatedAt = nowIso()
        current.version += 1
        data.sessionLinks.push({ sessionId, kind: 'task', requirementId: requirement.id, taskId, title, createdAt: nowIso() })
      })
    }
    const current = findTask(this.store.snapshot(), taskId)
    this.setSessionPermission(sessionId, current.permission ?? requirement.permission ?? DEFAULT_TASK_PERMISSION)
    this.send(handle, {
      framing: [
        '[需求任务看板 · 任务调整]',
        `所属需求：${requirement.title}`,
        `任务卡：${task.title}`,
        `执行项目：${this.projectLabel(taskProjectId)}（${taskProjectId}）`,
        requirement.document ? `需求文档（节选）：\n${String(requirement.document).slice(0, 6000)}` : '',
        current.document ? `任务文档（节选）：\n${String(current.document).slice(0, 8000)}` : '',
        '这是任务完成后的调整请求：请按下面的调整内容修改产出；完成后调用工具 liteboard_complete_task。',
      ].filter(Boolean).join('\n'),
      body: adjustment,
    })
    return sessionId
  }

  send(handle, { framing, body }) {
    const agent = handle?.agent
    if (agent === undefined) return
    agent.inject({
      id: `msg-lk-${randomUUID()}`,
      role: 'user',
      content: [{ type: 'text', text: framing }],
      source: { kind: SOURCE_KIND },
    })
    agent.followup({
      id: `msg-lk-${randomUUID()}`,
      role: 'user',
      content: [{ type: 'text', text: body }],
      source: { kind: 'user' },
    })
  }

  /** 处理 session/event：turn/end 时结算需求/任务，review 只记录状态。 */
  async onSessionEvent(sessionId, event) {
    if (this.disposed || event?.type !== 'turn/end') return
    const failure = turnEndError(event.data)
    const snapshot = this.store.snapshot()
    const link = [...snapshot.sessionLinks].reverse().find(item => item.sessionId === sessionId)
    if (link === undefined) return
    if (link.kind === 'requirement') {
      await this.settleRequirement(link.requirementId, sessionId, failure)
    } else if (link.kind === 'task') {
      await this.settleTask(link.taskId, sessionId, failure)
    } else if (link.kind === 'review') {
      await this.settleReview(link.requirementId, sessionId, failure)
    }
  }

  async settleRequirement(requirementId, sessionId, failure) {
    const result = await this.store.run(data => {
      const requirement = findRequirement(data, requirementId)
      if (requirement.status !== 'running' || requirement.sessionId !== sessionId) return undefined
      if (failure !== undefined) {
        requirement.sessionError = failure.slice(0, 500)
        requirement.version += 1
        return { ok: false }
      }
      requirement.sessionError = ''
      requirement.lastSessionAt = nowIso()
      requirement.updatedAt = nowIso()
      requirement.version += 1
      return { ok: true }
    })
    // 需求会话是多轮对话：结算后保持 live，GUI 继续发消息时可直接进入同一 Agent 的 inbox。
    if (result?.ok) this.deferRequirementSettled(requirementId)
    return result
  }

  async settleTask(taskId, sessionId, failure) {
    const result = await this.store.run(data => {
      const task = findTask(data, taskId)
      if (task.sessionId !== sessionId) return undefined
      // 任务只有两种可信终态：agent 显式调用 liteboard_complete_task（done），或失败/未完成退回待执行。
      if (task.status === 'done') {
        if (failure !== undefined) {
          task.comments.push({ id: newId('c'), author: 'system', body: `[系统] 任务已标记完成，但会话异常结束：${failure.slice(0, 300)}。已停止自动接续。`, createdAt: nowIso() })
          task.needsAttention = { reason: '会话异常结束，但任务卡已标记完成', at: nowIso() }
          task.updatedAt = nowIso()
          task.version += 1
          return { ok: true, requirementId: task.requirementId, stop: true }
        }
        return { ok: true, requirementId: task.requirementId, alreadyDone: true }
      }
      if (task.status !== 'running') return undefined
      if (failure !== undefined) {
        task.status = 'pending'
        task.sessionError = failure.slice(0, 500)
        task.needsAttention = { reason: `执行失败：${failure.slice(0, 200)}`, at: nowIso() }
        task.comments.push({ id: newId('c'), author: 'system', body: `[系统] 执行失败：${failure.slice(0, 300)}；任务卡已退回待执行。自动接续已停止。`, createdAt: nowIso() })
        task.updatedAt = nowIso()
        task.version += 1
        return { ok: false, requirementId: task.requirementId, stop: true }
      }
      // 会话正常结束却没有调用完成工具：不能视为完成，也不能自动重试。
      task.status = 'pending'
      task.sessionError = '会话已结束，但未调用 liteboard_complete_task'
      task.needsAttention = { reason: '会话结束但未调用完成工具，需人工确认', at: nowIso() }
      task.comments.push({ id: newId('c'), author: 'system', body: '[系统] 会话已结束但未调用 liteboard_complete_task，任务卡退回待执行；自动接续已停止，请确认后手动开始或完成。', createdAt: nowIso() })
      task.updatedAt = nowIso()
      task.version += 1
      return { ok: false, requirementId: task.requirementId, stop: true }
    })
    // 一次性会话：把 dispose 移出事件回调，避免在 loop 派发事件时等待自身退出而死锁。
    this.deferDisposeHandle(sessionId)
    if (result?.ok && !result.stop) {
      try { await this.maybeTriggerReview(result.requirementId) } catch (error) {
        console.warn('[dsh-lite-kanban] 自动触发审查失败：', error?.message ?? error)
      }
    }
    if (result?.ok && !result.stop && result.alreadyDone) {
      try { await this.onTaskSettled?.(result.requirementId) } catch (error) {
        console.warn('[dsh-lite-kanban] 自动接续任务失败：', error?.message ?? error)
      }
    }
    return result
  }

  async settleReview(requirementId, sessionId, failure) {
    await this.store.run(data => {
      const review = reviewTaskOf(data, requirementId)
      if (review === undefined || review.status !== 'running' || review.sessionId !== sessionId) return undefined
      if (failure !== undefined) {
        review.status = 'pending'
        review.sessionError = failure.slice(0, 500)
        review.comments.push({ id: newId('c'), author: 'system', body: `[系统] 审查会话失败：${failure.slice(0, 300)}。可重新发起审查。`, createdAt: nowIso() })
      } else if (review.status === 'running') {
        review.status = 'pending'
        review.comments.push({ id: newId('c'), author: 'system', body: '[系统] 审查会话已结束；请在审查卡或工具中提交结论。', createdAt: nowIso() })
      }
      review.updatedAt = nowIso()
      review.version += 1
      return undefined
    })
    this.deferDisposeHandle(sessionId)
  }

  hasHandle(sessionId) {
    return this.handles.has(sessionId)
  }

  /** 等待某会话当前轮结束；无 handle 视为已空闲。 */
  async waitSessionIdle(sessionId) {
    const handle = this.handles.get(sessionId)
    if (handle === undefined) return true
    try {
      if (typeof handle.agent?.whenIdle === 'function') await handle.agent.whenIdle()
      return true
    } catch {
      return false
    }
  }

  /** turn/end 后让出事件回调，再通知服务层尝试自动接续任务。 */
  deferRequirementSettled(requirementId) {
    const timer = setTimeout(() => {
      Promise.resolve(this.onRequirementSettled?.(requirementId)).catch(error => {
        console.warn('[dsh-lite-kanban] 需求结算后自动接续失败：', error?.message ?? error)
      })
    }, 50)
    if (typeof timer.unref === 'function') timer.unref()
  }

  disposeHandle(sessionId) {
    const handle = this.handles.get(sessionId)
    if (handle === undefined) return
    this.handles.delete(sessionId)
    Promise.resolve(handle.dispose?.()).catch(() => { /* 已结束 */ })
  }

  deferDisposeHandle(sessionId) {
    const timer = setTimeout(() => this.disposeHandle(sessionId), 0)
    if (typeof timer.unref === 'function') timer.unref()
  }

  async maybeTriggerReview(requirementId) {
    const snapshot = this.store.snapshot()
    const requirement = snapshot.requirements.find(item => item.id === requirementId && item.trashedAt === undefined)
    if (requirement === undefined || requirement.status !== 'done') return { started: false, reason: '需求尚未完成' }
    if (requirement.granularity === 'none') return { started: false, reason: '该需求设置为不拆任务' }
    const review = reviewTaskOf(snapshot, requirementId)
    if (review === undefined) return { started: false, reason: '缺少 review 任务卡' }
    if (review.status === 'running') return { started: false, reason: '审查已在进行中' }
    const normal = normalTasksOf(snapshot, requirementId)
    if (normal.length === 0) return { started: false, reason: '还没有任务卡' }
    if (normal.some(task => task.status !== 'done')) return { started: false, reason: '任务卡尚未全部完成' }
    const last = requirement.latestReview
    if (last?.verdict === 'pass' && last.epoch >= requirement.completionEpoch) return { started: false, reason: '本轮已审查通过' }
    if (last != null && last.epoch >= requirement.completionEpoch) return { started: false, reason: '本轮已审查' }
    return { started: true, ...(await this.startReview(requirementId)) }
  }

  dispose() {
    this.disposed = true
    for (const sessionId of [...this.handles.keys()]) this.disposeHandle(sessionId)
  }
}

/**
 * 挂载 Host 半插件。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  const store = new TaskStore(dataFilePath())
  const sseClients = new Set()
  let projectFace = { list: () => [] }
  let runtime = null

  const stopBroadcast = store.onChange(payload => {
    const frame = `event: state\ndata: ${JSON.stringify(payload)}\n\n`
    for (const client of sseClients) {
      try {
        client.res.write(frame)
      } catch {
        sseClients.delete(client)
      }
    }
  })
  ctx.effect(() => () => stopBroadcast(), 'dsh-lite-kanban: store broadcast')

  const requireRuntime = () => {
    if (runtime === null) throw httpError(503, '会话服务尚未就绪（ctx.agents 不可用）')
    return runtime
  }

  const snapshotForClient = () => {
    const snapshot = store.snapshot()
    const requirements = snapshot.requirements
      .filter(item => item.trashedAt === undefined)
      .map(item => ({
        ...item,
        taskModel: item.taskModel ?? null,
        reviewModel: item.reviewModel ?? null,
        phase: requirementPhase(item, snapshot),
        sessionActive: Boolean(item.sessionId) && (runtime?.hasHandle?.(item.sessionId) ?? false),
      }))
    return {
      revision: snapshot.revision,
      requirements,
      tasks: snapshot.tasks.filter(item => item.trashedAt === undefined),
      projects: projectFace.list(),
    }
  }

  // ---- 模型清单校验（与 GET /models 同源） ----------------------------------

  const readModelCatalog = async () => {
    try {
      const controller = ctx.get('sessionController')
      if (typeof controller?.modelCatalog === 'function') return await controller.modelCatalog()
    } catch (error) {
      console.warn('[dsh-lite-kanban] 读取模型目录失败：', error?.message ?? error)
    }
    return { default: null, groups: [], failures: [] }
  }

  /** 需求级模型必须存在于当前可选模型清单；清单不可用时拒绝写入，避免保存无法执行的模型。 */
  const assertRequirementModel = async (selection, label) => {
    if (selection === null) return
    const catalog = await readModelCatalog()
    const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
    if (groups.length === 0) {
      throw httpError(503, `无法校验${label}：当前模型清单不可用，请稍后重试`)
    }
    const routable = Array.isArray(catalog?.routableProviders) ? catalog.routableProviders : []
    if (routable.length > 0 && !routable.includes(selection.provider)) {
      throw httpError(400, `${label}的模型提供商不可用：${selection.provider}`)
    }
    const group = groups.find(item => item?.id === selection.provider)
    const model = Array.isArray(group?.models) ? group.models.find(item => item?.id === selection.model) : undefined
    if (group === undefined || model === undefined) {
      throw httpError(400, `${label}不在可选模型清单内：${selection.provider} / ${selection.model}`)
    }
    if (selection.reasoningEffort !== undefined) {
      const efforts = Array.isArray(model?.reasoning?.efforts) ? model.reasoning.efforts : []
      if (efforts.length > 0 && !efforts.some(item => item?.id === selection.reasoningEffort)) {
        throw httpError(400, `${label}的推理强度不可用：${selection.reasoningEffort}`)
      }
    }
  }

  // ---- 服务层（HTTP 与工具共用） --------------------------------------------

  const autoStartBusy = new Set()
  const startingRequirements = new Set()
  const startingTasks = new Set()

  const createRequirement = async body => {
    const projectId = normalizeProjectId(body.projectId)
    if (projectId === '') throw httpError(400, '请选择需求所属项目')
    if (projectFace.list().every(project => project.id !== projectId)) throw httpError(400, '项目不存在')
    const title = normalizeTitle(body.title)
    const description = normalizeDescription(body.description)
    const granularity = normalizeGranularity(body.granularity)
    const taskDrafts = normalizeDrafts(body.taskDrafts)
    if (granularity === 'none' && taskDrafts.length > 0) {
      throw httpError(400, '不拆任务的需求不能带拆卡草稿')
    }
    for (const draft of taskDrafts) {
      if (draft.projectId !== '' && projectFace.list().every(project => project.id !== draft.projectId)) {
        throw httpError(400, `草稿所属项目不存在：${draft.projectId}`)
      }
    }
    const taskModel = normalizeRequirementModel(body.taskModel, '任务卡模型')
    const reviewModel = normalizeRequirementModel(body.reviewModel, 'review 卡模型')
    // 先校验再落库/建工作树：非法模型不能留下半成品需求。
    await assertRequirementModel(taskModel, '任务卡模型')
    await assertRequirementModel(reviewModel, 'review 卡模型')
    const requirementId = newId('r')
    let branchInfo = { branch: '', baseBranch: '', worktreePath: '', createdBranch: false }
    if (normalizeAutoStart(body.createBranch)) {
      const projectPath = requireRuntime().projectPath(projectId)
      if (!(await gitSucceeds(projectPath, ['rev-parse', '--is-inside-work-tree']))) {
        throw httpError(400, '当前项目目录不是 git 仓库，无法创建分支工作树')
      }
      const baseBranch = String(body.baseBranch ?? '').trim() || (await runGit(projectPath, ['rev-parse', '--abbrev-ref', 'HEAD']))
      const branch = normalizeBranchName(body.branch) || `liteboard/${projectSlug(title)}-${requirementId.slice(1)}`
      const worktreePath = path.join(path.dirname(dataFilePath()), 'dsh-lite-kanban-worktrees', requirementId)
      await fs.mkdir(path.dirname(worktreePath), { recursive: true })
      if (await gitSucceeds(projectPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])) {
        await runGit(projectPath, ['worktree', 'add', worktreePath, branch])
      } else {
        await runGit(projectPath, ['worktree', 'add', '-b', branch, worktreePath, baseBranch])
        branchInfo.createdBranch = true
      }
      branchInfo = { ...branchInfo, branch, baseBranch, worktreePath }
    }
    const created = await store.run(data => {
      const requirement = {
        id: requirementId,
        title,
        description,
        document: normalizeDocument(body.document),
        projectId,
        granularity,
        ...branchInfo,
        model: normalizeModel(body.model),
        taskModel,
        reviewModel,
        permission: normalizePermission(body.permission),
        autoStart: normalizeAutoStart(body.autoStart),
        scheduleAt: normalizeScheduleAt(body.scheduleAt),
        scheduleFiredAt: null,
        scheduleAttempts: 0,
        scheduleError: '',
        status: 'pending',
        sessionId: '',
        sessionHistory: [],
        sessionError: '',
        completionEpoch: 0,
        latestReview: null,
        reviewTaskId: '',
        taskDrafts,
        version: 1,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        comments: [],
      }
      data.requirements.push(requirement)
      if (granularity === 'none') {
        requirement.reviewTaskId = ''
        return { requirement, review: undefined }
      }
      const review = ensureReviewTask(data, requirement, normalizeUrgency(body.urgency))
      return { requirement, review }
    })
    const scheduledForFuture = created.requirement.scheduleAt !== null && created.requirement.scheduleAt > Date.now()
    if (scheduledForFuture) {
      // 定时需求先保持 pending，到点由 scanSchedules 启动需求会话。
      return { ...created.requirement, phase: requirementPhase(created.requirement, store.snapshot()) }
    }
    try {
      await requireRuntime().startRequirement(created.requirement.id)
    } catch (error) {
      await store.run(data => {
        const requirement = findRequirement(data, created.requirement.id)
        requirement.status = 'pending'
        requirement.sessionError = (error?.message ?? String(error)).slice(0, 500)
        requirement.updatedAt = nowIso()
        requirement.version += 1
      })
      throw error
    }
    const snapshot = store.snapshot()
    return { ...snapshot.requirements.find(item => item.id === created.requirement.id), phase: 'running' }
  }

  const startRequirement = async (id, body) => {
    const snapshot = store.snapshot()
    const requirement = findRequirement(snapshot, id)
    const tasks = normalTasksOf(snapshot, id)
    if (requirement.status === 'running') throw httpError(409, '需求正在执行中')
    if (requirement.status === 'done' && tasks.length > 0) throw httpError(409, '需求下已有任务卡，不能重新执行需求')
    if (startingRequirements.has(id)) throw httpError(409, '需求会话正在启动，请稍候')
    startingRequirements.add(id)
    try {
      await requireRuntime().startRequirement(id)
    } finally {
      startingRequirements.delete(id)
    }
    return { ...store.snapshot().requirements.find(item => item.id === id), phase: 'running' }
  }

  const completeRequirement = async (id, body) => {
    const requirement = await store.run(data => {
      const current = findRequirement(data, id)
      assertVersion(current, body.ifVersion, '需求')
      if (current.status === 'done') throw httpError(409, '需求已完成')
      current.status = 'done'
      current.finishedAt = nowIso()
      current.sessionError = ''
      current.updatedAt = nowIso()
      current.version += 1
      return current
    })
    if (requirement.autoStart) scheduleAutoStart(requirement.id)
    return { ...requirement, phase: requirementPhase(requirement, store.snapshot()) }
  }

  const createTask = async body => {
    const requirementId = requireString(body.requirementId, '需求 id')
    const created = await store.run(data => {
      const requirement = findRequirement(data, requirementId)
      if (requirement.granularity === 'none') {
        throw httpError(409, '该需求设置为不拆任务；需要拆卡请先把需求拆分粒度改为按项目/模块/功能点')
      }
      if (requirement.status !== 'done') {
        requirement.status = 'done'
        requirement.finishedAt = nowIso()
        requirement.sessionError = ''
        requirement.comments.push({
          id: newId('c'),
          author: 'system',
          body: '[系统] 用户直接拆卡，需求已自动标记为完成。',
          createdAt: nowIso(),
        })
        requirement.updatedAt = nowIso()
        requirement.version += 1
      }
      let draft
      if (body.draftId !== undefined && body.draftId !== '') {
        draft = (requirement.taskDrafts ?? []).find(item => item.id === body.draftId)
        if (draft === undefined) throw httpError(400, '任务拆卡草稿不存在')
        if (visibleTasks(data).some(task => task.draftId === draft.id)) throw httpError(409, '该草稿已经拆成任务卡')
      }
      const taskProjectId = normalizeProjectId(body.projectId) || draft?.projectId || requirement.projectId
      if (projectFace.list().every(project => project.id !== taskProjectId)) {
        throw httpError(400, `任务所属项目不存在：${taskProjectId}`)
      }
      const task = {
        id: newId('t'),
        requirementId,
        kind: 'normal',
        projectId: taskProjectId,
        ...(draft !== undefined ? { draftId: draft.id } : {}),
        title: normalizeTitle(body.title !== undefined ? body.title : draft?.title),
        description: normalizeDescription(body.description !== undefined ? body.description : draft?.description),
        document: normalizeDocument(body.document !== undefined ? body.document : draft?.document),
        status: 'pending',
        urgency: normalizeUrgency(body.urgency),
        blockedBy: normalizeBlockedBy(body.blockedBy, data, requirementId, null),
        model: normalizeModel(body.model) ?? requirement.taskModel ?? null,
        permission: normalizePermission(body.permission, requirement.permission ?? DEFAULT_TASK_PERMISSION),
        sessionId: '',
        sessionHistory: [],
        sessionError: '',
        order: nextTaskOrder(data, requirementId),
        version: 1,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        comments: [],
        review: undefined,
      }
      data.tasks.push(task)
      return task
    })
    return created
  }

  const startTask = async id => {
    const snapshot = store.snapshot()
    const task = findTask(snapshot, id)
    if (task.kind !== 'normal') throw httpError(400, 'review 任务卡由系统启动')
    const pendingDependencies = (task.blockedBy ?? [])
      .map(dependencyId => snapshot.tasks.find(item => item.id === dependencyId))
      .filter(dependency => dependency === undefined || dependency.status !== 'done')
    if (pendingDependencies.length > 0) {
      throw httpError(409, `前置任务未完成，暂不能执行：${pendingDependencies.map(item => item?.title ?? '已删除的前置任务').join('、')}`)
    }
    if (task.status !== 'pending') throw httpError(409, '只有待执行的任务卡可以开始执行')
    if (startingTasks.has(id)) throw httpError(409, '任务会话正在启动，请稍候')
    startingTasks.add(id)
    try {
      await requireRuntime().startTask(id)
    } catch (error) {
      await store.run(data => {
        const current = findTask(data, id)
        current.sessionError = (error?.message ?? String(error)).slice(0, 500)
        current.comments.push({ id: newId('c'), author: 'system', body: `[系统] 启动会话失败：${(error?.message ?? String(error)).slice(0, 300)}`, createdAt: nowIso() })
        current.updatedAt = nowIso()
        current.version += 1
      })
      throw error
    } finally {
      startingTasks.delete(id)
    }
    return findTask(store.snapshot(), id)
  }

  /** 同一项目目录同一时间只允许一个自动任务会话（不同需求也不例外，避免同时改同一份工作区）。 */
  const projectHasRunningTask = (snapshot, projectId) =>
    visibleTasks(snapshot).some(task =>
      task.kind === 'normal' &&
      task.status === 'running' &&
      (task.projectId || '') === projectId)

  /** 自动/定时执行：启动下一张依赖已满足的待执行任务；一次只启一张，结算后继续。 */
  const autoStartEligibleTasks = async (requirementId, options = {}) => {
    if (autoStartBusy.has(requirementId)) return []
    autoStartBusy.add(requirementId)
    try {
      let snapshot = store.snapshot()
      let requirement = snapshot.requirements.find(item => item.id === requirementId && item.trashedAt === undefined)
      if (requirement === undefined || requirement.status !== 'done') return []
      if (!options.force && !requirement.autoStart) return []
      // 需求会话强制只读，不会与任务会话争用文件；直接拆卡时立即启动第一张，不再等待需求会话空闲。
      snapshot = store.snapshot()
      requirement = snapshot.requirements.find(item => item.id === requirementId && item.trashedAt === undefined)
      if (requirement === undefined || requirement.status !== 'done') return []
      const normal = normalTasksOf(snapshot, requirementId)
      if (normal.some(task => task.status === 'running')) return []
      const pending = normal
        .filter(task => task.status === 'pending')
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      const ready = pending.find(task => (task.blockedBy ?? []).every(id => snapshot.tasks.find(item => item.id === id)?.status === 'done'))
      if (ready === undefined) return []
      if (projectHasRunningTask(snapshot, ready.projectId || requirement.projectId)) return []
      try {
        await startTask(ready.id)
        return [ready.id]
      } catch (error) {
        console.warn('[dsh-lite-kanban] 自动启动任务失败：', error?.message ?? error)
        return []
      }
    } finally {
      autoStartBusy.delete(requirementId)
    }
  }

  /** 自动接续的跨需求调度：任一任务结算后，按项目锁依次尝试所有开启自动接续的需求。 */
  let pumpTimer = null
  const pumpAutoStarts = () => {
    if (pumpTimer !== null) return
    pumpTimer = setTimeout(async () => {
      pumpTimer = null
      const snapshot = store.snapshot()
      const candidates = snapshot.requirements.filter(item =>
        item.trashedAt === undefined &&
        item.status === 'done' &&
        item.autoStart === true)
      for (const requirement of candidates) {
        try {
          await autoStartEligibleTasks(requirement.id)
        } catch (error) {
          console.warn('[dsh-lite-kanban] 自动接续失败：', error?.message ?? error)
        }
      }
    }, 200)
    if (typeof pumpTimer.unref === 'function') pumpTimer.unref()
  }

  /** HTTP 路径不阻塞等待需求会话空闲：后台排队，等空闲后再启动第一张任务。 */
  const scheduleAutoStart = (requirementId, options = {}) => {
    setTimeout(() => {
      autoStartEligibleTasks(requirementId, options).catch(error => {
        console.warn('[dsh-lite-kanban] 自动开始失败：', error?.message ?? error)
      })
    }, 0)
  }

  /** 定时执行：扫描到期需求，启动需求会话或接续依赖已满足的任务；失败最多重试 3 次并记录原因。 */
  const scanSchedules = async () => {
    const now = Date.now()
    const due = store.snapshot().requirements.filter(item =>
      item.trashedAt === undefined &&
      Number.isFinite(item.scheduleAt) &&
      item.scheduleAt > 0 &&
      item.scheduleAt <= now &&
      !item.scheduleFiredAt &&
      (item.scheduleAttempts ?? 0) < 3)
    for (const requirement of due) {
      if (requirement.status === 'running') continue
      try {
        if (requirement.status === 'pending') {
          await startRequirement(requirement.id)
        } else if (requirement.status === 'done') {
          await autoStartEligibleTasks(requirement.id, { force: true })
        }
        await store.run(data => {
          const current = findRequirement(data, requirement.id)
          current.scheduleFiredAt = nowIso()
          current.scheduleError = ''
          current.updatedAt = nowIso()
          current.version += 1
          return undefined
        })
      } catch (error) {
        const message = (error?.message ?? String(error)).slice(0, 500)
        console.warn('[dsh-lite-kanban] 定时执行失败：', message)
        await store.run(data => {
          const current = findRequirement(data, requirement.id)
          current.scheduleAttempts = (current.scheduleAttempts ?? 0) + 1
          current.scheduleError = message
          if (current.scheduleAttempts >= 3) current.scheduleFiredAt = nowIso()
          current.updatedAt = nowIso()
          current.version += 1
          return undefined
        })
      }
    }
  }

  const completeTask = async (id, body) => {
    const result = await store.run(data => {
      const task = findTask(data, id)
      if (task.kind !== 'normal') throw httpError(400, 'review 任务卡请提交审查结论')
      assertVersion(task, body.ifVersion, '任务卡')
      if (task.status !== 'running') throw httpError(409, '只有执行中的任务卡可以完成')
      task.status = 'done'
      task.finishedAt = nowIso()
      task.sessionError = ''
      task.needsAttention = null
      task.updatedAt = nowIso()
      task.version += 1
      task.comments.push({ id: newId('c'), author: 'system', body: '[系统] 用户标记任务完成。', createdAt: nowIso() })
      const requirement = findRequirement(data, task.requirementId)
      requirement.completionEpoch += 1
      requirement.version += 1
      return { task, requirementId: task.requirementId }
    })
    try { await requireRuntime().maybeTriggerReview(result.requirementId) } catch { /* 自动触发失败不阻塞手动 */ }
    const requirement = store.snapshot().requirements.find(item => item.id === result.requirementId)
    return { task: result.task, requirementPhase: requirement ? requirementPhase(requirement, store.snapshot()) : undefined }
  }

  const reopenTask = async (id, body) => {
    const reason = requireString(body.reason, '重开原因')
    const updated = await store.run(data => {
      const task = findTask(data, id)
      assertVersion(task, body.ifVersion, '任务卡')
      if (task.status !== 'done') throw httpError(409, '只有已完成的任务卡可以重开')
      task.status = 'pending'
      task.finishedAt = undefined
      task.startedAt = undefined
      task.sessionError = ''
      task.needsAttention = null
      task.updatedAt = nowIso()
      task.version += 1
      task.comments.push({ id: newId('c'), author: 'user', body: `[重开] ${reason}`, createdAt: nowIso() })
      return task
    })
    return updated
  }

  const submitReview = async (id, body) => {
    const verdict = normalizeVerdict(body.verdict)
    const summary = normalizeDescription(body.summary ?? '').slice(0, 5000)
    const findings = Array.isArray(body.findings) ? body.findings.map(item => String(item).slice(0, 1000)).slice(0, 50) : []
    const result = await store.run(data => {
      const requirement = findRequirement(data, id)
      const review = reviewTaskOf(data, id)
      if (review === undefined) throw httpError(409, '该需求缺少 review 任务卡')
      const normal = normalTasksOf(data, id)
      if (normal.length === 0 || normal.some(task => task.status !== 'done')) throw httpError(409, '任务卡尚未全部完成，不能提交审查结论')
      if (review.status === 'done' && requirement.latestReview?.verdict === verdict && requirement.latestReview?.epoch === requirement.completionEpoch) {
        throw httpError(409, '本轮审查结论已提交')
      }
      const round = (requirement.latestReview?.round ?? review.review?.round ?? 0) + (review.status === 'done' ? 1 : 0)
      const record = {
        round: Math.max(round, review.review?.round ?? 1, 1),
        epoch: requirement.completionEpoch,
        verdict,
        summary,
        findings,
        at: nowIso(),
      }
      review.status = 'done'
      review.finishedAt = nowIso()
      review.review = record
      review.comments.push({
        id: newId('c'),
        author: 'system',
        body: `[审查结论] ${verdict}：${summary || '（无摘要）'}${findings.length > 0 ? `\n发现 ${findings.length} 项：\n- ${findings.join('\n- ')}` : ''}`,
        createdAt: nowIso(),
      })
      review.updatedAt = nowIso()
      review.version += 1
      requirement.latestReview = record
      requirement.updatedAt = nowIso()
      requirement.version += 1
      return { requirement, review }
    })
    return { ...result.requirement, phase: requirementPhase(result.requirement, store.snapshot()), review: result.review }
  }

  const updateRequirement = async (id, body) => {
    const taskModel = body.taskModel === undefined
      ? undefined
      : normalizeRequirementModel(body.taskModel, '任务卡模型')
    const reviewModel = body.reviewModel === undefined
      ? undefined
      : normalizeRequirementModel(body.reviewModel, 'review 卡模型')
    if (taskModel !== undefined) await assertRequirementModel(taskModel, '任务卡模型')
    if (reviewModel !== undefined) await assertRequirementModel(reviewModel, 'review 卡模型')
    const updated = await store.run(data => {
      const requirement = findRequirement(data, id)
      assertVersion(requirement, body.ifVersion, '需求')
      if (body.granularity !== undefined) {
        const nextGranularity = normalizeGranularity(body.granularity)
        const normal = normalTasksOf(data, id)
        if (nextGranularity === 'none' && normal.length > 0) {
          throw httpError(409, '需求下已有任务卡，不能改为不拆任务')
        }
        if (nextGranularity === 'none') {
          const review = reviewTaskOf(data, id)
          if (review !== undefined) {
            review.trashedAt = nowIso()
            review.updatedAt = nowIso()
            review.version += 1
          }
          requirement.reviewTaskId = ''
          requirement.latestReview = null
        } else if (requirement.granularity === 'none') {
          ensureReviewTask(data, requirement, 'normal')
        }
        requirement.granularity = nextGranularity
      }
      if (body.projectId !== undefined) {
        const nextProjectId = normalizeProjectId(body.projectId)
        if (nextProjectId === '') throw httpError(400, '需求必须归属一个项目')
        if (normalTasksOf(data, id).length > 0 && nextProjectId !== requirement.projectId) {
          throw httpError(409, '需求下已有任务卡，不能更换项目')
        }
        requirement.projectId = nextProjectId
      }
      if (body.title !== undefined) {
        requirement.title = normalizeTitle(body.title)
        const review = reviewTaskOf(data, id)
        if (review !== undefined) {
          review.title = `审查：${requirement.title}`
          review.version += 1
        }
      }
      if (body.description !== undefined) requirement.description = normalizeDescription(body.description)
      if (body.document !== undefined) requirement.document = normalizeDocument(body.document)
      if (body.model !== undefined) requirement.model = normalizeModel(body.model)
      if (taskModel !== undefined) requirement.taskModel = taskModel
      if (reviewModel !== undefined) requirement.reviewModel = reviewModel
      if (body.permission !== undefined) requirement.permission = normalizePermission(body.permission)
      if (body.autoStart !== undefined) requirement.autoStart = normalizeAutoStart(body.autoStart)
      if (body.scheduleAt !== undefined) {
        requirement.scheduleAt = normalizeScheduleAt(body.scheduleAt)
        requirement.scheduleFiredAt = null
        requirement.scheduleAttempts = 0
        requirement.scheduleError = ''
      }
      requirement.updatedAt = nowIso()
      requirement.version += 1
      return requirement
    })
    return { ...updated, phase: requirementPhase(updated, store.snapshot()) }
  }

  const updateTask = async (id, body) => {
    const updated = await store.run(data => {
      const task = findTask(data, id)
      assertVersion(task, body.ifVersion, '任务卡')
      if (body.title !== undefined) task.title = normalizeTitle(body.title)
      if (body.description !== undefined) task.description = normalizeDescription(body.description)
      if (body.document !== undefined) task.document = normalizeDocument(body.document)
      if (body.urgency !== undefined) task.urgency = normalizeUrgency(body.urgency)
      if (body.blockedBy !== undefined) {
        task.blockedBy = normalizeBlockedBy(body.blockedBy, data, task.requirementId, task.id)
      }
      if (body.model !== undefined) task.model = normalizeModel(body.model)
      if (body.permission !== undefined) {
        if (task.status !== 'pending') throw httpError(409, '只有待执行的任务卡可以修改会话权限')
        task.permission = normalizePermission(body.permission)
      }
      if (body.projectId !== undefined) {
        const requirement = findRequirement(data, task.requirementId)
        const nextProjectId = normalizeProjectId(body.projectId) || requirement.projectId
        if (projectFace.list().every(project => project.id !== nextProjectId)) {
          throw httpError(400, `任务所属项目不存在：${nextProjectId}`)
        }
        if (task.projectId !== nextProjectId && task.status !== 'pending') {
          throw httpError(409, '只有待执行的任务卡可以更换项目')
        }
        task.projectId = nextProjectId
      }
      task.updatedAt = nowIso()
      task.version += 1
      return task
    })
    return updated
  }

  const saveTaskDrafts = async (id, body) => {
    const drafts = normalizeDrafts(body.drafts)
    const updated = await store.run(data => {
      const requirement = findRequirement(data, id)
      if (body.ifVersion !== undefined) assertVersion(requirement, body.ifVersion, '需求')
      if (requirement.granularity === 'none') {
        throw httpError(409, '该需求设置为不拆任务，不需要保存拆卡草稿')
      }
      for (const draft of drafts) {
        if (draft.projectId !== '' && projectFace.list().every(project => project.id !== draft.projectId)) {
          throw httpError(400, `草稿所属项目不存在：${draft.projectId}`)
        }
      }
      requirement.taskDrafts = drafts
      requirement.updatedAt = nowIso()
      requirement.version += 1
      return requirement
    })
    return { ...updated, phase: requirementPhase(updated, store.snapshot()) }
  }

  const splitRequirement = async (id, body) => {
    const result = await store.run(data => {
      const requirement = findRequirement(data, id)
      if (body.ifVersion !== undefined) assertVersion(requirement, body.ifVersion, '需求')
      if (requirement.granularity === 'none') {
        throw httpError(409, '该需求设置为不拆任务，不能拆分任务卡')
      }
      const drafts = Array.isArray(requirement.taskDrafts) ? requirement.taskDrafts : []
      if (drafts.length === 0) throw httpError(409, '需求还没有任务拆卡草稿')
      const requested = Array.isArray(body.draftIds) ? body.draftIds.map(String) : null
      const selectedDrafts = requested === null ? drafts : drafts.filter(draft => requested.includes(draft.id))
      if (requested !== null && selectedDrafts.length === 0) throw httpError(400, '指定的任务拆卡草稿不存在')
      const used = new Set(visibleTasks(data).filter(task => task.draftId).map(task => task.draftId))
      const pending = selectedDrafts.filter(draft => !used.has(draft.id))
      if (pending.length === 0) throw httpError(409, '所选草稿都已经拆成任务卡')
      if (requirement.status !== 'done') {
        requirement.status = 'done'
        requirement.finishedAt = nowIso()
        requirement.sessionError = ''
        requirement.comments.push({
          id: newId('c'),
          author: 'system',
          body: '[系统] 用户选择直接拆卡，需求已自动标记为完成。',
          createdAt: nowIso(),
        })
      }
      const created = pending.map(draft => {
        const taskProjectId = draft.projectId || requirement.projectId
        if (projectFace.list().every(project => project.id !== taskProjectId)) {
          throw httpError(400, `草稿所属项目不存在：${taskProjectId}`)
        }
        const task = {
          id: newId('t'),
          requirementId: requirement.id,
          kind: 'normal',
          projectId: taskProjectId,
          draftId: draft.id,
          title: normalizeTitle(draft.title),
          description: normalizeDescription(draft.description),
          document: normalizeDocument(draft.document),
          status: 'pending',
          urgency: 'normal',
          blockedBy: [],
          model: requirement.taskModel ?? null,
          permission: requirement.permission ?? DEFAULT_TASK_PERMISSION,
          sessionId: '',
          sessionHistory: [],
          sessionError: '',
          order: nextTaskOrder(data, requirement.id),
          version: 1,
          createdAt: nowIso(),
          updatedAt: nowIso(),
          comments: [],
          review: undefined,
        }
        data.tasks.push(task)
        return task
      })
      requirement.updatedAt = nowIso()
      requirement.version += 1
      return { requirement, tasks: created }
    })
    if (result.requirement.autoStart) {
      scheduleAutoStart(result.requirement.id)
    }
    return {
      ...result.requirement,
      phase: requirementPhase(result.requirement, store.snapshot()),
      tasks: result.tasks,
    }
  }

  const adjustTask = async (id, body) => {
    const content = requireString(body.content ?? body.body, '调整内容').slice(0, 8000)
    const task = await store.run(data => {
      const current = findTask(data, id)
      if (current.kind !== 'normal') throw httpError(400, 'review 任务卡不能调整')
      if (body.ifVersion !== undefined) assertVersion(current, body.ifVersion, '任务卡')
      current.status = 'running'
      current.sessionError = ''
      current.finishedAt = undefined
      if (!current.startedAt) current.startedAt = nowIso()
      current.comments.push({
        id: newId('c'),
        author: 'system',
        body: `[系统] 收到需求会话的调整请求：\n${content.slice(0, 3000)}`,
        createdAt: nowIso(),
      })
      current.updatedAt = nowIso()
      current.version += 1
      return current
    })
    let sessionId = task.sessionId
    let sendError = ''
    try {
      sessionId = await requireRuntime().ensureTaskSession(id, content)
    } catch (error) {
      sendError = error?.message ?? String(error)
      await store.run(data => {
        const current = findTask(data, id)
        current.sessionError = sendError.slice(0, 500)
        current.comments.push({ id: newId('c'), author: 'system', body: `[系统] 调整内容发送失败：${sendError.slice(0, 300)}`, createdAt: nowIso() })
        current.updatedAt = nowIso()
        current.version += 1
      })
    }
    return { task: findTask(store.snapshot(), id), sessionId, sendError }
  }

  const addComment = async (id, body, author = 'user') => {
    const text = requireString(body.body, '评论').slice(0, 4000)
    const comments = await store.run(data => {
      const task = findTask(data, id)
      task.comments.push({ id: newId('c'), author, body: text, createdAt: nowIso() })
      task.updatedAt = nowIso()
      task.version += 1
      return task.comments
    })
    return comments
  }

  const deleteTask = async (id, body) => {
    await store.run(data => {
      const task = findTask(data, id)
      if (task.kind === 'review') throw httpError(409, 'review 任务卡随需求一起删除')
      assertVersion(task, body.ifVersion, '任务卡')
      if (task.status === 'running') throw httpError(409, '执行中的任务卡不能删除，请先等待结束')
      const dependents = visibleTasks(data).filter(item =>
        item.kind === 'normal' && (item.blockedBy ?? []).includes(id))
      if (dependents.length > 0) {
        throw httpError(409, `以下任务卡依赖它，请先解除依赖：${dependents.map(item => item.title).join('、')}`)
      }
      task.trashedAt = nowIso()
      task.updatedAt = nowIso()
      task.version += 1
      return task
    })
    return { id }
  }

  const deleteRequirement = async (id, body) => {
    const deleted = await store.run(data => {
      const requirement = findRequirement(data, id)
      assertVersion(requirement, body.ifVersion, '需求')
      const normal = normalTasksOf(data, id)
      if (normal.some(task => task.status === 'running')) {
        throw httpError(409, '有任务卡正在执行，不能删除需求，请先等待结束')
      }
      // 有任务卡时必须显式确认级联删除，避免误删；确认后连同任务卡与 review 一起软删除。
      if (normal.length > 0 && body.withTasks !== true) {
        throw httpError(409, `需求下仍有 ${normal.length} 张任务卡；确认要连同任务卡一起删除时，请带 withTasks: true 重试`)
      }
      const review = reviewTaskOf(data, id)
      if (review?.status === 'running') throw httpError(409, '审查进行中，不能删除需求')
      const now = nowIso()
      for (const task of normal) {
        task.trashedAt = now
        task.updatedAt = now
        task.version += 1
      }
      requirement.trashedAt = now
      requirement.updatedAt = now
      requirement.version += 1
      if (review !== undefined) {
        review.trashedAt = now
        review.updatedAt = now
        review.version += 1
      }
      return {
        requirement,
        sessionIds: [requirement.sessionId, ...normal.map(task => task.sessionId)].filter(item => typeof item === 'string' && item.length > 0),
        deletedTasks: normal.length,
      }
    })
    for (const sessionId of deleted?.sessionIds ?? []) {
      try { requireRuntime().disposeHandle(sessionId) } catch { /* 运行时未就绪 */ }
    }
    const deletedRequirement = deleted?.requirement
    let worktreeCleanup = 'none'
    if (deletedRequirement?.worktreePath && body.keepWorktree !== true) {
      try {
        const projectPath = requireRuntime().projectPath(deletedRequirement.projectId)
        await runGit(projectPath, ['worktree', 'remove', '--force', deletedRequirement.worktreePath])
        await runGit(projectPath, ['worktree', 'prune'])
        worktreeCleanup = 'removed'
      } catch (error) {
        worktreeCleanup = `failed: ${(error?.message ?? String(error)).slice(0, 200)}`
        console.warn('[dsh-lite-kanban] 清理工作树失败：', worktreeCleanup)
      }
    } else if (deletedRequirement?.worktreePath) {
      worktreeCleanup = 'kept'
    }
    // 分支保留，便于从 worktree 中找回未合并改动；需要删分支时由用户手动处理。
    return { id, worktreeCleanup, deletedTasks: deleted?.deletedTasks ?? 0 }
  }

  // ---- X 工具 ---------------------------------------------------------------
  /** 工具参数 → 需求级模型字段：未传返回 undefined，两者都传空字符串返回 null（清空）。 */
  const modelFromToolArgs = (provider, name, effort, label) => {
    const effortText = String(effort ?? '').trim()
    if (provider === undefined && name === undefined) {
      if (effortText !== '') throw httpError(400, `${label}未指定 provider/model，不能单独设置推理强度`)
      return undefined
    }
    const providerText = String(provider ?? '').trim()
    const modelText = String(name ?? '').trim()
    if (providerText === '' && modelText === '') return null
    if (providerText === '' || modelText === '') throw httpError(400, `${label}必须同时提供 provider 与 model`)
    return { provider: providerText, model: modelText, ...(effortText !== '' ? { reasoningEffort: effortText } : {}) }
  }

  const registerTools = () => {
    const tools = []
    // parameters 必须是 DSH 的“属性名→属性 schema”参数表（属性上可带 required: true）。
    // DSH 会用 parameterSchemaSpecToJsonSchema 统一编译，不能再预先包成
    // { type: 'object', properties, required }，否则会被当成属性表二次编译而报
    // “invalid JSON Schema in function parameters”。
    const register = definition => tools.push(ctx.tools.register(definition))

    register({
      name: 'liteboard_list_requirements',
      description: '列出需求任务看板需求（可按项目过滤），返回 id、阶段、标题与任务进度。',
      output: TEXT_OUTPUT,
      parameters: {
        projectId: { type: 'string', description: '按项目（DSH workspace id）过滤；省略表示全部。' },
      },
      async execute(args = {}) {
        await store.load()
        const snapshot = store.snapshot()
        const projectId = args.projectId === undefined ? '' : String(args.projectId)
        const list = snapshot.requirements
          .filter(item => item.trashedAt === undefined)
          .filter(item => projectId === '' || item.projectId === projectId)
          .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
        if (list.length === 0) return '（没有符合条件的需求）'
        return list.map(item => {
          const normal = normalTasksOf(snapshot, item.id)
          const done = normal.filter(task => task.status === 'done').length
          return `${formatRequirement(item, snapshot)} · 任务 ${done}/${normal.length}`
        }).join('\n')
      },
    })

    register({
      name: 'liteboard_get_requirement',
      description: '读取一个需求的完整信息：需求会话、任务卡列表、review 任务卡与最近审查结论。',
      output: TEXT_OUTPUT,
      parameters: {
        id: { type: 'string', required: true, description: '需求 id。' },
      },
      async execute(args = {}) {
        await store.load()
        const snapshot = store.snapshot()
        const requirement = findRequirement(snapshot, args.id)
        const normal = normalTasksOf(snapshot, args.id)
        const review = reviewTaskOf(snapshot, args.id)
        const lines = [
          `需求 ${requirement.id}「${requirement.title}」`,
          `阶段: ${requirementPhase(requirement, snapshot)} · 状态: ${requirement.status} · 版本: v${requirement.version}`,
          `项目: ${requirement.projectId}`,
          `需求会话模型: ${formatModelRef(requirement.model)}`,
          `任务卡模型: ${formatModelRef(requirement.taskModel)}`,
          `review 卡模型: ${formatModelRef(requirement.reviewModel)}`,
          `任务会话权限: ${requirement.permission ?? DEFAULT_TASK_PERMISSION}`,
          `需求会话: ${requirement.sessionId || '未创建'}${requirement.sessionError ? `（错误：${requirement.sessionError}）` : ''}`,
        ]
        if (requirement.description) lines.push('', requirement.description)
        if (requirement.document) lines.push('', '需求文档：', requirement.document)
        const drafts = Array.isArray(requirement.taskDrafts) ? requirement.taskDrafts : []
        if (drafts.length > 0) {
          lines.push('', `任务拆卡草稿（${drafts.length}）：`)
          for (const draft of drafts) {
            const used = normal.some(task => task.draftId === draft.id)
            lines.push(`- ${draft.id} [${used ? '已拆' : '未拆'}] ${draft.title}`)
            if (draft.document) lines.push(`  任务文档: ${String(draft.document).slice(0, 800)}`)
          }
        }
        lines.push('', `任务卡（${normal.length}）：`)
        if (normal.length === 0) lines.push('- （还没有任务卡）')
        for (const task of normal) {
          lines.push(`- ${formatTask(task)}`)
          lines.push(`  权限: ${task.permission ?? requirement.permission ?? DEFAULT_TASK_PERMISSION}${task.needsAttention ? ` · 需确认：${task.needsAttention.reason}` : ''}`)
          if (task.document) lines.push(`  任务文档: ${String(task.document).slice(0, 800)}`)
        }
        if (review !== undefined) {
          lines.push('', `review 卡：${formatTask(review)}`)
          if (review.review?.verdict) lines.push(`  结论: ${review.review.verdict} · 第 ${review.review.round} 轮`)
          if (review.review?.summary) lines.push(`  摘要: ${review.review.summary}`)
        }
        if (requirement.latestReview) lines.push('', `最近审查: ${JSON.stringify(requirement.latestReview)}`)
        return lines.join('\n')
      },
    })

    register({
      name: 'liteboard_create_requirement',
      description: '创建一个需求，粒度不是「不拆任务」时同步创建 review 任务卡并唤起需求会话；需求可直接按草稿拆任务卡（未完成会自动完成）。',
      output: TEXT_OUTPUT,
      parameters: {
        title: { type: 'string', required: true, description: '需求标题（1..200 字符）。' },
        content: { type: 'string', description: '需求说明（≤5000 字符）。' },
        projectId: { type: 'string', required: true, description: '所属项目（DSH workspace id）。' },
        granularity: { type: 'string', description: '任务拆分粒度：none（不拆）| project（按项目/端）| module（按模块）| fine（按功能点）；默认 project。' },
        urgency: { type: 'string', description: '紧急度：urgent | normal | relaxed。' },
        permission: { type: 'string', description: '任务会话权限：read-only | workspace-write（默认）| danger-full-access；需求级作为默认值，任务卡可覆盖。' },
        modelProvider: { type: 'string', description: '需求会话模型 provider；与 modelName 同时填写才生效。' },
        modelName: { type: 'string', description: '需求会话模型 id。' },
        taskModelProvider: { type: 'string', description: '任务卡模型 provider；与 taskModelName 同时填写才生效；两者都传空字符串表示清空。' },
        taskModelName: { type: 'string', description: '任务卡模型 id。' },
        taskModelReasoningEffort: { type: 'string', description: '任务卡模型推理强度；可选。' },
        reviewModelProvider: { type: 'string', description: 'review 卡模型 provider；与 reviewModelName 同时填写才生效；两者都传空字符串表示清空。' },
        reviewModelName: { type: 'string', description: 'review 卡模型 id。' },
        reviewModelReasoningEffort: { type: 'string', description: 'review 卡模型推理强度；可选。' },
        autoStart: { type: 'boolean', description: '是否在拆卡后自动开始依赖已满足的任务。' },
        scheduleAt: { type: 'string', description: '定时执行时间（ISO 时间或 epoch 毫秒）。' },
        createBranch: { type: 'boolean', description: '是否为需求创建新分支与工作树。' },
        branch: { type: 'string', description: '分支名；省略时自动生成。' },
      },
      async execute(args = {}) {
        const body = { ...args }
        if (body.content !== undefined) {
          body.description = body.content
          delete body.content
        }
        if (args.modelProvider !== undefined && args.modelName !== undefined) {
          body.model = { provider: args.modelProvider, model: args.modelName }
        }
        const taskModel = modelFromToolArgs(args.taskModelProvider, args.taskModelName, args.taskModelReasoningEffort, '任务卡模型')
        if (taskModel !== undefined) body.taskModel = taskModel
        const reviewModel = modelFromToolArgs(args.reviewModelProvider, args.reviewModelName, args.reviewModelReasoningEffort, 'review 卡模型')
        if (reviewModel !== undefined) body.reviewModel = reviewModel
        const created = await createRequirement(body)
        return `已创建需求：${created.id}「${created.title}」，需求会话已唤起。`
      },
    })

    register({
      name: 'liteboard_update_requirement',
      description: '更新需求的标题/说明/需求文档（document）/任务拆分粒度。需求会话讨论稳定后用它写入最终需求文档，后续拆任务卡以它为依据。',
      output: TEXT_OUTPUT,
      parameters: {
        id: { type: 'string', required: true, description: '需求 id。' },
        ifVersion: { type: 'number', description: '需求当前版本号；省略时按最新版本处理。' },
        title: { type: 'string', description: '新标题（1..200 字符）。' },
        content: { type: 'string', description: '新需求说明（≤5000 字符）。' },
        document: { type: 'string', description: '需求文档，Markdown/纯文本（≤20000 字符）。' },
        granularity: { type: 'string', description: '任务拆分粒度：none（不拆）| project（按项目/端）| module（按模块）| fine（按功能点）。' },
        permission: { type: 'string', description: '任务会话权限：read-only | workspace-write（默认）| danger-full-access。' },
        modelProvider: { type: 'string', description: '需求会话模型 provider；留空表示跟随默认模型。' },
        modelName: { type: 'string', description: '需求会话模型 id。' },
        taskModelProvider: { type: 'string', description: '任务卡模型 provider；与 taskModelName 同时填写；两者都传空字符串表示清空。' },
        taskModelName: { type: 'string', description: '任务卡模型 id。' },
        taskModelReasoningEffort: { type: 'string', description: '任务卡模型推理强度；可选。' },
        reviewModelProvider: { type: 'string', description: 'review 卡模型 provider；与 reviewModelName 同时填写；两者都传空字符串表示清空。' },
        reviewModelName: { type: 'string', description: 'review 卡模型 id。' },
        reviewModelReasoningEffort: { type: 'string', description: 'review 卡模型推理强度；可选。' },
        autoStart: { type: 'boolean', description: '是否在拆卡后自动开始依赖已满足的任务。' },
        scheduleAt: { type: 'string', description: '定时执行时间（ISO 时间或 epoch 毫秒）；留空表示取消定时。' },
      },
      async execute(args = {}) {
        await store.load()
        const current = findRequirement(store.snapshot(), args.id)
        const body = { ifVersion: args.ifVersion === undefined ? current.version : args.ifVersion }
        if (args.title !== undefined) body.title = args.title
        if (args.content !== undefined) body.description = args.content
        else if (args.description !== undefined) body.description = args.description
        if (args.document !== undefined) body.document = args.document
        if (args.granularity !== undefined) body.granularity = args.granularity
        if (args.permission !== undefined) body.permission = args.permission
        if (args.modelProvider !== undefined || args.modelName !== undefined) {
          body.model = args.modelProvider && args.modelName
            ? { provider: args.modelProvider, model: args.modelName }
            : null
        }
        const taskModel = modelFromToolArgs(args.taskModelProvider, args.taskModelName, args.taskModelReasoningEffort, '任务卡模型')
        if (taskModel !== undefined) body.taskModel = taskModel
        const reviewModel = modelFromToolArgs(args.reviewModelProvider, args.reviewModelName, args.reviewModelReasoningEffort, 'review 卡模型')
        if (reviewModel !== undefined) body.reviewModel = reviewModel
        if (args.autoStart !== undefined) body.autoStart = args.autoStart
        if (args.scheduleAt !== undefined) body.scheduleAt = args.scheduleAt
        const updated = await updateRequirement(args.id, body)
        return `需求已更新：${updated.id}「${updated.title}」（v${updated.version}）`
      },
    })

    register({
      name: 'liteboard_save_task_drafts',
      description: '需求会话用：保存任务拆卡草稿（整体替换）。每项含 title 与可直接执行的 document；用户在界面上选择草稿即可拆成任务卡。',
      output: TEXT_OUTPUT,
      parameters: {
        id: { type: 'string', required: true, description: '需求 id。' },
        ifVersion: { type: 'number', description: '需求当前版本号；省略时按最新版本处理。' },
        drafts: {
          type: 'array',
          description: '任务拆卡草稿列表（≤30 项）。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              title: { type: 'string', description: '任务标题（1..200 字符）。' },
              description: { type: 'string', description: '任务说明（≤5000 字符）。' },
              document: { type: 'string', description: '任务文档：拆出后可直接领取执行的内容（≤20000 字符）。' },
              projectId: { type: 'string', description: '所属项目 id；跨项目拆分时必填，省略表示需求所属项目。' },
            },
          },
        },
      },
      async execute(args = {}) {
        await store.load()
        const current = findRequirement(store.snapshot(), args.id)
        const result = await saveTaskDrafts(args.id, {
          drafts: args.drafts,
          ifVersion: args.ifVersion === undefined ? current.version : args.ifVersion,
        })
        return `已保存 ${(result.taskDrafts ?? []).length} 个任务拆卡草稿：${result.id}「${result.title}」（v${result.version}）`
      },
    })

    register({
      name: 'liteboard_split_tasks',
      description: '按需求会话产出的任务拆卡草稿直接拆成任务卡；需求若未完成会自动标记完成。传 draftIds 只拆部分，省略则拆全部未拆草稿。',
      output: TEXT_OUTPUT,
      parameters: {
        id: { type: 'string', required: true, description: '需求 id。' },
        ifVersion: { type: 'number', description: '需求当前版本号；省略时按最新版本处理。' },
        draftIds: {
          type: 'array',
          description: '要拆的草稿 id 列表；省略表示拆全部未拆草稿。',
          items: { type: 'string' },
        },
      },
      async execute(args = {}) {
        await store.load()
        const current = findRequirement(store.snapshot(), args.id)
        const result = await splitRequirement(args.id, {
          draftIds: args.draftIds,
          ifVersion: args.ifVersion === undefined ? current.version : args.ifVersion,
        })
        return `已拆成 ${result.tasks.length} 张任务卡：${result.tasks.map(task => `${task.id}「${task.title}」`).join('、')}；需求阶段：${result.phase}`
      },
    })

    register({
      name: 'liteboard_complete_requirement',
      description: '把需求标记为执行完成。直接拆卡（liteboard_split_tasks / liteboard_create_task）也会自动完成需求。',
      output: TEXT_OUTPUT,
      parameters: {
        id: { type: 'string', required: true, description: '需求 id。' },
        ifVersion: { type: 'number', description: '需求当前版本号；省略时按最新版本处理。' },
      },
      async execute(args = {}) {
        await store.load()
        const snapshot = store.snapshot()
        const requirement = findRequirement(snapshot, args.id)
        const completed = await completeRequirement(args.id, {
          ifVersion: args.ifVersion === undefined ? requirement.version : args.ifVersion,
        })
        return `需求已完成，可以拆任务卡：${completed.id}「${completed.title}」`
      },
    })

    register({
      name: 'liteboard_create_task',
      description: '在需求下创建一张任务卡（需求未完成会自动标记完成）。返回任务 id。',
      output: TEXT_OUTPUT,
      parameters: {
        requirementId: { type: 'string', required: true, description: '需求 id。' },
        draftId: { type: 'string', description: '需求会话产出的任务拆卡草稿 id；填写后标题/说明/文档默认取草稿内容。' },
        title: { type: 'string', description: '任务标题；使用 draftId 时可省略。' },
        content: { type: 'string', description: '任务说明。' },
        document: { type: 'string', description: '任务文档：拆出来后可直接领取执行的内容（≤20000 字符）。' },
        projectId: { type: 'string', description: '任务所属项目 id；省略表示需求所属项目。' },
        urgency: { type: 'string', description: '紧急度：urgent | normal | relaxed。' },
        blockedBy: { type: 'array', items: { type: 'string' }, description: '前置任务卡 id 列表（同需求）；未全部完成时不能开始执行。' },
        permission: { type: 'string', description: '任务会话权限：read-only | workspace-write（默认）| danger-full-access。' },
        modelProvider: { type: 'string', description: '任务会话模型 provider；留空继承需求的任务卡模型。' },
        modelName: { type: 'string', description: '任务会话模型 id。' },
      },
      async execute(args = {}) {
        const body = { ...args }
        if (body.content !== undefined) {
          body.description = body.content
          delete body.content
        }
        if (args.modelProvider !== undefined && args.modelName !== undefined) {
          body.model = { provider: args.modelProvider, model: args.modelName }
        }
        const task = await createTask(body)
        return `已创建任务卡：${task.id}「${task.title}」`
      },
    })

    register({
      name: 'liteboard_update_task',
      description: '更新任务卡的标题/说明/任务文档/紧急度。任务会话用它维护任务文档（会话写为主，人也可在界面编辑补充）。',
      output: TEXT_OUTPUT,
      parameters: {
        id: { type: 'string', required: true, description: '任务卡 id。' },
        ifVersion: { type: 'number', description: '任务卡当前版本号；省略时按最新版本处理。' },
        title: { type: 'string', description: '新标题（1..200 字符）。' },
        content: { type: 'string', description: '新任务说明（≤5000 字符）。' },
        document: { type: 'string', description: '任务文档，Markdown/纯文本（≤20000 字符）。' },
        projectId: { type: 'string', description: '任务所属项目 id；只有待执行的任务卡可以更换。' },
        urgency: { type: 'string', description: '紧急度：urgent | normal | relaxed。' },
        blockedBy: { type: 'array', items: { type: 'string' }, description: '前置任务卡 id 列表（同需求）；未全部完成时不能开始执行。' },
        permission: { type: 'string', description: '任务会话权限：read-only | workspace-write（默认）| danger-full-access；只有待执行的任务卡可以修改。' },
        modelProvider: { type: 'string', description: '任务会话模型 provider；留空继承需求的任务卡模型。' },
        modelName: { type: 'string', description: '任务会话模型 id。' },
      },
      async execute(args = {}) {
        await store.load()
        const current = findTask(store.snapshot(), args.id)
        const body = {
          ...args,
          ifVersion: args.ifVersion === undefined ? current.version : args.ifVersion,
        }
        if (body.content !== undefined) {
          body.description = body.content
          delete body.content
        }
        if (args.modelProvider !== undefined || args.modelName !== undefined) {
          body.model = args.modelProvider && args.modelName
            ? { provider: args.modelProvider, model: args.modelName }
            : null
        }
        const updated = await updateTask(args.id, body)
        return `任务卡已更新：${updated.id}「${updated.title}」`
      },
    })

    register({
      name: 'liteboard_adjust_task',
      description: '把任务完成后的调整内容直接发送到对应任务会话（任务卡会重开为执行中）。需求会话在用户要求调整时调用。',
      output: TEXT_OUTPUT,
      parameters: {
        id: { type: 'string', required: true, description: '任务卡 id。' },
        ifVersion: { type: 'number', description: '任务卡当前版本号；省略时按最新版本处理。' },
        content: { type: 'string', required: true, description: '调整内容：要改什么、验收标准（≤8000 字符）。' },
      },
      async execute(args = {}) {
        await store.load()
        const current = findTask(store.snapshot(), args.id)
        const result = await adjustTask(args.id, {
          content: args.content,
          ifVersion: args.ifVersion === undefined ? current.version : args.ifVersion,
        })
        if (result.sendError) {
          return `任务卡 ${result.task.id} 已重开，但调整内容发送失败：${result.sendError}`
        }
        return `调整内容已发送到任务会话 ${result.sessionId}：${result.task.id}「${result.task.title}」`
      },
    })

    register({
      name: 'liteboard_start_task',
      description: '开始执行一张待执行任务卡：创建/复用任务会话并下发执行提示。',
      output: TEXT_OUTPUT,
      parameters: {
        id: { type: 'string', required: true, description: '任务卡 id。' },
      },
      async execute(args = {}) {
        const task = await startTask(args.id)
        return `已开始执行：${task.id}「${task.title}」，会话 ${task.sessionId}`
      },
    })

    register({
      name: 'liteboard_complete_task',
      description: '把执行中的任务卡标记为完成；全部完成会自动触发 review 任务卡审查。',
      output: TEXT_OUTPUT,
      parameters: {
        id: { type: 'string', required: true, description: '任务卡 id。' },
        ifVersion: { type: 'number', description: '任务卡当前版本号；省略按最新版本处理。' },
      },
      async execute(args = {}) {
        await store.load()
        const task = findTask(store.snapshot(), args.id)
        const result = await completeTask(args.id, {
          ifVersion: args.ifVersion === undefined ? task.version : args.ifVersion,
        })
        return `任务卡已完成：${result.task.id}「${result.task.title}」（需求阶段：${result.requirementPhase}）`
      },
    })

    register({
      name: 'liteboard_list_tasks',
      description: '列出任务卡，可按需求 id 或状态（pending/running/done）过滤。',
      output: TEXT_OUTPUT,
      parameters: {
        requirementId: { type: 'string', description: '按需求 id 过滤。' },
        status: { type: 'string', description: '按状态过滤：pending | running | done。' },
      },
      async execute(args = {}) {
        await store.load()
        const snapshot = store.snapshot()
        const status = args.status === undefined ? undefined : String(args.status)
        if (status !== undefined && !TASK_STATUSES.includes(status)) throw httpError(400, '未知任务状态')
        const list = visibleTasks(snapshot)
          .filter(task => args.requirementId === undefined || task.requirementId === args.requirementId)
          .filter(task => status === undefined || task.status === status)
        if (list.length === 0) return '（没有符合条件的任务卡）'
        return list.map(task => `${formatTask(task)} · 需求 ${task.requirementId}`).join('\n')
      },
    })

    register({
      name: 'liteboard_comment_add',
      description: '在任务卡下追加一条评论。',
      output: TEXT_OUTPUT,
      parameters: {
        id: { type: 'string', required: true, description: '任务卡 id。' },
        body: { type: 'string', required: true, description: '评论内容（1..4000 字符）。' },
      },
      async execute(args = {}) {
        const comments = await addComment(args.id, { body: args.body }, 'agent')
        return `已评论，当前共 ${comments.length} 条。`
      },
    })

    register({
      name: 'liteboard_review_submit',
      description: '提交需求下 review 任务卡的审查结论（verdict=pass|changes_requested|blocked）。',
      output: TEXT_OUTPUT,
      parameters: {
        requirementId: { type: 'string', required: true, description: '需求 id（也是 review 卡所属需求）。' },
        verdict: { type: 'string', required: true, description: '结论：pass | changes_requested | blocked。' },
        summary: { type: 'string', description: '审查摘要。' },
        findings: { type: 'string', description: '发现项，多个用换行分隔。' },
      },
      async execute(args = {}) {
        const findings = args.findings === undefined ? [] : String(args.findings).split('\n').map(item => item.trim()).filter(Boolean)
        const result = await submitReview(args.requirementId, { verdict: args.verdict, summary: args.summary, findings })
        return `审查结论已提交：${result.latestReview?.verdict}（需求阶段：${result.phase}）`
      },
    })

    return tools
  }

  // ---- 需求扩写（插件自带，不依赖 dsh-prompt-rewriter） ----------------------
  const ENHANCE_SYSTEM_PROMPT = [
    '你是需求分析师。把用户给出的一句话需求扩写成结构化中文需求说明。',
    '只输出需求正文，不要寒暄，不要 Markdown 代码围栏，不要解释你做了什么。',
    '正文包含：背景与目标、使用角色、功能范围、关键流程、边界与非目标、验收标准、待确认问题。',
    '保留用户原意，不编造具体业务数据、接口名或字段名；无法确定的内容列入「待确认问题」。',
    '长度控制在 400 到 900 字。',
  ].join('\n')

  async function resolveEnhanceRoute(explicit) {
    const llm = ctx.get('llm')
    if (llm === undefined || typeof llm.prepareCall !== 'function') {
      throw httpError(503, '当前 DSH 未提供模型服务，无法扩写')
    }
    const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
    const providerIds = new Set((Array.isArray(providers) ? providers : []).map(item => item?.id).filter(Boolean))
    if (explicit !== null && explicit !== undefined) {
      const provider = typeof explicit.provider === 'string' ? explicit.provider.trim() : ''
      const model = typeof explicit.model === 'string' ? explicit.model.trim() : ''
      if (provider === '' || model === '') throw httpError(400, '模型参数不完整')
      if (providerIds.size > 0 && !providerIds.has(provider)) throw httpError(400, `模型提供商「${provider}」未启用`)
      return {
        provider,
        model,
        ...(typeof explicit.reasoningEffort === 'string' && explicit.reasoningEffort !== ''
          ? { reasoningEffort: explicit.reasoningEffort }
          : {}),
      }
    }
    const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
    if (selection !== null && selection !== undefined && typeof selection.provider === 'string' && typeof selection.model === 'string') {
      return selection
    }
    try {
      const catalog = await ctx.get('sessionController')?.modelCatalog?.()
      for (const group of catalog?.groups ?? []) {
        if (providerIds.size > 0 && !providerIds.has(group.id)) continue
        const first = group.models?.[0]
        if (first !== undefined) return { provider: group.id, model: first.id }
      }
    } catch {
      // 目录读取失败时继续走统一报错
    }
    throw httpError(503, '没有可用的模型，无法扩写')
  }

  async function enhanceRequirementDraft(draft, model) {
    const text = requireString(draft, '需求草稿').trim()
    if (text.length === 0) throw httpError(400, '需求草稿不能为空')
    if (text.length > 5000) throw httpError(400, '需求草稿过长，最多 5000 字')
    const route = await resolveEnhanceRoute(model ?? null)
    const llm = ctx.get('llm')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('timeout')), 60_000)
    if (typeof timer.unref === 'function') timer.unref()
    try {
      const call = await llm.prepareCall({
        provider: route.provider,
        model: route.model,
        maxTokens: 3000,
        ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
      }, controller.signal)
      let output = ''
      let finish
      for await (const chunk of call.stream({
        ...call.config,
        system: ENHANCE_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: [{ type: 'text', text }] }],
        signal: controller.signal,
      })) {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') output += chunk.text
        else if (chunk?.type === 'finish') finish = chunk.reason
      }
      if (finish?.kind === 'error' || finish?.kind === 'aborted') {
        throw httpError(502, `模型请求失败${finish?.failure?.message ? `：${finish.failure.message}` : ''}`)
      }
      if (finish?.kind === 'max-tokens') throw httpError(502, '模型输出被截断，请重试或换一个模型')
      const normalized = output.trim()
      if (normalized.length === 0) throw httpError(502, '模型没有返回内容，请重试')
      return normalized.slice(0, 5000)
    } catch (error) {
      if (controller.signal.aborted) throw httpError(504, '扩写超时，请重试')
      if (Number.isInteger(error?.status)) throw error
      throw httpError(502, `扩写失败：${error?.message ?? '未知错误'}`)
    } finally {
      clearTimeout(timer)
    }
  }

  const disposeTools = registerTools()
  ctx.effect(() => () => {
    for (const dispose of disposeTools.splice(0)) {
      try { dispose() } catch { /* 忽略 */ }
    }
  }, 'dsh-lite-kanban: agent tools')

  // ---- 会话运行时（可选服务就绪后再启用） ------------------------------------
  ctx.inject(['agents'], agentCtx => {
    runtime = new SessionRuntime(agentCtx, store)
    runtime.onTaskSettled = () => pumpAutoStarts()
    runtime.onRequirementSettled = requirementId => autoStartEligibleTasks(requirementId)
    // 启动对账：重启后内存守卫已清空，把仍有待执行任务且开启自动接续的需求重新拉起来。
    const resumeTimer = setTimeout(() => pumpAutoStarts(), 1500)
    if (typeof resumeTimer.unref === 'function') resumeTimer.unref()
    const offEvent = agentCtx.on('session/event', (session, event) => {
      return runtime?.onSessionEvent(session?.id, event).catch(error => {
        console.warn('[dsh-lite-kanban] session event settle failed:', error?.message ?? error)
      })
    })
    return () => {
      clearTimeout(resumeTimer)
      try { offEvent?.() } catch { /* 忽略 */ }
      runtime?.dispose()
      runtime = null
    }
  })

  // ---- HTTP + SSE ------------------------------------------------------------
  ctx.inject(['webServer', 'workspaceRegistry'], webCtx => {
    projectFace = {
      list: () => webCtx.workspaceRegistry.list().map(ws => ({ id: ws.id, title: ws.title, path: ws.path })),
    }

    const sse = (req, res) => {
      try {
        assertRequestAllowed(req)
      } catch (error) {
        sendError(res, error)
        return
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.write('retry: 2000\n\n')
      const client = { res }
      sseClients.add(client)
      try {
        res.write(`event: hello\ndata: ${JSON.stringify({ revision: store.revision })}\n\n`)
      } catch {
        // 客户端已断开
      }
      const heartbeat = setInterval(() => {
        try { res.write(': ping\n\n') } catch { /* close 时清理 */ }
      }, 25000)
      if (typeof heartbeat.unref === 'function') heartbeat.unref()
      req.on('close', () => {
        clearInterval(heartbeat)
        sseClients.delete(client)
      })
    }

    const handler = async (req, res) => {
      try {
        assertRequestAllowed(req, { mutating: req.method !== 'GET' && req.method !== 'HEAD' })
        await store.load()
        const url = new URL(req.url ?? '/', 'http://dsh.local')
        const pathname = url.pathname

        if (req.method === 'GET' && pathname === `${ROUTE_PREFIX}/state`) {
          sendJson(res, 200, { ok: true, value: snapshotForClient() })
          return
        }

        if (req.method === 'GET' && pathname === `${ROUTE_PREFIX}/projects`) {
          sendJson(res, 200, { ok: true, value: projectFace.list() })
          return
        }

        if (req.method === 'GET' && pathname === `${ROUTE_PREFIX}/models`) {
          let catalog = { default: null, groups: [], failures: [] }
          try {
            const controller = webCtx.get('sessionController') ?? ctx.get('sessionController')
            if (typeof controller?.modelCatalog === 'function') catalog = await controller.modelCatalog()
          } catch (error) {
            console.warn('[dsh-lite-kanban] 读取模型目录失败：', error?.message ?? error)
          }
          sendJson(res, 200, { ok: true, value: catalog })
          return
        }

        if (req.method === 'POST' && pathname === `${ROUTE_PREFIX}/enhance`) {
          const body = await readJsonBody(req)
          sendJson(res, 200, { ok: true, value: { text: await enhanceRequirementDraft(body.draft, body.model ?? null) } })
          return
        }

        if (pathname === `${ROUTE_PREFIX}/requirements` && req.method === 'POST') {
          const body = await readJsonBody(req)
          sendJson(res, 201, { ok: true, value: await createRequirement(body) })
          return
        }

        const reqMatch = pathname.match(/^\/dsh-lite-kanban\/requirements\/([^/]+)(?:\/(update|start|complete|delete|review|review-start|drafts|split))?$/)
        if (reqMatch !== null) {
          const id = decodeURIComponent(reqMatch[1])
          const action = reqMatch[2] ?? 'get'
          if (action === 'get' && req.method === 'GET') {
            const snapshot = store.snapshot()
            const requirement = findRequirement(snapshot, id)
            sendJson(res, 200, {
              ok: true,
              value: {
                ...requirement,
                taskModel: requirement.taskModel ?? null,
                reviewModel: requirement.reviewModel ?? null,
                phase: requirementPhase(requirement, snapshot),
                tasks: normalTasksOf(snapshot, id),
                review: reviewTaskOf(snapshot, id) ?? null,
              },
            })
            return
          }
          if (req.method !== 'POST') throw httpError(405, '不支持的请求方法')
          const body = await readJsonBody(req)
          if (action === 'update') {
            sendJson(res, 200, { ok: true, value: await updateRequirement(id, body) })
            return
          }
          if (action === 'start') {
            sendJson(res, 200, { ok: true, value: await startRequirement(id, body) })
            return
          }
          if (action === 'complete') {
            sendJson(res, 200, { ok: true, value: await completeRequirement(id, body) })
            return
          }
          if (action === 'delete') {
            sendJson(res, 200, { ok: true, value: await deleteRequirement(id, body) })
            return
          }
          if (action === 'review') {
            sendJson(res, 200, { ok: true, value: await submitReview(id, body) })
            return
          }
          if (action === 'review-start') {
            const triggered = await requireRuntime().maybeTriggerReview(id)
            if (!triggered.started) throw httpError(409, triggered.reason)
            sendJson(res, 200, { ok: true, value: triggered })
            return
          }
          if (action === 'drafts') {
            sendJson(res, 200, { ok: true, value: await saveTaskDrafts(id, body) })
            return
          }
          if (action === 'split') {
            sendJson(res, 200, { ok: true, value: await splitRequirement(id, body) })
            return
          }
        }

        if (pathname === `${ROUTE_PREFIX}/tasks` && req.method === 'POST') {
          const body = await readJsonBody(req)
          sendJson(res, 201, { ok: true, value: await createTask(body) })
          return
        }

        const taskMatch = pathname.match(/^\/dsh-lite-kanban\/tasks\/([^/]+)(?:\/(update|adjust|start|complete|reopen|delete|comment))?$/)
        if (taskMatch !== null) {
          const id = decodeURIComponent(taskMatch[1])
          const action = taskMatch[2] ?? 'get'
          if (action === 'get' && req.method === 'GET') {
            sendJson(res, 200, { ok: true, value: findTask(store.snapshot(), id) })
            return
          }
          if (req.method !== 'POST') throw httpError(405, '不支持的请求方法')
          const body = await readJsonBody(req)
          if (action === 'update') {
            sendJson(res, 200, { ok: true, value: await updateTask(id, body) })
            return
          }
          if (action === 'adjust') {
            sendJson(res, 200, { ok: true, value: await adjustTask(id, body) })
            return
          }
          if (action === 'start') {
            sendJson(res, 200, { ok: true, value: await startTask(id) })
            return
          }
          if (action === 'complete') {
            sendJson(res, 200, { ok: true, value: await completeTask(id, body) })
            return
          }
          if (action === 'reopen') {
            sendJson(res, 200, { ok: true, value: await reopenTask(id, body) })
            return
          }
          if (action === 'delete') {
            sendJson(res, 200, { ok: true, value: await deleteTask(id, body) })
            return
          }
          if (action === 'comment') {
            sendJson(res, 200, { ok: true, value: await addComment(id, body, 'user') })
            return
          }
        }

        throw httpError(404, '接口不存在')
      } catch (error) {
        sendError(res, error)
      }
    }

    const disposePrefix = webCtx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler })
    const disposeSse = webCtx.webServer.register({ kind: 'exact', path: SSE_PATH, handler: sse })
    return () => {
      disposePrefix?.()
      disposeSse?.()
      for (const client of sseClients) {
        try { client.res.end() } catch { /* 忽略 */ }
      }
      sseClients.clear()
    }
  })

  const scheduleTimer = setInterval(() => {
    scanSchedules().catch(error => console.warn('[dsh-lite-kanban] 定时扫描失败：', error?.message ?? error))
  }, 15000)
  if (typeof scheduleTimer.unref === 'function') scheduleTimer.unref()
  ctx.effect(() => () => clearInterval(scheduleTimer), 'dsh-lite-kanban: schedule timer')
}

function nextTaskOrder(data, requirementId) {
  let max = 0
  for (const task of data.tasks) {
    if (task.requirementId === requirementId && task.trashedAt === undefined && Number.isFinite(task.order)) {
      max = Math.max(max, task.order)
    }
  }
  return max + 1000
}
