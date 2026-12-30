import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { readProgressFile, readProgressFileText } from '../src/app/progress-files.ts'
import { MemberApi } from '../src/app/member-api.ts'
import { ProjectChange, ProjectInput, Projects } from '../src/app/projects.ts'
import type { SourceDelivery } from '../src/sources/kind.ts'
import { dingTalkKind } from '../src/sources/dingtalk.ts'
import type { OutboundMessage } from '../src/core/index.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let host: Host | undefined
let directory: string
afterEach(async () => {
  await host?.stop()
  if (directory) rmSync(directory, { recursive: true, force: true })
})

const proposed = { private: false, action: 'progress', workStarted: true, summary: '完成首批实验', blocker: '', reply: '结果已整理。' }

async function setup() {
  const propose = vi.fn()
  const assess = vi.fn(async (prompt: string) => ({
    reason: 'milestone', publicSummary: JSON.parse(prompt.split('\n').at(-1)!).summary as string,
  }))
  const h = host = await startRuntime(undefined, undefined, undefined, undefined, undefined, {
    name: 'Test planner', propose: (prompt, schema, signal) =>
      'publicSummary' in (schema as { properties: object }).properties ? assess(prompt) : propose(prompt, schema, signal),
  })
  const send = vi.fn(async (_message: OutboundMessage): Promise<SourceDelivery> => ({ transport: 'application-group-api', providerReceiptId: 'secret' }))
  h.runtime.sources.register(dingTalkKind(send))
  const store = h.runtime.store
  store.saveSettings({ ...store.settings(), sources: { ...store.settings().sources, dingtalk: { enabled: true, config: {} } } })
  const projects = new Projects(store)
  let p = projects.create(ProjectInput.parse({ name: 'Pilot', dingTalkGroup: 'room' }))
  const change = (value: unknown) => {
    p = projects.change(p.id, ProjectChange.parse({ revision: projects.detail(p.id).revision, change: value }))
  }
  change({ kind: 'new-member', value: { name: 'Alice' } })
  change({ kind: 'new-member', value: { name: 'Bob' } })
  const memberId = p.members.find(m => m.name === 'Alice')!.id
  change({ kind: 'task', value: { title: 'Experiments', ownerId: memberId } })
  change({ kind: 'task', value: { title: 'Unrelated', ownerId: p.members.find(m => m.name === 'Bob')!.id } })
  const taskId = p.tasks.find(t => t.ownerId === memberId)!.id
  directory = mkdtempSync(join(tmpdir(), 'member-api-'))
  const file = join(directory, 'grants.json')
  const token = randomBytes(32).toString('base64url')
  const grant = { memberId, agentId: randomUUID(), projects: [p.id], name: 'Member laptop',
    digest: createHash('sha256').update(token).digest('hex'), expiresAt: '2099-01-01T00:00:00Z',
    scopes: ['tasks:read', 'progress:write', 'group:notify', 'messages:send'] }
  const authorize = (entries: unknown) => writeFileSync(file, JSON.stringify(entries), { mode: 0o600 })
  authorize([grant])
  const api = new MemberApi(h.runtime, file)
  const call = (request: object, auth = 'Bearer ' + token) => api.handle(auth, request)
  const task = () => projects.detail(p.id).tasks.find(t => t.id === taskId)!
  const progress = { action: 'progress', projectId: p.id, taskId, requestKey: 'run-1',
    body: { summary: '10 of 12', workStarted: true, expectedProjectRevision: p.revision } }
  const message = { action: 'message', projectId: p.id, requestKey: 'turn-1', body: { text: '记录首批实验已完成', intent: 'apply' } }
  return { h, grant, authorize, call, send, propose, assess, progress, message, task, p, change }
}

it('applies once with the real owner, preserves queue order and returns a private durable receipt', async () => {
  const { h, progress, grant, call, task, send, authorize } = await setup()
  const result = call(progress)
  expect(result).toMatchObject({ business: { state: 'applied', previousStatus: 'todo', currentStatus: 'in-progress' },
    groupDelivery: { state: 'queued' } })
  expect(call(progress)).toEqual(result)
  expect(task().progress).toMatchObject([{ actorId: grant.memberId, source: 'member-api' }])
  expect(() => call({ ...progress, body: { summary: 'different' } })).toThrow('idempotency_conflict')
  expect(() => call({ ...progress, requestKey: 'new' })).toThrow('revision_conflict')
  await h.runtime.idle()
  expect(send).toHaveBeenCalledTimes(1)
  expect(send.mock.calls[0]![0]).toMatchObject({ channel: { address: { conversationId: 'room' } }, text: expect.stringContaining('10 of 12') })
  const inbox = call({ action: 'inbox', after: 0 })
  expect(inbox).toMatchObject({ events: [{ type: 'progress.applied' }, { type: 'group.delivery', groupDelivery: { state: 'accepted' } }] })
  expect(JSON.stringify(inbox)).not.toContain('secret')
  const operation = { action: 'operation', operationId: (result as { operationId: string }).operationId }
  expect(call(operation)).toMatchObject({ groupDelivery: { state: 'accepted' } })
  authorize([{ ...grant, agentId: randomUUID() }])
  expect(() => call(operation)).toThrow('not_found')
  expect(call({ action: 'inbox', after: 0 })).toMatchObject({ events: [] })
})

