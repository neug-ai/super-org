import { readFileSync } from 'node:fs'
import { once } from 'node:events'
import { request } from 'node:http'
import { afterEach, expect, it, vi } from 'vitest'
import { KV } from '../src/kv.ts'
import { currentReview, reviewReference } from '../src/app/project-deliveries.ts'
import { projectHttpServer } from '../src/app/http.ts'
import { ProjectChange, ProjectInput, Projects, TaskInput } from '../src/app/projects.ts'
import { reviewAccepted, reviewFeedback, reviewRejected, reviewRequested, type ReviewContext } from '../src/app/project-reviews.ts'
import { dingTalkKind, dingTalkRoute } from '../src/sources/dingtalk.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { deferred, waitUntil } from './fixtures/async.ts'
let host: Host | undefined
afterEach(async () => { await host?.stop(); host = undefined })
async function pilot(group: string | null = 'group') {
  const propose = vi.fn(async (_prompt: string, _schema: object, _signal: AbortSignal): Promise<unknown> => ({ calls: [], reply: '已核对实际结果。' }))
  const h = host = await startRuntime(undefined, undefined, undefined, undefined, undefined, { name: 'Review test Agent', propose })
  const projects = new Projects(h.runtime.store)
  const project = projects.create(ProjectInput.parse({ name: 'Review pilot', dingTalkGroup: group, autoAdvance: false }))
  const id = project.id
  projects.addDingTalkSender(id, 'corp', 'owner', 'Owner')
  projects.addDingTalkSender(id, 'corp', 'other', 'Other')
  const owner = projects.memberForAccount(id, 'dingtalk', 'corp', 'owner')!
  const other = projects.memberForAccount(id, 'dingtalk', 'corp', 'other')!
  const change = (change: ProjectChange['change']) => projects.change(id, ProjectChange.parse({ revision: projects.detail(id).revision, change }))
  const task = change({ kind: 'task', value: { title: 'Evaluate experiment', ownerId: owner.id, executionMode: 'manual', acceptance: 'Reproducible evidence' } }).tasks[0]!
  const send = vi.fn(async () => {})
  h.runtime.sources.register(dingTalkKind(send))
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources, dingtalk: { enabled: true, config: {} } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, request: { allowed: [{ id: 'local' }] } } } })
  h.runtime.store.set(dingTalkRoute('group'), { conversationId: 'group', corpId: 'corp', robotCode: 'robot', expires: 0, webhook: 'https://oapi.dingtalk.com/robot/send' })
  const context = (operationId: string, actorId: string | null = owner.id): ReviewContext => ({ projectId: id, actorId, operationId,
    channel: actorId === null ? { source: 'request', thread: id, address: { projectId: id } } : { source: 'dingtalk', thread: 'group', address: { conversationId: 'group' } } })
  const readTask = () => projects.detail(id).tasks.find(item => item.id === task.id)!
  const submit = async (messageId = 'delivery') => {
    const response = await h.api('POST', `projects/${id}/tasks/${task.id}/deliveries`, { messageId, summary: 'Experiment output and repeatable results', links: ['https://example.com/result'] })
    expect(response.status, JSON.stringify(response.body)).toBe(200)
    await h.runtime.idle()
    return currentReview(readTask())!
  }
  const decide = async (reviewId: string, outcome: 'accepted' | 'rejected', messageId: string = outcome) => {
    const response = await h.api('POST', `projects/${id}/tasks/${task.id}/reviews/${reviewId}`, { messageId, outcome, reason: outcome === 'accepted' ? 'Checked all evidence' : 'Add missing boundary cases' })
    await h.runtime.idle(); return response
  }
  return { h, projects, id, owner, other, task, change, readTask, submit, decide, context, send, propose }
}
it('captures manual evidence and requirements once, notifies the owner to coordinate review and preserves the decision', async () => {
  const { h, id, owner, readTask, submit, decide, send, projects } = await pilot()
  const review = await submit()
  expect(readTask()).toMatchObject({ status: 'in-review', deliveryVersion: 1, reviews: [{ status: 'pending', requirements: { ownerId: owner.id, acceptance: 'Reproducible evidence' }, evidence: { summary: 'Experiment output and repeatable results' } }] })
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining(reviewReference(review)),
    channel: expect.objectContaining({ address: expect.objectContaining({ conversationId: 'group', mentionUserId: 'owner', mentionUserName: owner.name }) }) }))
  expect(projects.detail(id).tasks).toHaveLength(1)
  expect(await decide(review.id, 'accepted')).toMatchObject({ status: 200 })
  expect(readTask()).toMatchObject({ status: 'done', completedAt: expect.any(String), reviews: [{ status: 'accepted', decision: { actorId: null, source: 'request', reason: 'Checked all evidence' } }] })
  expect(projects.detail(id).tickets).toEqual([])
  expect(h.runtime.projectEvents.list({ projectId: id })).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'review.accepted', status: 'applied' })]))
})

