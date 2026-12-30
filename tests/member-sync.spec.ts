import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { startMemberApi } from '../src/app/member-api-server.ts'
import { ProjectChange, Projects, type ProjectDetail } from '../src/app/projects.ts'
import { createMemberGateway } from '../src/infra/member-gateway.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let host: Host | undefined, gateway: ReturnType<typeof createMemberGateway> | undefined, dir: string
afterEach(async () => {
  gateway?.closeAllConnections()
  gateway?.close()
  await host?.stop()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

function suggest(recipientId: string, summary: string, taskId?: string) {
  return { private: false, needsInput: false, reply: '',
    calls: [{ tool: 'project.suggest', arguments: JSON.stringify({ recipientId, summary, taskId }) }] }
}

async function setup() {
  const propose = vi.fn()
  const h = host = await startRuntime(undefined, undefined, undefined, undefined, undefined, { name: 'Test', propose })
  const projects = new Projects(h.runtime.store)
  dir = mkdtempSync(join(tmpdir(), 'team-'))
  await startMemberApi(h.runtime, dir)
  gateway = createMemberGateway(dir)
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  const base = 'http://127.0.0.1:' + (gateway.address() as AddressInfo).port + '/agent/v1'
  const people = ['Alice', 'Ben', 'Chris'].map(name => projects.saveMember({ name, accounts: [] }))
  const ids = people.map(p => p.id)
  const register = async (agentSync: boolean, memberIds = ids) => {
    const response = await h.api('POST', 'projects', { name: 'Pilot', agentSync, memberIds })
    expect(response.status).toBe(200)
    return response.body as unknown as ProjectDetail
  }
  const p = await register(true, [...ids, ids[0]!])
  const other = await register(false)
  function change(id: string, change: unknown) {
    return projects.change(id, ProjectChange.parse({ revision: projects.detail(id).revision, change }))
  }
  const devices = people.map((m, i) => {
    const secret = randomBytes(32).toString('base64url')
    const grant = { agentId: randomUUID(), name: 'device', expiresAt: '2099-01-01T00:00:00Z',
      digest: createHash('sha256').update(secret).digest('hex'), memberId: m.id,
      projects: i === 1 ? [p.id] : [p.id, other.id], scopes: ['tasks:read', 'progress:write', 'messages:send', 'tasks:manage'] }
    const call = (path: string, body?: object, key: string = randomUUID()) => fetch(base + path, {
      headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json', 'Idempotency-Key': key },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) })
    const inbox = async (after = '0', id?: string) => {
      const res = await call((id ? '/projects/' + id : '') + '/inbox?after=' + after)
      expect(res.status).toBe(200)
      return res.json()
    }
    return { ...m, grant, call, inbox }
  })
  const authorize = () => writeFileSync(join(dir, 'grants.json'), JSON.stringify(devices.map(d => d.grant)), { mode: 0o600 })
  authorize()
  const alice = devices[0]!, ben = devices[1]!, chris = devices[2]!
  const message = async (text: string, decision: object, extra = {}, project = p.id, key: string = randomUUID()) => {
    propose.mockResolvedValueOnce(decision)
    const queued = await alice.call('/projects/' + project + '/messages', { text, intent: 'apply', ...extra }, key)
    expect(queued.status).toBe(202)
    const { operationId } = await queued.json()
    await h.runtime.idle()
    return (await alice.call('/operations/' + operationId)).json()
  }
  return { h, p, other, ids, alice, ben, chris, projects, propose, change, message, authorize }
}

it('registers members atomically and never accepts membership rewrites in project settings', async () => {
  const { h, p, ids, projects } = await setup()
  expect(p.memberIds).toEqual(ids)
  expect(p.members.map(m => m.name)).toEqual(['Alice', 'Ben', 'Chris'])
  expect(p.revision).toBe(0)
  for (const extra of ['unknown', projects.ensureProjectAgent().id]) {
    expect((await h.api('POST', 'projects', { name: 'Invalid', memberIds: [...ids, extra] })).status).toBe(400)
  }
  expect(projects.list()).toHaveLength(2)
  expect(ProjectChange.safeParse({ revision: 0, change: { kind: 'project', value: { name: 'Pilot', memberIds: [] } } }).success).toBe(false)
})

it('only the selected member can pull a suggestion, without seeing the sender’s operation or private text', async () => {
  const { p, other, alice, ben, chris, message, propose, projects, h } = await setup()
  const first = await chris.inbox()
  expect(first.events).toMatchObject([{ type: 'project.joined', projectId: p.id }])
  const key = randomUUID(), summary = '建议导出时增加重试', text = 'Chris，' + summary + '。个人备注无需转发。'
  const receipt = await message(text, suggest(chris.id, summary), {}, p.id, key)
  expect(receipt.business).toMatchObject({ state: 'applied', tool: 'project.suggest', recipientId: chris.id })
  const retry = await alice.call('/projects/' + p.id + '/messages', { text, intent: 'apply' }, key)
  expect(await retry.json()).toEqual(receipt)
  expect(propose).toHaveBeenCalledTimes(1)
  const context = JSON.parse(propose.mock.calls[0]![0].split('\n').at(-1))
  expect(context.tools.some((t: { name: string }) => t.name === 'project.suggest')).toBe(true)
  const inbox = await chris.inbox(first.nextCursor, p.id)
  expect(inbox.events).toMatchObject([{ type: 'project.suggestion', projectId: p.id, summary,
    from: { memberId: alice.id, name: 'Alice' } }])
  expect(JSON.stringify(inbox)).not.toContain('个人备注')
  expect(JSON.stringify(inbox)).not.toContain(receipt.operationId)
  expect((await chris.call('/operations/' + receipt.operationId)).status).toBe(404)
  expect((await chris.inbox(inbox.nextCursor)).events).toEqual([])
  expect((await ben.inbox()).events).toMatchObject([{ type: 'project.joined' }])
  expect((await ben.call('/projects/' + other.id + '/inbox')).status).toBe(404)
  expect((await chris.inbox('0', other.id)).events).toEqual([])
  expect(projects.detail(p.id).tasks).toEqual([])
  expect(h.runtime.store.db.prepare('SELECT COUNT(*) n FROM outbox').get()?.n).toBe(0)
})

it('resolves a unique task owner, rejects a wrong recipient, ambiguous names and invented evidence', async () => {
  const { p, ben, chris, change, message, projects } = await setup()
  const task = change(p.id, { kind: 'task', value: { title: '改造导出流程', ownerId: chris.id } }).tasks[0]!
  const summary = '建议失败时自动重试', text = '改造导出流程，' + summary
  expect((await message(text, suggest(chris.id, summary, task.id))).business.state).toBe('applied')
  for (const [input, decision] of [
    [text, suggest(ben.id, summary, task.id)], ['Ben，' + summary, suggest(chris.id, summary)],
    ['Chris，' + summary, suggest(chris.id, '虚构的内容')], [summary, suggest(chris.id, summary)],
    ['Chris，token=private', suggest(chris.id, 'token=private')],
  ] as const) expect((await message(input, decision)).business.state).toBe('needs_input')
  const duplicate = projects.saveMember({ name: 'CHRIS', accounts: [] })
  change(p.id, { kind: 'add-member', memberId: duplicate.id })
  expect((await message('Chris，' + summary, suggest(chris.id, summary))).business.state).toBe('needs_input')
  expect((await chris.inbox()).events).toMatchObject([{ type: 'project.joined' }, { type: 'project.suggestion', taskId: task.id }])
})

it('shares non-private progress without credentials or attachments and keeps the project cursor ordered', async () => {
  const { p, other, alice, ben, chris, change, authorize, message } = await setup()
  const task = change(p.id, { kind: 'task', value: { title: 'Benchmark', ownerId: alice.id } }).tasks[0]!
  const path = '/projects/' + p.id + '/tasks/' + task.id + '/progress'
  const file = { name: 'data.txt', base64: Buffer.from('secret').toString('base64'),
    sha256: createHash('sha256').update('secret').digest('hex') }
  const data = { summary: '首轮测试已启动', workStarted: true, files: [file] }
  const key = randomUUID()
  for (let i = 0; i < 2; i++) expect((await alice.call(path, data, key)).status).toBe(200)
  expect((await alice.call(path, { summary: '私人备注', notify: 'private' })).status).toBe(200)
  await message('Ben，建议缩短超时', suggest(ben.id, '建议缩短超时'))
  const incoming = await ben.inbox()
  expect(incoming.events).toMatchObject([{ type: 'project.joined' },
    { type: 'project.progress', taskId: task.id, status: 'in-progress', summary: data.summary }, { type: 'project.suggestion' }])
  expect(JSON.stringify(incoming)).not.toMatch(/私人备注|data\.txt|base64|fileId|digest|agentId/)
  expect((await chris.inbox()).events).toHaveLength(2)
  chris.grant.projects = [other.id]
  authorize()
  expect((await chris.inbox()).events).toEqual([])
  expect((await chris.call('/projects/' + p.id + '/inbox')).status).toBe(404)
})

it('never shares private or read-only turns and drops old deliveries when membership is removed', async () => {
  const { p, other, chris, message, change } = await setup()
  const summary = '建议把错误码写进文档', text = 'Chris，' + summary
  const call = suggest(chris.id, summary)
  for (const extra of [{ intent: 'ask' }, { notify: 'private' }])
    expect((await message(text, call, extra)).business.state).toBe('needs_input')
  expect((await message(text, { ...call, private: true })).business.state).toBe('needs_input')
  expect((await message(text, call, {}, other.id)).business.state).toBe('needs_input')
  expect((await chris.inbox()).events).toHaveLength(1)
  await message(text, call)
  change(p.id, { kind: 'remove-member', memberId: chris.id })
  expect((await chris.call('/projects/' + p.id + '/inbox')).status).toBe(404)
  change(p.id, { kind: 'add-member', memberId: chris.id })
  expect((await chris.inbox()).events).toMatchObject([{ type: 'project.joined' }])
})

it('does not widen a queued turn to a changed project audience', async () => {
  const { h, p, alice, chris, change, propose, projects } = await setup()
  const waiting = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  const summary = '建议增加输入校验'
  propose.mockImplementationOnce(async () => {
    waiting.resolve()
    await resume.promise
    return suggest(chris.id, summary)
  }).mockResolvedValueOnce(suggest(chris.id, summary))
  const submit = async () => (await alice.call('/projects/' + p.id + '/messages', { intent: 'apply', text: 'Chris，' + summary })).json()
  const first = await submit()
  await waiting.promise
  const second = await submit()
  const newPerson = projects.saveMember({ name: 'Dan', accounts: [] })
  change(p.id, { kind: 'add-member', memberId: newPerson.id })
  resume.resolve()
  await h.runtime.idle()
  const state = async (id: string) => (await (await alice.call('/operations/' + id)).json()).business.state
  expect(await state(first.operationId)).toBe('rejected')
  expect(await state(second.operationId)).toBe('needs_input')
  expect((await chris.inbox()).events).toMatchObject([{ type: 'project.joined' }])
})

it('can enable an existing project by ID and immediately restrict access on scope or settings changes', async () => {
  const { other, alice, chris, change, message, authorize } = await setup()
  const settings = (agentSync: boolean) => change(other.id, { kind: 'project', value: { name: other.name, agentSync } })
  settings(true)
  const text = '建议补充示例'
  await message('Chris，' + text, suggest(chris.id, text), {}, other.id)
  const scoped = () => chris.inbox('0', other.id)
  expect((await scoped()).events).toMatchObject([{ type: 'project.joined' }, { type: 'project.suggestion', summary: text }])
  chris.grant.scopes = ['tasks:read']
  authorize()
  expect((await scoped()).events).toEqual([])
  chris.grant.scopes = alice.grant.scopes
  authorize()
  settings(false)
  expect((await scoped()).events).toEqual([])
  settings(true)
  expect((await scoped()).events).toMatchObject([{ type: 'project.joined' }])
})

it('creates a standalone project once, then assigns and shares progress through existing devices', async () => {
  const { alice, ben, chris, p, authorize, projects, message, h } = await setup()
  const key = randomUUID()
  const body = { teamProjectId: p.id, name: 'Export', objective: 'Deliver a report', memberNames: ['BEN', 'Alice'], memberIds: [ben.id] }
  alice.grant.scopes.push('tasks:assign')
  authorize()
  expect((await alice.call('/projects', body, key)).status).toBe(403)
  alice.grant.scopes.push('projects:create')
  ben.grant.scopes.push('projects:join')
  chris.grant.scopes.push('projects:join')
  authorize()
  const before = projects.detail(p.id)
  const submit = () => alice.call('/projects', body, key)
  const responses = await Promise.all([submit(), submit()])
  expect(responses.map(r => r.status)).toEqual([200, 200])
  const created = await responses[0]!.json()
  expect(await responses[1]!.json()).toEqual(created)
  const id = created.projectId
  expect(created.business).toMatchObject({ state: 'applied', tool: 'project.create', memberCount: 2 })
  expect((await alice.call('/projects', { ...body, name: 'Another' }, key)).status).toBe(409)
  expect((await alice.call('/projects', { ...body, name: 'export' })).status).toBe(409)
  expect(projects.list()).toHaveLength(3)
  expect(projects.detail(id)).toMatchObject({ name: 'Export', objective: body.objective, memberIds: [alice.id, ben.id],
    agentSync: true, repository: null, autoAdvance: false, tasks: [] })
  expect(projects.detail(id).dingTalkGroup).toBeUndefined()
  expect(projects.detail(p.id)).toEqual(before)
  expect(await (await alice.call('/operations/' + created.operationId)).json()).toEqual(created)
  expect((await ben.call('/operations/' + created.operationId)).status).toBe(404)
  expect((await (await ben.call('/projects')).json()).projects).toContainEqual({ id, name: 'Export', status: 'active', agentSync: true })
  expect((await ben.inbox('0', id)).events).toMatchObject([{ type: 'project.joined', projectId: id }])
  expect((await chris.call('/projects/' + id + '/inbox')).status).toBe(404)
  expect((await ben.call('/projects', { name: 'Nested' })).status).toBe(403)
  expect((await alice.call('/projects', { name: 'Nested', teamProjectId: id })).status).toBe(404)
  expect(h.runtime.store.db.prepare('SELECT COUNT(*) n FROM outbox').get()?.n).toBe(0)

  const decision = { private: false, needsInput: false, reply: '', calls: [{ tool: 'task.create',
    arguments: JSON.stringify({ title: 'Build report', description: 'Export data', ownerId: ben.id, acceptance: 'one CSV' }) }] }
  const task = await message('Assign Build report to Ben. Export data as one CSV.', decision, {}, id)
  expect(task.business).toMatchObject({ state: 'applied', tool: 'task.create' })
  const taskId = task.business.taskId
  const path = '/projects/' + id + '/tasks'
  expect((await (await ben.call(path)).json()).tasks).toMatchObject([{ id: taskId, title: 'Build report' }])
  const progress = await ben.call(path + '/' + taskId + '/progress', { summary: 'First export ready', workStarted: true })
  expect((await progress.json()).business.currentStatus).toBe('in-progress')
  expect((await alice.inbox('0', id)).events).toMatchObject([{ type: 'project.joined' },
    { type: 'task.applied', business: { taskId } }, { type: 'project.progress', taskId, summary: 'First export ready' }])
  expect(projects.detail(p.id)).toEqual(before)
})

it('rejects privileged fields, invalid rosters and out-of-team members without partial writes', async () => {
  const { alice, ben, p, change, authorize, projects, h } = await setup()
  alice.grant.scopes.push('projects:create')
  authorize()
  const outsider = projects.saveMember({ name: 'Dora', accounts: [] })
  const duplicate = projects.saveMember({ name: 'BEN', accounts: [] })
  change(p.id, { kind: 'add-member', memberId: duplicate.id })
  const body = { name: 'Project', teamProjectId: p.id }
  expect((await alice.call('/projects', { name: body.name })).status).toBe(400)
  for (const extra of [{ memberNames: ['Ben'] }, { memberNames: ['Dora'] }, { memberIds: [ben.id, outsider.id] },
    { dingTalkGroup: 'target' }, { creatorId: ben.id }, { repository: 'group/repo' }, { autoAdvance: true }, { agentSync: false }])
    expect((await alice.call('/projects', { ...body, ...extra })).status).toBe(400)
  expect(projects.list()).toHaveLength(2)
  expect(h.runtime.store.db.prepare('SELECT COUNT(*) n FROM member_project_invitation').get()?.n).toBe(0)
  expect(h.runtime.store.db.prepare('SELECT COUNT(*) n FROM member_operation').get()?.n).toBe(0)
  const result = await alice.call('/projects', { ...body, memberIds: [ben.id] })
  expect(result.status).toBe(200)
  expect(projects.detail((await result.json()).projectId).memberIds).toEqual([alice.id, ben.id])
})

it('requires opt-in per device, rechecks the team and removes invitations when either membership ends', async () => {
  const { alice, ben, chris, p, other, authorize, change } = await setup()
  ben.grant.scopes.push('projects:create')
  authorize()
  const created = await ben.call('/projects', { name: 'Solo team', memberNames: ['Alice', 'Chris'] })
  expect(created.status).toBe(200)
  const id = (await created.json()).projectId
  const access = async (device: typeof alice) => (await device.call('/projects/' + id + '/inbox')).status
  expect(await access(alice)).toBe(404)
  alice.grant.scopes.push('projects:join')
  chris.grant.scopes.push('projects:join')
  authorize()
  expect(await access(alice)).toBe(200)
  alice.grant.projects = [other.id]
  authorize()
  expect(await access(alice)).toBe(404)
  alice.grant.projects.push(p.id)
  authorize()
  expect(await access(alice)).toBe(200)
  change(id, { kind: 'remove-member', memberId: alice.id })
  change(id, { kind: 'add-member', memberId: alice.id })
  expect(await access(alice)).toBe(404)
  change(p.id, { kind: 'remove-member', memberId: chris.id })
  change(p.id, { kind: 'add-member', memberId: chris.id })
  expect(await access(chris)).toBe(404)
  expect(await access(ben)).toBe(200)
})

it('shares a team roster, schedules, member API, web and group progress without expanding a child-only device', async () => {
  const { h, p, other, projects, change, alice, ben, chris, authorize } = await setup()
  const base = change(p.id, { kind: 'project', value: { name: 'Core', dingTalkGroup: 'group',
    dailyProgress: { timeZone: 'Asia/Shanghai', morning: '10:30', evening: '17:30' },
    tracking: { timeZone: 'Asia/Shanghai', times: ['14:00'] } } })
  const registration = { name: 'Engineering', sourceId: p.id, projects: [base, other].map(({ id, revision }) => ({ id, revision })) }
  const view = await h.api('POST', 'projects/team', { ...registration, mode: 'preview' })
  expect(view.body.memberCount).toBe(3)
  expect((await h.api('POST', 'projects/team', { ...registration, mode: 'apply' })).status).toBe(200)
  expect((await h.api('POST', 'projects/team', { ...registration, mode: 'apply' })).status).toBe(409)
  alice.grant.scopes.push('projects:create')
  ben.grant.scopes.push('projects:join')
  chris.grant.projects = [other.id]
  chris.grant.scopes.push('projects:join')
  authorize()
  const created = await alice.call('/projects', { name: 'Experiment', memberNames: ['Ben'] })
  expect(created.status).toBe(200)
  const { projectId } = await created.json()
  const next = projects.detail(projectId)
  expect(next).toMatchObject({ teamId: projects.detail(p.id).teamId, name: 'Experiment', agentSync: true,
    dailyProgress: base.dailyProgress, tracking: base.tracking, dingTalkGroup: 'group',
    participantIds: [alice.id, ben.id], memberIds: base.memberIds })
  const task = change(projectId, { kind: 'task', value: { title: 'Compare results', ownerId: alice.id, status: 'in-progress' } }).tasks[0]!
  projects.recordProgress(projectId, task.id, { summary: 'Report on board' }, { source: 'request', actorId: null, messageId: 'board' }, alice.id)
  projects.recordProgress(projectId, task.id, { summary: 'Shared to group' }, { source: 'dingtalk', actorId: alice.id, messageId: 'group' })
  await alice.call('/projects/' + projectId + '/tasks/' + task.id + '/progress', { summary: 'Private comment', notify: 'private' })
  const events = (await ben.inbox('0', projectId)).events
  expect(events.map((e: {type: string}) => e.type)).toEqual(['project.joined', 'project.progress', 'project.progress'])
  expect(events[1].summary).toBe('Report on board')
  const overview = await (await ben.call('/overview')).json()
  expect(overview.teams[0].projects).toHaveLength(3)
  expect(JSON.stringify(overview)).toContain('Shared to group')
  expect(JSON.stringify(overview)).not.toContain('Private comment')
  expect((await (await chris.call('/overview')).json()).teams[0].projects).toHaveLength(1)
  expect((await chris.call('/projects/' + projectId + '/tasks')).status).toBe(404)
  expect(() => change(p.id, { kind: 'remove-member', memberId: alice.id })).toThrow('移交')
  expect(projects.detail(p.id).memberIds).toContain(alice.id)
  change(other.id, { kind: 'remove-member', memberId: ben.id })
  expect(projects.detail(projectId).memberIds).not.toContain(ben.id)
  expect(await (await ben.call('/overview')).json()).toEqual({ teams: [] })
  change(other.id, { kind: 'project', value: { name: 'Pilot', dailyProgress: { timeZone: 'UTC', morning: '08:00' } } })
  expect(projects.detail(projectId).dailyProgress).toEqual({ timeZone: 'UTC', morning: '08:00' })
  expect((await h.api('GET', 'projects/teams')).body).toMatchObject([{ name: 'Engineering', memberIds: [alice.id, chris.id] }])
})

it('refuses a stale or mixed-group team migration without altering independent boards', async () => {
  const { p, other, projects, change } = await setup()
  const base = change(p.id, { kind: 'project', value: { name: 'Source', dingTalkGroup: 'room' } })
  const peer = change(other.id, { kind: 'project', value: { name: 'Peer', dingTalkGroup: 'elsewhere' } })
  const input = { name: 'Group', sourceId: base.id, mode: 'apply' as const, projects: [base, peer] }
  expect(() => projects.registerTeam(input)).toThrow('绑定了其他群')
  expect(() => projects.registerTeam({ ...input, projects: [base, other] })).toThrow('changed')
  expect(projects.detail(base.id).teamId).toBeUndefined()
  expect(projects.detail(other.id).dingTalkGroup).toBe('elsewhere')
})