it('rejects impersonation, cross-project reads, other owners, expired and revoked credentials', async () => {
  const { grant, authorize, call, p, progress } = await setup()
  const query = { action: 'tasks', projectId: p.id }
  expect(() => call(query, '')).toThrow('invalid_token')
  expect(call(query)).toMatchObject({ tasks: [{ title: 'Experiments' }] })
  expect(JSON.stringify(call(query))).not.toContain('Unrelated')
  expect(() => call({ ...query, projectId: 'elsewhere' })).toThrow('not_found')
  expect(() => call({ ...progress, taskId: p.tasks.find(t => t.ownerId !== grant.memberId)!.id })).toThrow('not_found')
  expect(() => call({ ...progress, body: { ...progress.body, actorId: null } })).toThrow('invalid_request')
  authorize([{ ...grant, scopes: ['tasks:read'] }])
  expect(() => call(progress)).toThrow('scope_required')
  authorize([{ ...grant, expiresAt: '2000-01-01T00:00:00Z' }])
  expect(() => call(query)).toThrow('invalid_token')
  authorize([])
  expect(() => call(query)).toThrow('invalid_token')
})

it('keeps a future plan todo and honors a private report', async () => {
  const { h, call, progress, task, send } = await setup()
  expect(call({ ...progress, body: { summary: '明天开始', notify: 'private' } }))
    .toMatchObject({ business: { currentStatus: 'todo' }, groupDelivery: { state: 'not_required' } })
  await h.runtime.idle()
  expect(task().status).toBe('todo')
  expect(send).not.toHaveBeenCalled()
})

it('extracts a natural language report once and enforces scope before committing', async () => {
  const { h, call, message, task, propose, send } = await setup()
  propose.mockResolvedValue({ ...proposed, taskId: task().id })
  expect(call(message)).toMatchObject({ business: { state: 'queued' } })
  call(message)
  await h.runtime.idle()
  expect(propose).toHaveBeenCalledTimes(1)
  expect(propose.mock.calls[0]![0]).not.toContain('Unrelated')
  expect(propose.mock.calls[0]![0]).toContain('Super Org 会另行判断')
  expect(call(message)).toMatchObject({ business: { state: 'applied' }, groupDelivery: { state: 'accepted' } })
  expect(task().status).toBe('in-progress')
  expect(send).toHaveBeenCalledTimes(1)
})

it('cannot promote a question or an unauthorized model suggestion into a write', async () => {
  const { h, call, message, task, propose, send, p } = await setup()
  propose.mockResolvedValueOnce({ ...proposed, taskId: task().id })
    .mockResolvedValueOnce({ ...proposed, taskId: p.tasks.find(t => t.id !== task().id)!.id })
  call({ ...message, requestKey: 'ask', body: { text: '怎么开始？' } })
  call(message)
  await h.runtime.idle()
  expect(task().progress ?? []).toEqual([])
  expect(send).not.toHaveBeenCalled()
  expect(call(message)).toMatchObject({ business: { state: 'needs_input' } })
})

it('rechecks permissions after model latency and rejects the write after revocation', async () => {
  const { h, call, message, task, propose, send, authorize, grant } = await setup()
  propose.mockImplementation(async () => {
    authorize([])
    return { ...proposed, taskId: task().id }
  })
  call(message)
  await h.runtime.idle()
  authorize([grant])
  expect(call(message)).toMatchObject({ business: { state: 'rejected' } })
  expect(task().progress ?? []).toEqual([])
  expect(send).not.toHaveBeenCalled()
})

it('does not send an extra group message for a write-only grant or lose the saved result on delivery uncertainty', async () => {
  const { h, grant, authorize, call, progress, task, send } = await setup()
  authorize([{ ...grant, scopes: ['progress:write'] }])
  expect(() => call({ ...progress, body: { summary: 'hello', notify: 'group' } })).toThrow('scope_required')
  expect(call(progress)).toMatchObject({ groupDelivery: { state: 'not_required' } })
  authorize([grant])
  send.mockResolvedValueOnce({ transport: 'application-group-api', notDelivered: 'deliveryUnknown' })
  const request = { ...progress, requestKey: 'second', body: { summary: 'more' } }
  call(request)
  await h.runtime.idle()
  expect(call(request)).toMatchObject({ business: { state: 'applied' }, groupDelivery: { state: 'unknown' } })
  expect(send).toHaveBeenCalledTimes(1)
  expect(task().progress).toHaveLength(2)
  const first = call({ action: 'inbox', after: 0 }) as { nextCursor: string }
  expect(call({ action: 'inbox', after: Number(first.nextCursor) })).toMatchObject({ events: [] })
})

it('rolls back progress and the operation together if the notice cannot be queued', async () => {
  const { h, call, task, progress } = await setup()
  vi.spyOn(h.runtime.communication, 'notify').mockImplementationOnce(() => { throw new Error('interrupted') })
  expect(() => call(progress)).toThrow('interrupted')
  expect(task().progress ?? []).toEqual([])
  expect(call({ action: 'inbox', after: 0 })).toMatchObject({ events: [] })
  expect(call(progress)).toMatchObject({ business: { currentStatus: 'in-progress' } })
  expect(task().progress).toHaveLength(1)
})