it.each(['accepted', 'rejected'] as const)('delivers the pending reminder before a fast board decision (%s)', async outcome => {
  const { h, id, task, readTask, propose, send } = await pilot()
  const summary = deferred<unknown>()
  propose.mockImplementationOnce(() => summary.promise)
  const path = `projects/${id}/tasks/${task.id}`
  try {
    expect((await h.api('POST', `${path}/deliveries`, { messageId: 'drag', summary: 'Ready for review' })).status).toBe(200)
    await waitUntil(() => propose.mock.calls.length === 1)
    const review = currentReview(readTask())!
    expect((await h.api('POST', `${path}/reviews/${review.id}`, { messageId: 'quick-decision', outcome, reason: 'Checked' })).status).toBe(200)
    await waitUntil(() => readTask().status === (outcome === 'accepted' ? 'done' : 'in-progress'))
    await h.runtime.sendReplies()
    expect(send).not.toHaveBeenCalled()
  } finally { summary.resolve({ summary: 'Delayed review summary' }) }
  await h.runtime.idle()
  expect(send).toHaveBeenCalledTimes(2)
  expect(send).toHaveBeenNthCalledWith(1, expect.objectContaining({ text: expect.stringContaining('待验证') }))
  expect(send).toHaveBeenNthCalledWith(2, expect.objectContaining({ text: expect.stringContaining(outcome === 'accepted' ? '验收通过' : '已退回') }))
})

it('keeps a rejected review and its resubmission behind the original reminder during retry', async () => {
  const { h, submit, decide, send } = await pilot()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    send.mockRejectedValueOnce(new Error('temporary transport failure'))
    const first = await submit()
    const pending = h.runtime.store.receipts.waiting().find(item => item.text.includes(reviewReference(first)))!
    expect(pending.status).toBe('pending')
    expect((await decide(first.id, 'rejected')).status).toBe(200)
    const second = await submit('revised')
    expect(second.id).not.toBe(first.id)
    expect(send).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5_010)
    await h.runtime.pump()
    await h.runtime.idle()
    expect(h.runtime.outbox.status(pending.id)).toBe('sent')
    expect(send).toHaveBeenCalledTimes(4)
    expect(send).toHaveBeenNthCalledWith(2, expect.objectContaining({ id: pending.id }))
    expect(send).toHaveBeenNthCalledWith(3, expect.objectContaining({ text: expect.stringContaining('已退回') }))
    expect(send).toHaveBeenNthCalledWith(4, expect.objectContaining({ text: expect.stringContaining(reviewReference(second)) }))
  } finally { vi.useRealTimers() }
})

it('still sends a delayed reminder if the review only received feedback', async () => {
  const { h, id, task, readTask, propose, send } = await pilot()
  const summary = deferred<unknown>()
  propose.mockImplementationOnce(() => summary.promise)
  const path = `projects/${id}/tasks/${task.id}`
  try {
    await h.api('POST', `${path}/deliveries`, { messageId: 'drag', summary: 'Review this work' })
    await waitUntil(() => propose.mock.calls.length === 1)
    const review = currentReview(readTask())!
    await h.api('POST', `${path}/reviews/${review.id}`, { messageId: 'check', outcome: 'feedback', reason: 'Still checking' })
    await waitUntil(() => currentReview(readTask())?.feedback?.length === 1)
  } finally { summary.resolve({ summary: 'Review this work' }) }
  await h.runtime.idle()
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: expect.stringContaining(reviewReference(currentReview(readTask())!)) }))
})

