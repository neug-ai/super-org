import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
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

const proposed = { action: 'progress', workStarted: true, summary: '完成首批实验', blocker: '', reply: '结果已整理。' }

async function setup() {
  const propose = vi.fn()
  const h = host = await startRuntime(undefined, undefined, undefined, undefined, undefined, { name: 'Test planner', propose })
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
  return { h, grant, authorize, call, send, propose, progress, message, task, p, change }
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

it('runs natural language through the project planner once and enforces scope before committing', async () => {
  const { h, call, message, task, propose, send } = await setup()
  propose.mockResolvedValue({ ...proposed, taskId: task().id })
  expect(call(message)).toMatchObject({ business: { state: 'queued' } })
  call(message)
  await h.runtime.idle()
  expect(propose).toHaveBeenCalledTimes(1)
  expect(propose.mock.calls[0]![0]).not.toContain('Unrelated')
  expect(propose.mock.calls[0]![0]).toContain('已允许 Super Org')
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