it('declines a stale planner result even if the member has remained the owner', async () => {
  const { h, call, message, task, change, propose, send } = await setup()
  propose.mockImplementation(async () => {
    change({ kind: 'task-priority', id: task().id, priority: 'do' })
    return { ...proposed, taskId: task().id }
  })
  call(message)
  await h.runtime.idle()
  expect(call(message)).toMatchObject({ business: { state: 'needs_input' } })
  expect(task().progress ?? []).toEqual([])
  expect(send).not.toHaveBeenCalled()
})

const automatic = (text: string, requestKey = 'direct') => ({
  action: 'message', requestKey, body: { text, intent: 'apply' },
})

async function multiProject(title = '整理实验报告') {
  const context = await setup()
  const { h, grant, authorize } = context
  const projects = new Projects(h.runtime.store)
  let other = projects.create(ProjectInput.parse({ name: 'Benchmark', dingTalkGroup: 'other-room' }))
  other = projects.change(other.id, ProjectChange.parse({ revision: other.revision,
    change: { kind: 'add-member', memberId: grant.memberId } }))
  other = projects.change(other.id, ProjectChange.parse({ revision: other.revision,
    change: { kind: 'task', value: { title, ownerId: grant.memberId } } }))
  authorize([{ ...grant, projects: [...grant.projects, other.id] }])
  return { ...context, other, projects }
}

it('accepts a message without ids and never reroutes a retry after project access changes', async () => {
  const { h, propose, call, task, grant, authorize, send, other, p } = await multiProject()
  authorize([grant])
  const message = automatic('已完成第一轮')
  propose.mockResolvedValue({ ...proposed, taskId: task().id })
  call(message)
  await h.runtime.idle()
  expect(call(message)).toMatchObject({ projectId: p.id, projectName: 'Pilot', business: { state: 'applied' } })
  authorize([{ ...grant, projects: [other.id] }])
  expect(() => call(message)).toThrow('not_found')
  expect(call({ action: 'inbox', after: 0 })).toMatchObject({ events: [] })
  expect(propose).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledTimes(1)
})

it('routes a unique owned task title to the correct project and its own group', async () => {
  const { h, propose, call, task, send, other } = await multiProject()
  const query = call({ action: 'myTasks' })
  expect(query).toMatchObject({ projects: [{ projectName: 'Pilot', tasks: [{ title: 'Experiments' }] },
    { projectName: 'Benchmark', tasks: [{ title: '整理实验报告' }] }] })
  expect(JSON.stringify(query)).not.toContain('Unrelated')
  propose.mockResolvedValue({ ...proposed, taskId: other.tasks[0]!.id })
  const message = automatic('整理实验报告已完成初稿')
  call(message)
  await h.runtime.idle()
  expect(call(message)).toMatchObject({ projectId: other.id, business: { state: 'applied' } })
  expect(propose).toHaveBeenCalledTimes(1)
  expect(propose.mock.calls[0]![0]).not.toContain('Experiments')
  expect(send.mock.calls[0]![0].channel.address.conversationId).toBe('other-room')
  expect(task().progress ?? []).toEqual([])
})

it('clarifies shared task titles, then accepts the project name without requiring a project ID', async () => {
  const { h, propose, call, send, other, authorize, grant } = await multiProject('Experiments')
  const first = automatic('Experiments 完成了')
  const queued = call(first) as { operationId: string }
  await h.runtime.idle()
  expect(call({ action: 'operation', operationId: queued.operationId })).toMatchObject({
    candidates: ['Pilot', 'Benchmark'], business: { state: 'needs_input' },
  })
  expect(propose).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
  propose.mockResolvedValue({ ...proposed, taskId: other.tasks[0]!.id })
  const second = { ...first, requestKey: 'clarified', body: { ...first.body, projectName: 'benchmark' } }
  call(second)
  await h.runtime.idle()
  expect(call(second)).toMatchObject({ projectName: 'Benchmark', business: { state: 'applied' } })
  authorize([grant])
  expect(JSON.stringify(call({ action: 'inbox', after: 0 }))).not.toContain('Benchmark')
})

it('refuses conflicting cues, a missing project hint, and model routing without matching evidence', async () => {
  const { h, propose, call, send, other } = await multiProject()
  propose.mockResolvedValue({ projectId: other.id, evidence: '报告' })
  for (const text of ['Pilot 里整理实验报告的工作已开始', '我做完第一步了', '请更新 Pilot 和 Benchmark']) {
    const input = automatic(text, randomUUID())
    call(input)
    await h.runtime.idle()
    expect(call(input)).toMatchObject({ business: { state: 'needs_input' } })
  }
  const input = automatic('今天完成初稿', 'wrong-name')
  call({ ...input, body: { ...input.body, projectName: 'Missing' } })
  await h.runtime.idle()
  expect(propose).toHaveBeenCalledTimes(1)
  expect(send).not.toHaveBeenCalled()
})