it('records a network review under the authenticated human member and only for the current delivery', async () => {
  const { h, projects, id, owner, other, task, submit, readTask, change } = await pilot(null)
  const review = await submit()
  const inaccessible = projects.create(ProjectInput.parse({ name: 'Another project' }))
  const ownTask = change({ kind: 'task', value: { title: 'Reviewer’s own task', ownerId: other.id } }).tasks.at(-1)!
  const origin = new URL('https://projects.example.com')
  const username = 'reviewer', password = 'test-only-review-credential'
  const server = projectHttpServer(h.runtime.store, 0, '127.0.0.1', { publicAccess: { origin, username, password },
    reviewAccess: { service: h.runtime.projectReviews, memberId: other.id } })
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected a TCP server')
    const headers = { host: origin.host, 'x-forwarded-proto': 'https', origin: origin.origin, 'x-orchestrator-request': '1',
      authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`, 'content-type': 'application/json' }
    const call = (path: string, body?: object, overrides?: Record<string, string>) => new Promise<{
      status: number | undefined; text: string
    }>((resolve, reject) => {
      const req = request(`http://127.0.0.1:${address.port}/orchestrator/api/${path}`, {
        headers: { ...headers, ...overrides }, method: body ? 'POST' : 'GET',
      }, response => {
        let text = ''
        response.setEncoding('utf8').on('data', chunk => { text += chunk })
        response.on('end', () => resolve({ status: response.statusCode, text })).on('error', reject)
      })
      req.on('error', reject).end(body && JSON.stringify(body))
    })
    expect((await call('projects', undefined, { authorization: '' })).status).toBe(401)
    expect(JSON.parse((await call('projects')).text)).toMatchObject([{ id }])
    expect(JSON.parse((await call('projects/execution')).text)).toMatchObject({ deliveryReviewAvailable: true, reviewMemberId: other.id })
    expect((await call(`projects/${inaccessible.id}`)).status).toBe(403)
    expect((await call(`projects/${id}/changes`, {})).status).toBe(404)
    expect((await call('members', {})).status).toBe(404)
    expect((await call('state')).status).toBe(404)
    expect((await call(`projects/${id}/tasks/${task.id}/deliveries`, { messageId: 'not-owner', summary: 'Another member’s output' })).status).toBe(403)
    expect((await call(`projects/${id}/tasks/${ownTask.id}/deliveries`, { messageId: 'own-delivery', summary: 'Output ready' })).status).toBe(200)
    await h.runtime.idle()
    const ownReview = currentReview(projects.detail(id).tasks.find(item => item.id === ownTask.id)!)!
    const path = `projects/${id}/tasks/${task.id}/reviews/${review.id}`
    const input = { messageId: 'accept-from-network', outcome: 'accepted', reason: 'Checked the current version' }
    expect((await call(path, input, { origin: 'https://other.example.com' })).status).toBe(403)
    expect((await call(`projects/${id}/tasks/${task.id}/reviews/previous-delivery`, input)).status).toBe(409)
    const ownPath = `projects/${id}/tasks/${ownTask.id}/reviews/${ownReview.id}`
    expect((await call(ownPath, input)).status).toBe(403)
    expect(readTask().status).toBe('in-review')
    expect((await call(path, input)).status).toBe(200)
    await h.runtime.idle()
    expect(readTask()).toMatchObject({ status: 'done', reviews: [{ id: review.id, status: 'accepted',
      decision: { actorId: other.id, actorName: other.name, reason: input.reason } }] })
    expect(readTask().ownerId).toBe(owner.id)
    expect((await call(ownPath, { ...input, messageId: 'delegated-review', reviewerName: owner.name })).status).toBe(200)
    await h.runtime.idle()
    change({ kind: 'remove-member', memberId: other.id })
    expect((await call(`projects/${id}`)).status).toBe(403)
  } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
})

it('allows a human teammate to request review of current work without impersonating the owner', async () => {
  const { h, projects, id, owner, other, context, change } = await pilot()
  const task = change({ kind: 'task', value: { title: 'Report', ownerId: owner.id, acceptance: 'Check both cases' } }).tasks.at(-1)!
  const tools = h.runtime.projectTools!
  const input = { taskId: task.id }
  const sender = { ...context('close', other.id), messageId: 'close', text: '请关闭报告任务' }
  tools.execute('progress.record', { ...input, summary: 'First case tested, second pending', workStarted: true },
    { ...context('progress'), messageId: 'progress' })
  expect(projects.detail(id).tasks.at(-1)?.status).toBe('in-progress')
  expect(() => tools.execute('delivery.submit', { ...input, summary: 'Complete' }, sender)).toThrow('负责人')
  expect(() => tools.execute('task.request_close', input, { ...sender, actorId: 'outsider' })).toThrow('成员')
  expect(() => tools.execute('task.request_close', input, { ...sender, text: '' })).toThrow('当前消息')
  expect(() => tools.execute('task.request_close', input, { ...sender, reviewId: 'another-version' })).toThrow('版本')
  expect(() => tools.execute('task.request_close', { ...input, outcome: 'accepted' }, sender)).toThrow()
  const agent = change({ kind: 'add-agent' }).members.find(member => member.accounts.some(account => account.provider === 'agent'))!
  expect(() => tools.execute('task.request_close', input, { ...sender, actorId: agent.id })).toThrow('人工项目成员')
  tools.execute('task.request_close', input, sender)
  await h.runtime.idle()
  const pending = projects.detail(id).tasks.at(-1)!
  const review = currentReview(pending)!
  expect(pending.status).toBe('in-review')
  expect(review.evidence.summary).toContain(sender.text)
  expect(review.evidence.summary).toContain(other.name)
  expect(review.evidence.summary).toContain('First case tested, second pending')
  expect(tools.execute('task.request_close', input, { ...sender, operationId: 'again' }).data)
    .toMatchObject({ status: 'in-review', reviewId: review.id })
  await h.runtime.idle()
  expect(projects.detail(id).tasks.at(-1)?.reviews).toEqual([review])
  expect(() => tools.execute('review.decide', { ...input, reviewId: review.id, outcome: 'accepted', reason: 'done' },
    { ...context('self'), messageId: 'self' })).toThrow('其他人验证')
  tools.execute('review.decide', { ...input, reviewId: review.id, outcome: 'rejected', reason: 'Missing test' },
    { ...context('reject', other.id), messageId: 'reject' })
  await h.runtime.idle()
  expect(projects.detail(id).tasks.at(-1)?.status).toBe('in-progress')
  expect(() => tools.execute('task.request_close', input, { ...sender, reviewId: review.id })).toThrow('版本')
})

