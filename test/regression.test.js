import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

async function fixture(t, { seed, failSend = false, createDelay = false, noPermissions = false, modernWorkspace = false } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dlk-test-'))
  const file = path.join(home, 'dsh-lite-kanban.json')
  if (seed !== undefined) await writeFile(file, JSON.stringify(seed))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const disposers = [], routes = new Map(), attached = [], created = [], sessions = new Map(), listeners = new Map()
  let release
  const gate = createDelay ? new Promise(resolve => { release = resolve }) : Promise.resolve()
  const projects = ['a', 'b'].map(id => ({ id, title: id, ...(modernWorkspace ? { defaultEnvironmentId: id + '-env' } : { path: path.join(home, id) }), attachSession: async sid => attached.push([id, sid]) }))
  const registry = { list: () => projects, get: id => projects.find(p => p.id === id), ...(modernWorkspace ? { environments: { mainDirectory: id => path.join(home, id.replace('-env', '')) } } : {}) }
  const ctx = {
    effect(fn) { disposers.push(fn()) },
    inject(_services, fn) { disposers.push(fn(ctx)) },
    on(event, fn) { listeners.set(event, fn); return () => listeners.delete(event) },
    get(service) { return ({ workspaceRegistry: registry, sessions: { get: id => sessions.get(id) }, permissionPresets: noPermissions ? undefined : { set() {} } })[service] },
    agents: {
      async create(options) {
        created.push(options)
        await gate
        sessions.set(options.sessionId, { id: options.sessionId })
        return { agent: { inject() {}, followup() { if (failSend) throw Error('send failed') } }, dispose() {} }
      },
    },
    workspaceRegistry: registry,
    webServer: { register(route) { routes.set(route.kind, route.handler); return () => routes.delete(route.kind) } },
    tools: { register() { return () => {} } },
  }
  apply(ctx)
  t.after(async () => { release?.(); for (const dispose of disposers.reverse()) dispose?.(); if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome; await rm(home, { recursive: true, force: true }) })
  async function request(suffix, body) {
    const req = new EventEmitter()
    req.url = '/dsh-lite-kanban' + suffix
    req.method = body === undefined ? 'GET' : 'POST'
    req.headers = { 'content-type': 'application/json', 'x-liteboard-client': '1', host: 'localhost' }
    let code, payload
    const res = { writeHead(status) { code = status }, end(data) { payload = JSON.parse(data) } }
    const pending = routes.get('prefix')(req, res)
    if (body !== undefined) {
      // The handler loads storage asynchronously before attaching body listeners.
      while (req.listenerCount('data') === 0 && code === undefined) await new Promise(resolve => setImmediate(resolve))
      if (code === undefined) { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end') }
    }
    await pending
    return { code, ...payload }
  }
  const state = async () => (await request('/state')).value
  const future = Date.now() + 3600000
  async function requirement(projectId = 'a') {
    const result = await request('/requirements', { title: 'Test', projectId, scheduleAt: future })
    assert.equal(result.code, 201)
    return result.value
  }
  return { request, state, requirement, created, attached, release, file, home, listeners }
}

test('failed task validation leaves requirement and persistent data unchanged', async t => {
  const f = await fixture(t)
  const r = await f.requirement()
  const before = await f.state()
  const invalid = await f.request('/tasks', { requirementId: r.id, title: '', projectId: 'a' })
  assert.equal(invalid.code, 400)
  assert.deepEqual(await f.state(), before)
  const saved = JSON.parse(await readFile(f.file, 'utf8'))
  assert.equal(saved.requirements[0].status, 'pending')
})

test('invalid requirement project cannot be saved', async t => {
  const f = await fixture(t)
  const r = await f.requirement()
  const result = await f.request('/requirements/' + r.id + '/update', { ifVersion: r.version, projectId: 'missing' })
  assert.equal(result.code, 400)
  assert.equal((await f.state()).requirements[0].projectId, 'a')
})

test('overlapping session starts attach each session to its own project', async t => {
  const f = await fixture(t, { createDelay: true })
  const a = await f.requirement('a'), b = await f.requirement('b')
  const p1 = f.request('/requirements/' + a.id + '/start', {})
  while (f.created.length < 1) await new Promise(resolve => setImmediate(resolve))
  const p2 = f.request('/requirements/' + b.id + '/start', {})
  while (f.created.length < 2) await new Promise(resolve => setImmediate(resolve))
  f.release()
  assert.equal((await p1).code, 200)
  assert.equal((await p2).code, 200)
  assert.deepEqual(f.attached, [['a', f.created[0].sessionId], ['b', f.created[1].sessionId]])
})

test('unknown project never starts a session in the default directory', async t => {
  const f = await fixture(t, { seed: { version: 2, revision: 1, requirements: [{ id: 'r1', title: 'Missing project', projectId: 'missing', status: 'pending', version: 1 }], tasks: [], sessionLinks: [] } })
  const result = await f.request('/requirements/r1/start', {})
  assert.equal(result.code, 400)
  assert.equal(f.created.length, 0)
})

test('invalid stored JSON is not replaced by an empty board', async t => {
  const f = await fixture(t)
  await writeFile(f.file, '{ broken')
  const result = await f.request('/requirements', { title: 'Test', projectId: 'a', scheduleAt: Date.now() + 3600000 })
  assert.equal(result.code, 503)
  assert.equal(await readFile(f.file, 'utf8'), '{ broken')
})

test('task send failure rolls card back to pending', async t => {
  const f = await fixture(t, { failSend: true })
  const r = await f.requirement()
  const task = (await f.request('/tasks', { title: 'Task', requirementId: r.id })).value
  assert.equal((await f.request('/tasks/' + task.id + '/start', {})).code, 500)
  const after = (await f.request('/tasks/' + task.id)).value
  assert.equal(after.status, 'pending')
  assert.match(after.sessionError, /send failed/)
})

test('failed persistence does not publish new in-memory state', async t => {
  const f = await fixture(t)
  const r = await f.requirement()
  const before = await f.state()
  // Block the store's next temporary write without modifying its original data file.
  await mkdir(f.file + '.' + process.pid + '.tmp')
  const result = await f.request('/requirements/' + r.id + '/update', { ifVersion: r.version, title: 'Changed' })
  assert.equal(result.code, 500)
  assert.deepEqual(await f.state(), before)
  assert.equal(JSON.parse(await readFile(f.file, 'utf8')).requirements[0].title, 'Test')
})

test('concurrent initial state reads never see an empty board', async t => {
  const f = await fixture(t, { seed: { version: 2, revision: 7, requirements: [{ id: 'r1', status: 'pending' }], tasks: [], sessionLinks: [] } })
  const states = await Promise.all(Array.from({ length: 10 }, () => f.state()))
  assert.ok(states.every(state => state.revision === 7 && state.requirements[0]?.id === 'r1'))
})

test('unsupported old format is preserved instead of silently reset', async t => {
  const seed = { version: 1, tasks: [{ title: 'Keep me' }] }
  const f = await fixture(t, { seed })
  assert.equal((await f.request('/state')).code, 503)
  assert.deepEqual(JSON.parse(await readFile(f.file, 'utf8')), seed)
})

test('requirement must not start when read-only permission cannot be enforced', async t => {
  const f = await fixture(t, { noPermissions: true })
  const r = await f.requirement()
  const result = await f.request('/requirements/' + r.id + '/start', {})
  assert.equal(result.code, 503)
  assert.equal((await f.state()).requirements[0].status, 'pending')
})

test('requirement send error does not leave it running', async t => {
  const f = await fixture(t, { failSend: true })
  const r = await f.requirement()
  assert.equal((await f.request('/requirements/' + r.id + '/start', {})).code, 500)
  assert.equal((await f.state()).requirements[0].status, 'pending')
})

async function completedTask(f) {
  const r = await f.requirement()
  const task = (await f.request('/tasks', { title: 'Task', requirementId: r.id })).value
  const started = (await f.request('/tasks/' + task.id + '/start', {})).value
  assert.equal(started.status, 'running')
  const result = await f.request('/tasks/' + task.id + '/complete', { ifVersion: started.version })
  assert.equal(result.code, 200)
  return { r, task: result.value.task }
}

test('automatic review starts only after completed task turn ends', async t => {
  const f = await fixture(t)
  const { r, task } = await completedTask(f)
  assert.equal(f.created.length, 1)
  assert.equal((await f.request('/requirements/' + r.id + '/review-start', {})).code, 409)
  await f.listeners.get('session/event')({ id: task.sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(f.created.length, 2)
  assert.equal((await f.state()).tasks.find(t => t.kind === 'review').status, 'running')
})

test('simultaneous review requests create just one review session', async t => {
  const seed = { version: 2, revision: 1, requirements: [{ id: 'r1', status: 'done', version: 1, title: 'Test', projectId: 'a', completionEpoch: 1 }], tasks: [
    { id: 't1', requirementId: 'r1', kind: 'normal', status: 'done', title: 'Task' },
    { id: 't2', requirementId: 'r1', kind: 'review', status: 'pending', version: 1, review: {}, comments: [] },
  ], sessionLinks: [] }
  const f = await fixture(t, { seed, createDelay: true })
  const first = f.request('/requirements/r1/review-start', {})
  while (f.created.length < 1) await new Promise(resolve => setImmediate(resolve))
  const second = await f.request('/requirements/r1/review-start', {})
  assert.equal(second.code, 409)
  f.release()
  assert.equal((await first).code, 200)
  assert.equal(f.created.length, 1)
})

test('blocked review has blocked phase and can be manually restarted', async t => {
  const seed = { version: 2, revision: 1, requirements: [{ id: 'r1', status: 'done', version: 1, title: 'Test', projectId: 'a', completionEpoch: 1 }], tasks: [
    { id: 't1', requirementId: 'r1', kind: 'normal', status: 'done', title: 'Task' },
    { id: 't2', requirementId: 'r1', kind: 'review', status: 'pending', version: 1, review: {}, comments: [] },
  ], sessionLinks: [] }
  const f = await fixture(t, { seed })
  assert.equal((await f.request('/requirements/r1/review', { verdict: 'blocked' })).code, 200)
  assert.equal((await f.state()).requirements[0].phase, 'blocked')
  assert.equal((await f.request('/requirements/r1/review-start', {})).code, 200)
})

test('review send error rolls review card back to pending', async t => {
  const seed = { version: 2, revision: 1, requirements: [{ id: 'r1', status: 'done', version: 1, title: 'Test', projectId: 'a', completionEpoch: 1 }], tasks: [
    { id: 't1', requirementId: 'r1', kind: 'normal', status: 'done', title: 'Task' },
    { id: 't2', requirementId: 'r1', kind: 'review', status: 'pending', version: 1, review: {}, comments: [] },
  ], sessionLinks: [] }
  const f = await fixture(t, { seed, failSend: true })
  assert.equal((await f.request('/requirements/r1/review-start', {})).code, 500)
  assert.equal((await f.state()).tasks.find(t => t.kind === 'review').status, 'pending')
})

test('DSH 0.4 workspace environment resolves main directory and session cwd', async t => {
  const f = await fixture(t, { modernWorkspace: true })
  assert.deepEqual((await f.request('/projects')).value.map(p => p.path), [path.join(f.home, 'a'), path.join(f.home, 'b')])
  const r = await f.requirement('b')
  const result = await f.request('/requirements/' + r.id + '/start', {})
  assert.equal(result.code, 200)
  assert.equal(f.created[0].meta.cwd, path.join(f.home, 'b'))
  assert.equal(f.attached[0][0], 'b')
})

test('failed adjustment preserves prior completed status for retry', async t => {
  const finishedAt = '2026-12-28T00:00:00.000Z'
  const seed = { version: 2, revision: 1, requirements: [{ id: 'r1', status: 'done', version: 1, title: 'Test', projectId: 'a', completionEpoch: 1 }], tasks: [
    { id: 't1', requirementId: 'r1', kind: 'normal', status: 'done', title: 'Task', version: 1, sessionId: '', sessionHistory: [], finishedAt, comments: [] },
    { id: 't2', requirementId: 'r1', kind: 'review', status: 'pending', version: 1, review: {}, comments: [] },
  ], sessionLinks: [] }
  const f = await fixture(t, { seed, failSend: true })
  const result = await f.request('/tasks/t1/adjust', { content: 'Fix it', ifVersion: 1 })
  assert.equal(result.code, 200)
  assert.match(result.value.sendError, /send failed/)
  assert.equal(result.value.task.status, 'done')
  assert.equal(result.value.task.finishedAt, finishedAt)
})