it('uses only a verified, distinctive fragment for natural language project selection', async () => {
  const { h, propose, call, send, other } = await multiProject('编写涡轮压缩方案')
  propose.mockResolvedValueOnce({ projectId: other.id, evidence: '涡轮压缩' })
    .mockResolvedValueOnce({ ...proposed, taskId: other.tasks[0]!.id })
  const request = automatic('涡轮压缩的方案写完了一半')
  call(request)
  await h.runtime.idle()
  expect(call(request)).toMatchObject({ projectId: other.id, business: { state: 'applied' } })
  expect(propose.mock.calls[0]![0]).not.toContain('Unrelated')
  expect(propose.mock.calls[1]![0]).not.toContain('Experiments')
  expect(send).toHaveBeenCalledTimes(1)
})

it('blocks a task transfer during inference, but tolerates independent teammate progress', async () => {
  const { h, change, call, propose, send, p, task } = await setup()
  const teammate = p.tasks.find(t => t.id !== task().id)!
  const projects = new Projects(h.runtime.store)
  propose.mockImplementationOnce(async () => {
    projects.recordProgress(p.id, teammate.id, { summary: 'teammate report' },
      { actorId: teammate.ownerId, source: 'member-api', messageId: 'other' })
    return { ...proposed, taskId: task().id }
  })
  const first = automatic('登记第一阶段结果')
  call(first)
  await h.runtime.idle()
  expect(call(first)).toMatchObject({ business: { state: 'applied' } })
  expect(projects.detail(p.id).tasks.find(t => t.id === teammate.id)!.progress).toHaveLength(1)
  propose.mockImplementationOnce(async () => {
    change({ kind: 'task', id: task().id, value: { title: task().title, ownerId: teammate.ownerId, status: 'in-progress' } })
    return { ...proposed, taskId: task().id }
  })
  const second = automatic('更新第二阶段结果', 'phase2')
  call(second)
  await h.runtime.idle()
  expect(call(second)).toMatchObject({ business: { state: 'rejected' } })
  expect(task().progress).toHaveLength(1)
  expect(send).toHaveBeenCalledTimes(1)
})

it('runs different members concurrently, orders the same member across devices and isolates receipts', async () => {
  const { h, p, task, call, propose, send, grant, authorize } = await setup()
  const bob = p.tasks.find(t => t.ownerId !== grant.memberId)!
  const device = (memberId: string) => {
    const token = randomBytes(32).toString('base64url')
    return { auth: 'Bearer ' + token, grant: { ...grant, memberId, agentId: randomUUID(),
      digest: createHash('sha256').update(token).digest('hex') } }
  }
  const laptop = device(grant.memberId)
  const colleague = device(bob.ownerId!)
  authorize([grant, laptop.grant, colleague.grant])
  const waiting = Promise.withResolvers<void>()
  const started: string[] = []
  propose.mockImplementation(async (prompt: string) => {
    const context = JSON.parse(prompt.split('\n').at(-1)!)
    started.push(context.text)
    if (context.text === 'first') await waiting.promise
    if (context.text === 'second') return { ...proposed, action: 'answered', taskId: '', reply: 'OK' }
    return { ...proposed, taskId: context.tasks[0].id, summary: context.text }
  })
  const first = automatic('first', 'k1')
  const second = { ...automatic('second', 'k1'), body: { text: 'second' } }
  const other = automatic('other', 'k1')
  call(first)
  call(second, laptop.auth)
  call(other, colleague.auth)
  try {
    await vi.waitFor(() => expect(call({ action: 'inbox', after: 0 }, colleague.auth))
      .toMatchObject({ events: [{ type: 'progress.applied' }, { type: 'group.delivery' }] }))
    expect(started).toEqual(['first', 'other'])
    expect(call({ action: 'inbox', after: 0 })).toMatchObject({ events: [] })
    expect(call({ action: 'inbox', after: 0 }, laptop.auth)).toMatchObject({ events: [] })
  } finally { waiting.resolve() }
  await h.runtime.idle()
  expect(started).toEqual(['first', 'other', 'second'])
  expect(propose.mock.calls[2]![0]).toContain('"latestProgress":{"at"')
  expect(propose.mock.calls[2]![0]).not.toContain('Unrelated')
  expect(task().progress).toHaveLength(1)
  expect(call(other, colleague.auth)).toMatchObject({ business: { taskId: bob.id, state: 'applied' } })
  expect(call(first)).toMatchObject({ business: { taskId: task().id, state: 'applied' } })
  expect(send).toHaveBeenCalledTimes(2)
})

it('never falls back to another project when membership changes after an unscoped message was queued', async () => {
  const { h, grant, call, propose, other, projects, send } = await multiProject()
  const input = automatic('登记 Benchmark 的第一批结果')
  const operation = call(input) as { operationId: string }
  const transferred = projects.change(other.id, ProjectChange.parse({ revision: other.revision,
    change: { kind: 'task', id: other.tasks[0]!.id, value: { title: other.tasks[0]!.title, ownerId: null } } }))
  projects.change(other.id, ProjectChange.parse({ revision: transferred.revision,
    change: { kind: 'remove-member', memberId: grant.memberId } }))
  await h.runtime.idle()
  expect(call({ action: 'operation', operationId: operation.operationId })).toMatchObject({ business: { state: 'rejected' } })
  expect(propose).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})