it('verifies both human and Agent deliveries on their original tasks without assigning a reviewer', async () => {
  const { h, id, owner, other, projects, context, change } = await pilot()
  const roster = change({ kind: 'add-agent' })
  const agent = roster.members.find(member => member.accounts.some(account => account.provider === 'agent'))!
  expect(change({ kind: 'add-agent' }).memberIds.filter(id => id === agent.id)).toHaveLength(1)
  const tools = h.runtime.projectTools!
  const operation = (messageId: string, actorId: string | null) => ({ ...context(messageId, actorId), messageId })
  const deliver = (taskId: string, body: Record<string, unknown>) => h.api('POST', `projects/${id}/tasks/${taskId}/deliveries`, body)
  for (const person of [owner, agent]) {
    const task = change({ kind: 'task', value: { title: `Experiment by ${person.name}`, ownerId: person.id } }).tasks.at(-1)!
    expect(task).not.toHaveProperty('executionMode')
    const actor = operation(`work-${person.id}`, person.id)
    tools.execute('task.start', { taskId: task.id }, actor)
    tools.execute('progress.record', { taskId: task.id, summary: 'Collected experimental data' }, actor)
    const before = projects.detail(id)
    expect(before.tasks.find(item => item.id === task.id)).toMatchObject({ status: 'in-progress', ownerId: person.id,
      progress: [{ actorId: person.id, summary: 'Collected experimental data' }] })
    expect(before.tickets).toEqual([])
    expect(await deliver(task.id, { messageId: `delivery-${person.id}`, summary: 'Result' })).toMatchObject({ status: 200 })
    await h.runtime.idle()
    const parent = projects.detail(id).tasks.find(item => item.id === task.id)!
    const review = currentReview(parent)!
    expect(review.taskId).toBeUndefined()
    expect(projects.detail(id).tasks).toHaveLength(before.tasks.length)
    const result = { taskId: task.id, reviewId: review.id, outcome: 'accepted', reason: 'Reproduced the result', links: ['https://example.com/verification'] }
    expect(() => tools.execute('review.decide', result, operation(`self-${person.id}`, person.id))).toThrow('请')
    const saved = tools.execute('review.decide', result, operation(`check-result-${person.id}`, other.id))
    await h.runtime.idle()
    expect(tools.execute('review.decide', result, operation(`check-result-${person.id}`, other.id)).data).toMatchObject({
      ...(saved.data as { eventId: string }), status: 'applied' })
    const after = projects.detail(id)
    expect(after.tasks.find(item => item.id === task.id)).toMatchObject({ status: 'done', ownerId: person.id })
    expect(currentReview(after.tasks.find(item => item.id === task.id)!)).toMatchObject({ status: 'accepted',
      decision: { actorId: other.id, actorName: other.name, links: result.links } })
  }
})
it('retries the same delivery and decision idempotently, and rejects reuse with different evidence', async () => {
  const { h, id, task, readTask, submit, decide } = await pilot()
  const review = await submit(); const first = await decide(review.id, 'accepted')
  expect(await decide(review.id, 'accepted')).toMatchObject({ status: 200, body: { eventId: first.body.eventId, status: 'applied' } })
  await submit()
  expect(readTask().reviews).toHaveLength(1)
  expect(await h.api('POST', `projects/${id}/tasks/${task.id}/deliveries`, { messageId: 'delivery', summary: 'Different result' })).toMatchObject({ status: 409 })
})
it('settles an existing unassigned legacy verification task from the original delivery', async () => {
  const { h, id, task, other, submit, context, change, projects } = await pilot()
  const review = await submit()
  const legacy = change({ kind: 'task', value: { title: 'Legacy verification' } }).tasks.at(-1)!
  const stored = h.runtime.store.get(KV.projects.project(id))!
  currentReview(stored.tasks.find(item => item.id === task.id)!)!.taskId = legacy.id
  stored.tasks.find(item => item.id === legacy.id)!.reviewOf = { taskId: task.id, reviewId: review.id, version: 1 }
  h.runtime.store.set(KV.projects.project(id), stored)
  h.runtime.projectReviews.decide(context('legacy-review', other.id), task.id, review.id, 'accepted', 'Verified from the parent task')
  await h.runtime.idle()
  expect(projects.detail(id).tasks.map(item => item.status)).toEqual(['done', 'done'])
})