it('lets Super Org decline even an explicit group request, keeping FIFO and telling the caller why', async () => {
  const { h, call, progress, assess, send, p } = await setup()
  const gate = Promise.withResolvers<void>()
  assess.mockImplementationOnce(async () => { await gate.promise; return { reason: 'plan', publicSummary: 'never send' } })
  const request = { ...progress, body: { summary: '下周再开始', notify: 'group' } }
  expect(call(request)).toMatchObject({ business: { state: 'applied', currentStatus: 'todo' },
    groupDelivery: { state: 'queued', reason: 'assessing' } })
  const channel = h.runtime.projectChannels.forNotice(p, undefined, 'dingtalk')!
  h.runtime.communication.notify({ id: 'next', kind: 'notice', text: 'later', channel })
  try {
    await vi.waitFor(() => expect(assess).toHaveBeenCalledTimes(1))
    expect(send).not.toHaveBeenCalled()
    expect(h.runtime.store.receipts.firstInConversation(channel)).toMatchObject({ composing: true, text: '' })
  } finally { gate.resolve() }
  await h.runtime.idle()
  expect(send.mock.calls.map(([msg]) => msg.text)).toEqual(['later'])
  expect(call(request)).toMatchObject({ groupDelivery: { state: 'not_required', reason: 'plan' } })
  expect(call({ action: 'inbox', after: 0 })).toMatchObject({ events: [
    { type: 'progress.applied' }, { type: 'group.decision', groupDelivery: { reason: 'plan' } },
  ] })
})

it('assesses only the current report and previous public summaries and suppresses repeated facts across both inputs', async () => {
  const { h, call, progress, message, task, propose, assess, send } = await setup()
  const hidden = { ...progress, body: { summary: 'private detail', notify: 'private' } }
  expect(call(hidden)).toMatchObject({ groupDelivery: { reason: 'private' } })
  const natural = { ...proposed, taskId: task().id, summary: '10/12 已通过。', blocker: '等 GPU' }
  propose.mockResolvedValue(natural)
  assess.mockResolvedValueOnce({ reason: 'blocked', publicSummary: '首轮剩两项等待 GPU。' })
  call(message)
  await h.runtime.idle()
  expect(call(message)).toMatchObject({ groupDelivery: { state: 'accepted', reason: 'blocked' } })
  expect(send.mock.calls[0]![0].text).toContain('首轮剩两项等待 GPU。')
  expect(send.mock.calls[0]![0].text).not.toContain('10/12')
  const repeat = { ...progress, requestKey: 'another', body: { summary: natural.summary, blocker: natural.blocker } }
  call(repeat)
  const daily = { ...progress, requestKey: 'daily', body: { summary: '今天校对了记录。' } }
  assess.mockResolvedValueOnce({ reason: 'routine', publicSummary: '' })
  call(daily)
  await h.runtime.idle()
  expect(call(repeat)).toMatchObject({ groupDelivery: { reason: 'duplicate', state: 'not_required' } })
  expect(call(daily)).toMatchObject({ groupDelivery: { reason: 'routine' } })
  expect(assess).toHaveBeenCalledTimes(2)
  expect(assess.mock.calls[1]![0]).toContain('首轮剩两项等待 GPU。')
  expect(JSON.stringify(assess.mock.calls)).not.toMatch(/private detail|Unrelated/u)
  expect(task().progress).toHaveLength(4)
  expect(send).toHaveBeenCalledTimes(1)
})

it('honors a natural language privacy instruction before the notification decision', async () => {
  const { h, call, task, propose, assess, send } = await setup()
  propose.mockResolvedValue({ ...proposed, taskId: task().id, private: true })
  const request = automatic('首批实验完成，只登记，别发群。')
  call(request)
  await h.runtime.idle()
  expect(call(request)).toMatchObject({ business: { state: 'applied' }, groupDelivery: { state: 'not_required', reason: 'private' } })
  expect(assess).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})

it('keeps progress without broadcasting raw facts if the planner fails or returns unsafe content', async () => {
  const { h, call, progress, task, assess, send } = await setup()
  assess.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ reason: 'help', publicSummary: 'https://example.org' })
  for (const requestKey of ['failure', 'secret']) {
    const request = { ...progress, requestKey, body: { summary: '测试数据' } }
    call(request)
    await h.runtime.idle()
    expect(call(request)).toMatchObject({ business: { state: 'applied' }, groupDelivery: { state: 'failed', reason: 'assessment_failed' } })
  }
  expect(task().progress).toHaveLength(2)
  expect(send).not.toHaveBeenCalled()
})

it('checks ownership again after the notification decision and discards stale summaries', async () => {
  const { h, call, progress, assess, send, task, change } = await setup()
  assess.mockImplementationOnce(async () => {
    change({ kind: 'task', id: task().id, value: { title: task().title, ownerId: null, status: 'in-progress' } })
    return { reason: 'started', publicSummary: '实验已经开始' }
  })
  const { operationId } = call(progress) as { operationId: string }
  await h.runtime.idle()
  expect(call({ action: 'operation', operationId })).toMatchObject({ groupDelivery: { state: 'not_required', reason: 'stale' } })
  expect(send).not.toHaveBeenCalled()
})

function upload(name = '研究报告.html', html = '<h1>研究结果</h1><script>privateScript()</script>') {
  return { name, sha256: createHash('sha256').update(html).digest('hex'), base64: Buffer.from(html).toString('base64') }
}

it('binds exact bytes to progress after routing without sending them to the planner or the group', async () => {
  const { h, call, message, task, propose, send, assess, p, authorize, grant } = await setup()
  const { store } = h.runtime
  propose.mockResolvedValue({ ...proposed, taskId: task().id })
  const file = upload()
  const request = { ...message, projectId: undefined, body: { ...message.body, files: [file] } }
  expect(call(request)).toMatchObject({ business: { state: 'queued' } })
  const row = store.db.prepare('SELECT id FROM progress_file').get()!
  const query = { action: 'file', fileId: String(row.id) }
  expect(() => call(query)).toThrow('not_found')
  expect(JSON.stringify(store.db.prepare("SELECT * FROM effect WHERE kind = 'member-message'").all())).not.toContain(file.base64)
  await h.runtime.idle()
  const entry = task().progress![0]!
  const ref = entry.files![0]!
  expect(ref).toEqual({ name: file.name, fileId: query.fileId, size: Buffer.from(file.base64, 'base64').length, sha256: file.sha256 })
  expect(call(request)).toMatchObject({ business: { state: 'applied', files: [ref] } })
  expect(call(query)).toEqual({ ...ref, base64: file.base64 })
  const location = { projectId: p.id, taskId: task().id, progressId: entry.id, fileId: ref.fileId }
  expect(readProgressFile(store, { ...location, taskId: 'wrong' })).toBeUndefined()
  expect(await readProgressFileText(store, location, new AbortController().signal)).toEqual({ text: '研究结果', partial: true })
  expect(send).toHaveBeenCalledTimes(1)
  const external = JSON.stringify([send.mock.calls, propose.mock.calls, assess.mock.calls])
  for (const value of [file.name, file.base64, 'privateScript']) expect(external).not.toContain(value)
  expect(() => call({ ...request, body: { ...request.body, files: [upload(file.name, 'new')] } })).toThrow('idempotency_conflict')
  authorize([{ ...grant, agentId: randomUUID() }])
  expect(() => call(query)).toThrow('not_found')
  authorize([{ ...grant, scopes: ['progress:write'] }])
  expect(() => call(query)).toThrow('scope_required')
  authorize([grant])
  store.db.prepare("UPDATE progress_file SET bytes = zeroblob(length(bytes))").run()
  expect(() => call(query)).toThrow('attachment_integrity')
})

it('validates all uploads before committing a direct report and rolls back invalid submissions', async () => {
  const { h, call, progress, task, message } = await setup()
  const file = upload()
  const submit = (files: object[]) => call({ ...progress, body: { ...progress.body, notify: 'private', files } })
  for (const invalid of [upload('../test.html'), upload('x.sh'), upload('.env'), { ...file, base64: '!!!!' },
    { ...file, sha256: 'a'.repeat(64) }, { ...file, fileId: randomUUID() }]) expect(() => submit([invalid])).toThrow()
  expect(() => submit([file, file])).toThrow('invalid_attachment')
  expect(() => submit([file, upload('big.md', 'a'.repeat(8 * 1024 * 1024))])).toThrow('invalid_attachment')
  expect(() => call({ ...message, body: { text: 'ask', files: [file] } })).toThrow('progress_required')
  expect(task().progress ?? []).toEqual([])
  expect(h.runtime.store.db.prepare('SELECT count(*) AS n FROM progress_file').get()?.n).toBe(0)
  expect(submit([file, upload('notes.md', 'notes')])).toMatchObject({ business: { files: [{ name: file.name }, { name: 'notes.md' }] } })
  expect(task().progress).toHaveLength(1)
})

it('discards staged bytes if access is revoked while the planner is running', async () => {
  const { h, call, message, task, propose, authorize } = await setup()
  propose.mockImplementation(async () => {
    authorize([])
    return { ...proposed, taskId: task().id }
  })
  call({ ...message, body: { ...message.body, files: [upload()] } })
  await h.runtime.idle()
  expect(task().progress ?? []).toEqual([])
  expect(h.runtime.store.db.prepare('SELECT count(*) AS n FROM progress_file').get()?.n).toBe(0)
})

const toolCall = (tool: string, args: object) => ({
  calls: [{ tool, arguments: JSON.stringify(args) }], private: false, needsInput: false, reply: '',
})
const answer = (reply: string, needsInput = false) => ({ calls: [], reply, private: false, needsInput })

async function managed() {
  const fixture = await setup()
  const { grant, authorize, call, h, propose } = fixture
  const device = { ...grant, scopes: [...grant.scopes, 'tasks:manage'] }
  authorize([device])
  const turn = async (text: string, result: object, extra = {}) => {
    propose.mockResolvedValueOnce(result)
    const request = { action: 'message', requestKey: randomUUID(), body: { text, intent: 'apply', ...extra } }
    const queued = call(request) as { operationId: string }
    await h.runtime.idle()
    return call({ action: 'operation', operationId: queued.operationId }) as {
      operationId: string; business: { taskId: string; state: string; tool?: string; files?: { fileId: string }[] }; reply: string
    }
  }
  return { ...fixture, device, turn }
}