it('records feedback and attributed decisions through the local board endpoint', async () => {
  const { h, id, task, submit, readTask } = await pilot()
  const review = await submit()
  const route = `projects/${id}/tasks/${task.id}/reviews/${review.id}`
  expect(await h.api('POST', route, { messageId: 'note', outcome: 'feedback', reason: 'Still checking the timeline' })).toMatchObject({ status: 200 })
  await h.runtime.idle()
  expect(readTask()).toMatchObject({ status: 'in-review', reviews: [{ feedback: [{ actorId: null, reason: 'Still checking the timeline' }] }] })
  expect(await h.api('POST', route, { messageId: 'result', outcome: 'rejected', reason: 'Data missing', reviewerName: 'QA reviewer' }))
    .toMatchObject({ status: 200 })
  await h.runtime.idle()
  expect(readTask()).toMatchObject({ status: 'in-progress', reviews: [{ decision: { actorId: null, reviewerName: 'QA reviewer' } }] })
})
it('checks project and member authority, preserves pending feedback, and distinguishes verifier from recorder', async () => {
  const { h, task, submit, other, owner, context, change, readTask } = await pilot()
  const review = await submit(); const reviews = h.runtime.projectReviews
  expect(() => reviews.decide(context('owner'), task.id, review.id, 'accepted', 'Looks fine')).toThrow('实际验证人')
  expect(() => reviews.decide(context('false-proxy', other.id), task.id, review.id, 'accepted', 'Looks fine', undefined, undefined, 'Someone else')).toThrow('负责人代录')
  expect(() => reviews.decide(context('self-proxy'), task.id, review.id, 'accepted', 'Looks fine', undefined, undefined, owner.name)).toThrow('其他人')
  expect(() => reviews.decide({ ...context('wrong-group'), channel: { source: 'dingtalk', thread: 'wrong', address: { conversationId: 'wrong' } } }, task.id, review.id, 'accepted', 'Fine')).toThrow('另一个')
  expect(() => reviews.decide(context('unknown', 'unknown'), task.id, review.id, 'accepted', 'Fine')).toThrow('成员')
  const feedback = reviews.decide(context('feedback', other.id), task.id, review.id, 'feedback', 'Checked the output; timing is still pending')
  await h.runtime.idle()
  expect(reviews.decide(context('feedback', other.id), task.id, review.id, 'feedback', 'Checked the output; timing is still pending'))
    .toEqual({ eventId: feedback.eventId, status: 'applied' })
  expect(readTask()).toMatchObject({ status: 'in-review', reviews: [{ status: 'pending',
    feedback: [{ actorId: other.id, actorName: other.name, reason: 'Checked the output; timing is still pending' }] }] })
  reviews.decide(context('proxy'), task.id, review.id, 'accepted', 'Reproduced on two machines', undefined, undefined, other.name)
  await h.runtime.idle()
  expect(readTask()).toMatchObject({ status: 'done', reviews: [{ decision: { actorId: owner.id, actorName: owner.name,
    reviewerName: other.name, reason: 'Reproduced on two machines' } }] })
})
it('rechecks verification after the task scope changes while the decision is queued', async () => {
  const { h, task, submit, other, owner, context, change, readTask } = await pilot()
  const review = await submit()
  h.runtime.store.saveSettings({ ...h.runtime.store.settings(), paused: true })
  h.runtime.projectReviews.decide(context('other', other.id), task.id, review.id, 'accepted', 'Verified')
  change({ kind: 'task', id: task.id, value: { ...TaskInput.strip().parse(readTask()), ownerId: other.id } })
  h.runtime.store.saveSettings({ ...h.runtime.store.settings(), paused: false }); await h.runtime.idle()
  expect(readTask().status).not.toBe('done')
  expect(readTask().reviews?.[0]?.requirements.ownerId).toBe(owner.id)
})
it('serializes simultaneous board acceptance and group rejection with exactly one valid decision', async () => {
  const { h, id, task, submit, context, readTask, send, other } = await pilot()
  const review = await submit(); send.mockClear()
  h.runtime.store.saveSettings({ ...h.runtime.store.settings(), paused: true })
  h.runtime.projectReviews.decide(context('board', null), task.id, review.id, 'accepted', 'Checked from board')
  h.runtime.projectReviews.decide(context('group', other.id), task.id, review.id, 'rejected', 'Missing a case')
  h.runtime.store.saveSettings({ ...h.runtime.store.settings(), paused: false }); await h.runtime.idle()
  expect(readTask()).toMatchObject({ status: 'done', reviews: [{ status: 'accepted', decision: { reason: 'Checked from board' } }] })
  const results = h.runtime.projectEvents.list({ projectId: id }).filter(event => ['review.accepted', 'review.rejected'].includes(event.type))
  expect(results.map(event => event.status).sort()).toEqual(['applied', 'ignored'])
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('已结束或交付已更新') }))
})
it('retains a rejected delivery and requires new evidence before a later acceptance', async () => {
  const { h, readTask, submit, decide } = await pilot()
  const first = await submit(); await decide(first.id, 'rejected')
  expect(readTask()).toMatchObject({ status: 'in-progress', completedAt: null, reviews: [{ status: 'rejected', decision: { reason: 'Add missing boundary cases' } }] })
  const second = await submit('corrected')
  expect(second.version).toBe(2)
  expect(second.id).not.toBe(first.id)
  expect(await decide(first.id, 'accepted', 'old-reply')).toMatchObject({ status: 409 })
  expect(readTask().status).toBe('in-review')
  await decide(second.id, 'accepted', 'new-reply')
  expect(readTask().reviews?.map(review => review.status)).toEqual(['rejected', 'accepted'])
  expect(h.runtime.effects.pending('launch')).toBe(false)
})
it('invalidates a review when scope changes while priority-only edits preserve its version', async () => {
  const { task, readTask, submit, change, decide } = await pilot()
  const first = await submit()
  change({ kind: 'task-priority', id: task.id, priority: 'do' })
  expect(currentReview(readTask())?.id).toBe(first.id)
  change({ kind: 'task', id: task.id, value: { ...TaskInput.strip().parse(readTask()), acceptance: 'New acceptance scope' } })
  expect(readTask()).toMatchObject({ status: 'in-progress', deliveryVersion: 2, reviews: [{ status: 'superseded', requirements: { acceptance: 'Reproducible evidence' } }] })
  const second = await submit('new-scope')
  expect(second.version).toBe(2)
  expect(await decide(first.id, 'accepted')).toMatchObject({ status: 409 })
})
it('binds a quoted old review before Agent inference and prevents the Agent from swapping in the newest review', async () => {
  const { h, id, task, submit, decide, propose, readTask, context } = await pilot()
  const first = await submit(); await decide(first.id, 'rejected'); const second = await submit('new-evidence')
  propose.mockResolvedValueOnce({ calls: [{ tool: 'review.decide', arguments: JSON.stringify({ taskId: task.id, reviewId: second.id, outcome: 'accepted', reason: 'User approved' }) }], reply: '' })
  const { operationId, ...origin } = context('quoted')
  h.runtime.projectAgent!.submit({ ...origin, messageId: operationId, text: '我看过这版可以了', quoted: reviewReference(first) })
  await h.runtime.idle()
  const run = h.runtime.projectAgent!.runs(id)[0]!
  expect(run.message.reviewId).toBe(first.id)
  expect(run.steps[0]?.error).toContain('不能自动换成本版')
  expect(readTask().status).toBe('in-review')
})
it('uses the same Agent tool for an authorized natural-language review with no command keyword gate', async () => {
  const { h, id, task, context, submit, readTask, propose, other } = await pilot()
  const review = await submit()
  propose.mockImplementationOnce(async prompt => {
    expect(prompt).toContain('这些边界我都试过了，这版可以交了')
    expect(prompt).toContain(review.id)
    return { calls: [{ tool: 'review.decide', arguments: JSON.stringify({ taskId: task.id, reviewId: review.id, outcome: 'accepted', reason: '成员已验证全部边界' }) }], reply: '' }
  })
  const { operationId, ...origin } = context('natural', other.id)
  h.runtime.projectAgent!.submit({ ...origin, messageId: operationId, text: '这些边界我都试过了，这版可以交了', quoted: reviewReference(review) })
  await h.runtime.idle()
  expect(readTask()).toMatchObject({ status: 'done', reviews: [{ decision: { source: 'dingtalk', reason: '成员已验证全部边界' } }] })
  expect(h.runtime.projectAgent!.runs(id)[0]?.status).toBe('completed')
})
it('sends one final result for a group review instead of an event broadcast plus an Agent echo', async () => {
  const { h, task, context, submit, propose, send, readTask, other } = await pilot()
  const review = await submit(); send.mockClear()
  propose.mockResolvedValueOnce({ calls: [{ tool: 'review.decide', arguments: JSON.stringify({ taskId: task.id, reviewId: review.id, outcome: 'accepted', reason: 'Member checked the evidence' }) }], reply: '' })
    .mockResolvedValueOnce({ calls: [], reply: '**验收通过**，当前任务已完成。' })
  const { operationId, ...origin } = context('one-final-result', other.id)
  h.runtime.projectAgent!.submit({ ...origin, messageId: operationId, text: '检查过了，这版通过。', quoted: reviewReference(review) })
  await h.runtime.idle()
  expect(readTask().status).toBe('done')
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: '**验收通过**，当前任务已完成。' }))
})
it.each(['accepted', 'rejected'] as const)('disables review.%s through JSON without changing state or silently applying a queued decision', async outcome => {
  const { h, readTask, submit, decide } = await pilot()
  const review = await submit()
  await h.api('PUT', 'projects/workflow', { revision: 0, config: { on: { [`review.${outcome}`]: false } } })
  expect(await decide(review.id, outcome)).toMatchObject({ status: 200, body: { status: 'disabled' } })
  expect(readTask().status).toBe('in-review')
  expect(h.runtime.projectEvents.list()[0]).toMatchObject({ type: `review.${outcome}`, status: 'ignored' })
})
it('disables review requests without creating a snapshot or sending a notification', async () => {
  const { h, submit, readTask, send } = await pilot()
  await h.api('PUT', 'projects/workflow', { revision: 0, config: { on: { 'review.requested': false } } })
  await submit()
  expect(readTask().reviews).toBeUndefined()
  expect(send).not.toHaveBeenCalled()
  expect(h.runtime.projectEvents.list()[0]).toMatchObject({ type: 'review.requested', status: 'ignored' })
})
it('blocks state-edit bypasses and rejects spoofed local review identities and empty rejection reasons', async () => {
  const { h, id, task, submit, readTask } = await pilot()
  const path = `projects/${id}`
  expect(await h.api('POST', `${path}/changes`, { revision: readTask().deliveryVersion ?? 0, change: { kind: 'task-status', id: task.id, status: 'done' } })).toMatchObject({ status: 409 })
  const review = await submit()
  expect(await h.api('POST', `${path}/tasks/${task.id}/reviews/${review.id}`, { messageId: 'spoof', outcome: 'accepted', reason: 'Verified', actorId: 'other' })).toMatchObject({ status: 400 })
  expect(await h.api('POST', `${path}/tasks/${task.id}/reviews/${review.id}`, { messageId: 'empty', outcome: 'rejected', reason: '  ' })).toMatchObject({ status: 400 })
  expect(await h.api('POST', `${path}/tasks/${task.id}/deliveries`, { messageId: 'unsafe-link', summary: 'Evidence', links: ['javascript:alert(1)'] })).toMatchObject({ status: 400 })
  expect(readTask().status).toBe('in-review')
})
it('does not accept evidence queued before a task scope change', async () => {
  const { h, id, task, readTask, change } = await pilot()
  h.runtime.store.saveSettings({ ...h.runtime.store.settings(), paused: true })
  await h.api('POST', `projects/${id}/tasks/${task.id}/deliveries`, { messageId: 'racing', summary: 'Old evidence' })
  change({ kind: 'task', id: task.id, value: { ...TaskInput.strip().parse(readTask()), acceptance: 'A different experiment' } })
  h.runtime.store.saveSettings({ ...h.runtime.store.settings(), paused: false }); await h.runtime.idle()
  expect(readTask().reviews).toBeUndefined()
  expect(h.runtime.projectEvents.list().find(event => event.type === 'review.requested')).toMatchObject({ status: 'ignored', reason: expect.stringContaining('已变化') })
})
it('creates versioned reviews from real worker completion and never reuses a rejected report', async () => {
  const { h, id, task, readTask, change, decide } = await pilot()
  change({ kind: 'task', id: task.id, value: { ...TaskInput.strip().parse(readTask()), executionMode: 'agent' } })
  const run = async () => {
    expect(await h.api('POST', `projects/${id}/tasks/${task.id}/run`, { revision: new Projects(h.runtime.store).detail(id).revision })).toMatchObject({ status: 200 })
    await h.runtime.idle()
    const ticketId = readTask().ticketId!
    await h.runTool(`worker-${ticketId}`, 'orchestrator_report', { state: 'ready', summary: 'Worker evidence' }); await h.runtime.idle()
    return currentReview(readTask())!
  }
  const first = await run()
  expect(first.evidence).toMatchObject({ ticketId: readTask().ticketId, reportAt: expect.any(String) })
  await decide(first.id, 'rejected')
  h.runtime.deliveryReady.recover(); await h.runtime.idle()
  expect(readTask().status).toBe('in-progress')
  const second = await run()
  expect(second.version).toBe(2)
  expect(second.evidence.ticketId).not.toBe(first.evidence.ticketId)
})
it('protects the scope of the very first active delivery before any review has been created', async () => {
  const { h, id, task, readTask, change, context } = await pilot()
  change({ kind: 'task', id: task.id, value: { ...TaskInput.strip().parse(readTask()), executionMode: 'agent' } })
  expect(await h.api('POST', `projects/${id}/tasks/${task.id}/run`, { revision: new Projects(h.runtime.store).detail(id).revision })).toMatchObject({ status: 200 })
  await h.runtime.idle()
  expect(readTask().reviews).toBeUndefined()
  expect(() => change({ kind: 'task', id: task.id, value: { ...TaskInput.strip().parse(readTask()), acceptance: 'Replacement scope' } })).toThrow('停止当前执行')
  expect(() => h.runtime.projectReviews.decide({ ...context('not-a-person', null), channel: { source: 'execution', thread: id, address: {} } }, task.id, 'not-a-review', 'accepted', 'Worker thinks it is ready')).toThrow('不能替代人工验收')
})
it('recovers legacy pending review state silently without migrating completed historical tasks', async () => {
  const { h, id, task, readTask, send, projects } = await pilot()
  const stored = h.runtime.store.get(KV.projects.project(id))!
  stored.tasks[0]!.status = 'in-review'
  stored.tasks.push({ ...stored.tasks[0]!, id: 'historical-done', status: 'done', completedAt: new Date().toISOString() })
  h.runtime.store.set(KV.projects.project(id), stored)
  h.runtime.projectReviews.recover(); await h.runtime.idle()
  h.runtime.projectReviews.recover(); await h.runtime.idle()
  expect(currentReview(readTask())?.evidence.summary).toContain('未保存交付摘要')
  expect(projects.detail(id).tasks.find(item => item.id !== task.id)?.reviews).toBeUndefined()
  expect(send).not.toHaveBeenCalled()
})
it('ships review source defaults with descriptions and a shared configuration guide', () => {
  for (const event of [reviewRequested, reviewAccepted, reviewRejected, reviewFeedback]) {
    const config = JSON.parse(readFileSync(new URL('../config/events/review.defaults.json', import.meta.url), 'utf8'))
    expect(config.sources.review.on[event.type]).toEqual({ enabled: true, description: event.description })
    expect(readFileSync(new URL(`../${event.documentation}`, import.meta.url), 'utf8')).toContain(event.type)
  }
})