it('uses the authenticated sender and a private continuation, sharing task tools without accepting client identity', async () => {
  const { turn, device, task, grant, authorize, propose, call, send } = await managed()
  const first = await turn('登记进度，已完成首批实验', answer('请选择 1. 甲 2. Experiments', true))
  expect(first.business.state).toBe('needs_input')
  const second = await turn('第二个', toolCall('progress.record', { taskId: task().id, summary: '完成首批实验', workStarted: true }),
    { replyTo: first.operationId, notify: 'private' })
  expect(second.business).toMatchObject({ state: 'applied', tool: 'progress.record' })
  const context = JSON.parse(propose.mock.calls[1]![0].split('\n').at(-1))
  expect(context.sender).toEqual({ name: 'Alice', memberId: grant.memberId, agentId: grant.agentId })
  expect(context.recentConversation[0].reply).toContain('请选择')
  expect(task().progress![0]!.author).toBe('Alice')
  expect(send).not.toHaveBeenCalled()
  const request = { action: 'message', requestKey: 'bad', body: { text: 'x', replyTo: first.operationId } }
  expect(() => call({ ...request, body: { ...request.body, sender: { name: 'Bob' } } })).toThrow('invalid_request')
  expect(() => call({ ...request, body: { ...request.body, conversationId: 'another' } })).toThrow('not_found')
  authorize([{ ...device, agentId: randomUUID() }])
  expect(() => call(request)).toThrow('not_found')
  await turn('最近跟进了什么', answer('尚未沟通'), { intent: 'ask' })
  expect(propose.mock.calls[2]![0]).not.toContain('请选择 1.')
})

it('allows named assignment only with a separate grant and refuses tool escalation', async () => {
  const { turn, task, authorize, device, p, grant, send } = await managed()
  const bob = p.members.find(m => m.name === 'Bob')!.id
  const create = { title: 'Benchmark', ownerId: bob, acceptance: '提交报告' }
  expect((await turn('交给 Bob', toolCall('task.create', create))).business.state).toBe('needs_input')
  authorize([{ ...device, scopes: [...device.scopes, 'tasks:assign'] }])
  expect((await turn('给我创建', toolCall('task.create', create))).business.state).toBe('needs_input')
  const ok = await turn('分配 Benchmark 给 Bob', toolCall('task.create', create))
  expect(ok.business).toMatchObject({ state: 'applied', tool: 'task.create' })
  expect(send).toHaveBeenCalledTimes(1)
  const taskId = task().id
  for (const result of [toolCall('execution.start', { taskId }), toolCall('review.decide', { taskId, outcome: 'accepted' }),
    toolCall('delivery.submit', { taskId, summary: 'done', outcome: 'accepted' }),
    toolCall('task.update', { taskId, changes: { status: 'cancelled' } }),
    toolCall('task.update', { taskId: ok.business.taskId, changes: { title: 'stolen' } })])
    expect((await turn('修改任务', result)).business.state).not.toBe('applied')
  expect((await turn('只是查询', toolCall('task.create', { ...create, ownerId: grant.memberId, title: 'x' }), { intent: 'ask' }))
    .business.state).not.toBe('applied')
  expect(task().status).toBe('todo')
})

it('runs creation, edit, explicit start, closure and feedback with the project tools, never self-accepts', async () => {
  const { turn, grant, task, send } = await managed()
  const quiet = { notify: 'private' }
  const created = await turn('新建测试任务', toolCall('task.create', { title: 'New task', ownerId: grant.memberId, acceptance: 'Report' }), quiet)
  expect(created.business).toMatchObject({ state: 'applied', tool: 'task.create', currentStatus: 'todo' })
  const taskId = task().id
  await turn('修改截止日期', toolCall('task.update', { taskId, changes: { dueDate: '2028-01-02' } }), quiet)
  expect(task().dueDate).toBe('2028-01-02')
  await turn('开始', toolCall('task.start', { taskId }), quiet)
  expect(task().status).toBe('in-progress')
  const close = await turn('关掉任务', toolCall('task.request_close', { taskId }), quiet)
  expect(close.business).toMatchObject({ state: 'applied', tool: 'task.request_close', currentStatus: 'in-review' })
  const reviewId = task().reviews![0]!.id
  const feedback = { taskId, reviewId, outcome: 'feedback', reason: '待检查日志' }
  const result = await turn('反馈', toolCall('review.decide', feedback), quiet)
  expect(result.business.state).toBe('applied')
  expect(task().reviews![0]!.feedback![0]!.reason).toBe('待检查日志')
  await turn('验收通过', toolCall('review.decide', { ...feedback, outcome: 'accepted' }), quiet)
  expect(task().status).toBe('in-review')
  expect(send).not.toHaveBeenCalled()
})

it('preserves an original with delivery, checks the actual review result and supports on-demand private preview', async () => {
  const { turn, task, send, propose } = await managed()
  const report = await turn('交付这份报告', toolCall('delivery.submit', { taskId: task().id, summary: '已完成实验' }),
    { files: [upload()] })
  expect(report.business).toMatchObject({ state: 'applied', tool: 'delivery.submit', currentStatus: 'in-review' })
  expect(send).toHaveBeenCalledTimes(1)
  const fileId = report.business.files![0]!.fileId
  propose.mockResolvedValueOnce(toolCall('attachment.read', { fileId }))
  const response = await turn('读上次的 HTML', answer('研究结果'), { intent: 'ask' })
  expect(response.business.state).toBe('answered')
  expect(propose.mock.calls.at(-1)![0]).toContain('研究结果')
  expect(propose.mock.calls.at(-1)![0]).not.toContain('privateScript')
})

it('isolates concurrent authenticated members and does not promote automatic reports into managed calls', async () => {
  const { device, call, authorize, h, p, task, propose } = await managed()
  const bob = p.members.find(m => m.name === 'Bob')!
  const secret = randomBytes(32).toString('base64url')
  const other = { ...device, agentId: randomUUID(), memberId: bob.id, digest: createHash('sha256').update(secret).digest('hex') }
  authorize([{ ...device, activateBy: '2099-01-01T00:00:00Z' }])
  expect(() => call({ action: 'me' })).toThrow('invalid_token')
  authorize([device, other])
  const auth = 'Bearer ' + secret
  const report = (who: string) => ({ action: 'message', requestKey: 'concurrent',
    body: { text: who + ' 本次进展', intent: 'apply', notify: 'private', files: [upload(who + '.html')] } })
  const ids: Record<string, string> = { Alice: task().id, Bob: p.tasks.find(t => t.ownerId === bob.id)!.id }
  propose.mockImplementation(async (prompt: string) => {
    const context = JSON.parse(prompt.split('\n').at(-1)!)
    await new Promise(resolve => setTimeout(resolve, 10))
    return toolCall('progress.record', { taskId: ids[context.sender.name], summary: context.sender.name + ' 实验已开始', workStarted: true })
  })
  const a = call(report('Alice')) as { operationId: string }
  const b = call(report('Bob'), auth) as { operationId: string }
  await h.runtime.idle()
  expect(call({ action: 'operation', operationId: a.operationId })).toMatchObject({ business: { state: 'applied', taskId: ids.Alice } })
  expect(call({ action: 'operation', operationId: b.operationId }, auth)).toMatchObject({ business: { state: 'applied', taskId: ids.Bob } })
  const fileId = task().progress![0]!.files![0]!.fileId
  expect(() => call({ action: 'file', fileId }, auth)).toThrow('not_found')
  expect(() => call({ action: 'operation', operationId: a.operationId }, auth)).toThrow('not_found')
  propose.mockResolvedValueOnce({ ...proposed, taskId: task().id })
  const auto = { action: 'message', requestKey: 'only-progress', body: { text: '已开始', taskId: task().id, intent: 'progress', notify: 'private' } }
  call(auto)
  await h.runtime.idle()
  expect(call(auto)).toMatchObject({ business: { tool: 'progress.record', state: 'applied' } })
  expect(propose.mock.calls.at(-1)![0]).not.toContain('task.create')
})

it('rejects stale managed writes, and returns the real event outcome for an unsatisfied dependency', async () => {
  const { turn, device, task, propose, change, p, authorize, send } = await managed()
  const taskId = task().id
  propose.mockImplementationOnce(async () => {
    authorize([{ ...device, scopes: ['tasks:read'] }])
    return toolCall('task.start', { taskId })
  })
  const denied = await turn('开工', toolCall('task.request_close', { taskId }))
  expect(denied.business.state).toBe('rejected')
  authorize([device])
  change({ kind: 'task', id: taskId, value: { title: task().title, ownerId: device.memberId, blockedBy: [p.tasks.find(t => t.id !== taskId)!.id] } })
  const close = await turn('关闭', toolCall('task.request_close', { taskId }))
  expect(close.business.state).toBe('rejected')
  expect(task().status).toBe('todo')
  expect(send).not.toHaveBeenCalled()
})

it('waits for the group assessment before exposing progress in team summaries or peer inboxes', async () => {
  const { h, p, progress, grant, authorize, call, assess, send } = await setup()
  grant.scopes.push('tasks:manage')
  authorize([grant])
  const projects = new Projects(h.runtime.store)
  projects.registerTeam({ name: 'Lab', mode: 'apply', sourceId: p.id, projects: [p] })
  const overview = () => JSON.stringify(call({ action: 'overview' }))
  const shared = () => h.runtime.store.db.prepare("SELECT payload FROM member_delivery WHERE payload->>'$.type'='project.progress'").all()
  assess.mockResolvedValueOnce({ reason: 'private', publicSummary: '' })
  call({ ...progress, body: { summary: 'confidential content' } })
  expect(overview()).not.toContain('confidential content')
  await h.runtime.idle()
  expect(overview()).not.toContain('confidential content')
  assess.mockRejectedValueOnce(new Error('test failure'))
  call({ ...progress, requestKey: 'assessment-fails', body: { summary: 'unreviewed content' } })
  await h.runtime.idle()
  expect(overview()).not.toContain('unreviewed content')
  expect(shared()).toHaveLength(0)
  assess.mockResolvedValueOnce({ reason: 'routine', publicSummary: '' })
  call({ ...progress, requestKey: 'routine', body: { summary: 'public update' } })
  expect(overview()).not.toContain('public update')
  await h.runtime.idle()
  expect(overview()).toContain('public update')
  expect(shared()).toHaveLength(1)
  expect(JSON.stringify(shared())).toContain('public update')
  expect(send).not.toHaveBeenCalled()
})