it('recovers a queued decision from SQLite after restart with no model call or lost-wakeup dependency', async () => {
  const { h, id, task, submit, context, projects } = await pilot(null)
  const review = await submit()
  h.runtime.store.saveSettings({ ...h.runtime.store.settings(), paused: true })
  h.runtime.projectReviews.decide(context('recover-decision', null), task.id, review.id, 'accepted', 'Verified before restart')
  const project = h.runtime.store.get(KV.projects.project(id))!
  const members = projects.members()
  const events = h.runtime.store.db.prepare('SELECT * FROM project_event ORDER BY seq').all()
  await h.stop(); host = undefined
  const propose = vi.fn(async () => ({ calls: [], reply: 'Unused' }))
  const resumed = host = await startRuntime(store => {
    store.set(KV.projects.project(id), project)
    for (const member of members) store.set(KV.projects.member(member.id), member)
    for (const row of events) store.db.prepare('INSERT INTO project_event(id,value,recorded_at,status,reason) VALUES(?,?,?,?,?)')
      .run(row.id!, row.value!, row.recorded_at!, row.status!, row.reason!)
  }, undefined, undefined, undefined, undefined, { name: 'Restart Agent', propose })
  await resumed.runtime.idle()
  const saved = new Projects(resumed.runtime.store).detail(id).tasks[0]!
  expect(saved).toMatchObject({ status: 'done', reviews: [{ status: 'accepted', decision: { reason: 'Verified before restart' } }] })
  expect(propose).not.toHaveBeenCalled()
  expect(resumed.runtime.projectEvents.list({ projectId: id }).filter(event => event.type === 'review.accepted')).toMatchObject([{ status: 'applied' }])
})
