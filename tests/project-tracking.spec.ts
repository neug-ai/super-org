import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DWClient } from 'dingtalk-stream'
import { afterEach, expect, it, vi } from 'vitest'
import { Effects } from '../src/app/effects.ts'
import { ProjectEvents } from '../src/app/project-events.ts'
import { ProjectTracking } from '../src/app/project-tracking.ts'
import { ProjectChange, ProjectInput, Projects, type ProjectDetail } from '../src/app/projects.ts'
import { Store } from '../src/app/store.ts'
import { inWorkingHours, TrackingSchedule, trackingSlots } from '../src/app/tracking-schedule.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { KV } from '../src/kv.ts'
import { DingTalk, dingTalkKind, dingTalkProjectIntake, dingTalkRoute, type DingTalkProactiveMention } from '../src/sources/dingtalk.ts'
import { deferred } from './fixtures/async.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const group = 'fixture-group'
const corpId = 'fixture-corporation'
const question = '键盘和触屏用例、试用设备准备好了吗？还缺哪项交付？'
const ready = '已整理五项用例，确认 Chrome 和 iPhone Safari；跑用例还缺试玩链接。'
const schedule = { timeZone: 'Asia/Shanghai', times: ['10:00', '16:00'] }
const clock = (local: string) => new Date(`2026-11-19T${local}:00+08:00`)
const done = (reply = '已登记，请查看推进记录。') => ({ calls: [], reply })
const tool = (tool: string, args: object) => ({ calls: [{ tool, arguments: JSON.stringify(args) }], reply: '' })
const data = (prompt: string) => JSON.parse(prompt.split('\n\n').at(-1)!)
const suggest = (taskId: string, recipients: string | string[], ...evidenceRefs: string[]) => ({ suggestions: [{ taskId,
  recipientIds: Array.isArray(recipients) ? recipients : [recipients], question,
  reason: '试玩版本待验收，测试人员现在可以确认设备和用例。', evidenceRefs }] })
let host: Host | undefined
afterEach(async () => {
  await host?.stop()
  host = undefined
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function pilot(start: string, configure = true, proactiveMention: DingTalkProactiveMention = 'group-api') {
  const propose = vi.fn(async (_prompt: string): Promise<unknown> => done())
  const h = host = await startRuntime(undefined, undefined, undefined, undefined, undefined, { name: 'Tracking Agent', propose })
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(clock(start))
  const { runtime } = h
  const projects = new Projects(runtime.store)
  const project = projects.create(ProjectInput.parse({ name: '2048', status: 'active', autoAdvance: false, dingTalkGroup: group,
    ...(configure && { tracking: schedule }) }))
  const { id } = project
  const change = (change: ProjectChange['change']) => projects.change(id, ProjectChange.parse({ revision: projects.detail(id).revision, change }))
  const alice = projects.addDingTalkSender(id, corpId, 'alice', '甲')
  const carol = projects.addDingTalkSender(id, corpId, 'carol', '丙')
  expect(alice.added && carol.added).toBe(true)
  const members = projects.detail(id).members
  const owner = (name: string) => members.find(member => member.name === name)!.id
  const upstream = change({ kind: 'task', value: { title: 'B 试玩版本', ownerId: owner('甲'), executionMode: 'manual' } }).tasks[0]!
  const task = change({ kind: 'task', value: { title: 'C 实机试玩', ownerId: owner('丙'), blockedBy: [upstream.id],
    executionMode: 'manual', acceptance: '键盘、触屏与重开', dueDate: '2026-11-20' } }).tasks[1]!
  const log = vi.fn()
  const http = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const parsed = new URL(url)
    if (parsed.pathname.endsWith('/accessToken')) return Response.json({ accessToken: 'fixture-token', expireIn: 7200 })
    if (parsed.hostname === 'oapi.dingtalk.com' && parsed.pathname === '/robot/send') return Response.json({ errcode: 0 })
    if (parsed.pathname === '/v1.0/im/v1.0/robot/interactiveCards/send') return Response.json({ processQueryKey: 'group-card-receipt' })
    if (parsed.pathname === '/v1.0/card/instances/createAndDeliver') return Response.json({ success: true, result: {
      outTrackId: JSON.parse(String(init?.body)).outTrackId,
      deliverResults: [{ spaceType: 'IM_GROUP', spaceId: group, success: true, carrierId: 'group-card-receipt' }],
    } })
    if (parsed.pathname === '/v1.0/robot/groupMessages/send') return Response.json({ processQueryKey: 'fixture-accepted' })
    throw new Error('Unexpected Mock DingTalk HTTP route')
  })
  let bot!: DingTalk
  const kind = dingTalkKind(message => bot.send(message))
  runtime.sources.register(kind)
  const settings = runtime.store.settings()
  runtime.store.saveSettings({ ...settings, sources: { ...settings.sources, dingtalk: { enabled: true, config: {} } } })
  runtime.store.set(dingTalkRoute(group), { webhook: 'https://oapi.dingtalk.com/robot/send?fixture', expires: 0, robotCode: 'fixture-robot',
    conversationId: group, corpId })
  let receive!: (frame: { headers: { messageId: string }; data: string }) => Promise<void>
  vi.spyOn(DWClient.prototype, 'registerCallbackListener').mockImplementation(function (this: DWClient, _topic, callback) {
    receive = callback as typeof receive
    return this
  })
  const ack = vi.spyOn(DWClient.prototype, 'socketCallBackResponse').mockImplementation(() => {})
  const connect = vi.spyOn(DWClient.prototype, 'connect').mockImplementation(async () => {})
  bot = new DingTalk(runtime.context(kind), { clientId: 'fixture-id', clientSecret: 'fixture-secret' }, log, http as typeof fetch,
    undefined, undefined, dingTalkProjectIntake(projects, runtime.projectPlanning, undefined, runtime.projectAgent), proactiveMention)
  const say = (messageId: string, text: string, senderStaffId = 'alice', conversationId = group, quote?: string) => receive({
    headers: { messageId }, data: JSON.stringify({ msgId: messageId, conversationId, conversationType: '2', isInAtList: true,
      senderStaffId, senderCorpId: corpId, chatbotUserId: 'fixture-bot', robotCode: 'fixture-robot', msgtype: 'text',
      text: { content: text, ...(quote && { isReplyMsg: true, repliedMsg: { senderId: 'fixture-bot', content: quote } }) },
      sessionWebhook: 'https://oapi.dingtalk.com/robot/send?fixture', sessionWebhookExpiredTime: Date.now() + 60_000 }),
  })
  const send = () => http.mock.calls.flatMap(([url, init]) => {
    if (String(url).endsWith('/accessToken')) return []
    const payload = JSON.parse(String(init?.body))
    const standard = payload.cardTemplateId === 'StandardCard'
    const content = standard ? JSON.parse(payload.cardData).contents[0].text : payload.text?.content ?? payload.markdown?.text ?? payload.cardData?.cardParamMap?.msgContent ?? JSON.parse(payload.msgParam).content
    return typeof content === 'string' && content.includes('进展跟进\n\n') ? [{ content, mentions: standard
      ? JSON.parse(payload.sendOptions.atUserListJson ?? '[]').map((item: { userId: string }) => item.userId)
      : payload.at?.atUserIds ?? payload.atUserIds, url: String(url) }] : []
  })
  const advance = async (time: string) => { await vi.advanceTimersByTimeAsync(clock(time).getTime() - Date.now()); await runtime.idle() }
  const detail = () => projects.detail(id)
  const reviewResponse = await h.api('POST', `projects/${id}/tasks/${upstream.id}/deliveries`, { messageId: 'b-delivery', summary: 'B 提供了候选试玩版。' })
  expect(reviewResponse.status).toBe(200)
  await runtime.idle()
  propose.mockClear()
  const review = detail().tasks[0]!.reviews!.at(-1)!
  const events = (type: string) => runtime.projectEvents.list({ projectId: id, limit: 100 }).filter(event => event.type === type)
  const progressPath = `projects/${id}/tasks/${task.id}/progress`
  const assertions = () => {
    const { tasks, ...project } = detail()
    expect(project).toMatchObject({ autoAdvance: false, tickets: [] })
    expect(tasks.slice(0, 2)).toMatchObject([{ status: 'in-review' }, { status: 'todo', blockedBy: [upstream.id] }])
    expect(log).not.toHaveBeenCalled()
    expect(connect).not.toHaveBeenCalled()
  }
  return { h, runtime, projects, id, change, task, upstream, owner, review, propose, say, send, advance, detail, events, progressPath, assertions, ack, http }
}

it.each(['group-api', 'card'] as const)('follows up through Mock DingTalk (%s), records the quoted reply and stays quiet at the next scan', async mode => {
  const { runtime, h, id, task, upstream, review, owner, propose, say, send, advance, detail, events, assertions, ack } = await pilot('14:00', true, mode)
  const focus = '看看试玩链接就绪前还有什么能先准备'
  propose.mockImplementation(async prompt => {
    const context = data(prompt)
    if (context.candidates) {
      expect(context.candidates.find((candidate: { taskId: string }) => candidate.taskId === task.id).evidence[`review:${review.id}`])
        .toMatchObject({ taskId: upstream.id, status: 'pending' })
      if (context.focus === focus) {
        expect(context.candidates).toHaveLength(1)
        return suggest(task.id, owner('丙'), `review:${review.id}`, `task:${task.id}`)
      }
      expect(prompt).toContain('五项用例')
      expect(context.candidates).toContainEqual(expect.objectContaining({ taskId: task.id, coolingDown: true,
        lastReminder: expect.objectContaining({ status: 'sent' }) }))
      return { suggestions: [] }
    }
    if (context.previousSteps.length) return done()
    if (context.message.text.includes('五项用例')) {
      expect(context.message.quoted).toContain(task.title)
      return tool('progress.record', { taskId: task.id, summary: ready, blocker: '缺试玩链接' })
    }
    return tool('tracking.request', { taskId: task.id, focus })
  })
  await say('ping', 'C 那边麻烦帮我问一声。')
  await say('ping', 'C 那边麻烦帮我问一声。')
  await runtime.idle()
  expect(events('tracking.ping.requested')).toHaveLength(1)
  expect(send()).toEqual([{ mentions: ['carol'], content: expect.stringContaining(question), url: expect.stringContaining(mode === 'card' ? '/robot/send?' : '/robot/groupMessages/send') }])
  const quote = send()[0]!.content
  expect(quote).toContain(task.id.slice(0, 8))
  await say('reply', ready, 'carol', group, quote)
  await say('reply', ready, 'carol', group, quote)
  await runtime.idle()
  expect(ack).toHaveBeenCalledTimes(4)
  expect(events('project.message.received')).toHaveLength(2)
  expect(detail().tasks[1]?.progress).toEqual([expect.objectContaining({ summary: ready, blocker: '缺试玩链接', actorId: owner('丙'),
    author: '丙', source: 'dingtalk', original: ready, at: clock('14:00').toISOString() })])
  const history = await h.api('GET', `projects/${id}/history`)
  expect(history.body).toMatchObject({ notifications: expect.arrayContaining([expect.objectContaining({ status: 'sent',
    origin: { projectId: id, eventId: events('tracking.ping.requested')[0]!.id, taskId: task.id } })]) })
  expect(history.body).toMatchObject({ entries: expect.arrayContaining([expect.objectContaining({ delivery: expect.objectContaining({
    status: 'sent', mentionStatus: 'requested', transport: mode === 'card' ? 'session-webhook' : 'application-group-api',
  }) })]) })
  await advance('16:00')
  expect(events('tracking.check.resolved').map(event => event.data)).toMatchObject([{ state: 'quiet' }, { state: 'queued' }])
  expect(events('progress.recorded')).toHaveLength(1)
  expect(send()).toHaveLength(1)
  assertions()
})

it('answers an authenticated personal task list from the board once, through the live group session', async () => {
  const { runtime, say, http, ack, propose, detail, task, upstream } = await pilot('14:00', false, 'card')
  const revision = detail().revision
  http.mockClear()
  await say('mine', '查看我的任务', 'carol')
  await say('mine', '查看我的任务', 'carol')
  await runtime.idle()
  expect(ack).toHaveBeenCalledTimes(2)
  expect(propose).not.toHaveBeenCalled()
  expect(detail().revision).toBe(revision)
  const replies = http.mock.calls.filter(([url]) => !String(url).endsWith('/accessToken'))
  expect(replies).toHaveLength(1)
  expect(String(replies[0]![0])).toBe('https://oapi.dingtalk.com/robot/send?fixture')
  const reply = JSON.parse(String(replies[0]![1]?.body))
  expect(reply.at).toEqual({ atUserIds: ['carol'], isAtAll: false })
  expect(reply.text.content).toContain('[待开始] ' + task.title + '（截止 2026-11-20）')
  expect(reply.text.content).not.toContain(upstream.title)
  expect(reply.text.content).not.toContain(task.acceptance)
})

it('leaves qualified and quoted requests to the planner and never lists tasks for an unregistered sender', async () => {
  const { runtime, say, http, propose, task } = await pilot('14:00', false, 'card')
  http.mockClear()
  await say('unknown', '查看我的任务', 'unknown')
  await runtime.idle()
  expect(propose).not.toHaveBeenCalled()
  expect(JSON.stringify(http.mock.calls)).not.toContain(task.title)
  await say('qualified', '查看我的任务，再提醒我下一步要做什么', 'carol')
  await say('quoted', '查看我的任务', 'carol', group, '只看刚才讨论的任务')
  await runtime.idle()
  expect(propose).toHaveBeenCalledTimes(2)
})

it.each(['card', 'group-api'] as const)('addresses the people involved in a group reply once in %s mode', async mode => {
  const { task, owner, propose, say, http, runtime, detail } = await pilot('14:00', false, mode)
  const audience = (memberIds: string[], mode = 'participants') => ({ mode, memberIds })
  const expectReply = (text: string, recipients: Record<string, string>) => {
    const bodies = http.mock.calls.filter(([url]) => !String(url).endsWith('/accessToken')).map(([, init]) => JSON.parse(String(init?.body)))
    const ids = Object.keys(recipients)
    if (!ids.length) {
      expect(bodies.some(body => body.at || body.imGroupOpenDeliverModel?.atUserIds)).toBe(false)
      expect(bodies.at(-1)?.text?.content).toBe(text)
    } else {
      if (mode === 'card') expect(bodies).toHaveLength(1)
      expect(bodies.some(body => body.imGroupOpenDeliverModel)).toBe(false)
      expect(bodies.filter(body => body.at)).toEqual([{ msgtype: 'text', text: { content: `${ids.map(id => '@' + id).join(' ')} ${text}` },
        at: { atUserIds: ids, isAtAll: false } }])
    }
  }
  const alice = owner('甲'), carol = owner('丙')
  http.mockClear()
  propose.mockResolvedValueOnce(tool('progress.record', { taskId: task.id, summary: '甲已确认准备工作汇报。' }))
    .mockResolvedValueOnce({ ...done('甲已确认汇报，任务仍待试玩。'), audience: audience([]) })
  await say('report-confirmed', '登记一下，这份汇报通过了。')
  await say('report-confirmed', '登记一下，这份汇报通过了。')
  await runtime.idle()
  expect(detail().tasks[1]?.progress).toHaveLength(1)
  expectReply('甲已确认汇报，任务仍待试玩。', { alice: '甲' })

  http.mockClear()
  propose.mockImplementationOnce(async (_prompt, ...args: unknown[]) => {
    expect(args[0]).toMatchObject({ required: expect.arrayContaining(['audience']) })
    return { ...done('甲确认结果，丙完成试玩。'), audience: audience([alice, carol, alice]) }
  })
  await say('participants', '说明这次是谁确认、谁试玩。')
  await runtime.idle()
  expectReply('甲确认结果，丙完成试玩。', { alice: '甲', carol: '丙' })

  http.mockClear()
  propose.mockResolvedValueOnce(tool('task.update', { taskId: task.id, changes: { ownerId: alice } }))
    .mockResolvedValueOnce({ ...done('试玩改由甲负责。'), audience: audience([]) })
  await say('assign', '这项试玩现在交给甲。', 'carol')
  await runtime.idle()
  expectReply('试玩改由甲负责。', { alice: '甲' })

  http.mockClear()
  propose.mockResolvedValueOnce(tool('progress.record', { taskId: task.id, summary: '更新准备进度。' }))
    .mockResolvedValueOnce({ ...done('已保存进展。'), audience: audience([alice], 'silent') })
  await say('quiet-progress', '只记录，不要提醒人。')
  await runtime.idle()
  expect(detail().tasks[1]?.progress).toHaveLength(2)
  expectReply('已保存进展。', {})

  http.mockClear()
  propose.mockResolvedValueOnce(tool('progress.record', { taskId: task.id, summary: '更新确认结果。' }))
    .mockResolvedValueOnce({ ...done('已记录，请核对最新结果。'), audience: audience([carol], 'only') })
  await say('only-carol', '登记我的进展，只通知丙。')
  await runtime.idle()
  expectReply('已记录，请核对最新结果。', { carol: '丙' })
})

it('uses a configurable project clock with zero inbound messages and reads subsequent web progress without dispatching', async () => {
  const { h, runtime, id, task, upstream, review, change, owner, propose, send, advance, detail, events, progressPath, assertions } = await pilot('09:55', false)
  const response = await h.api('POST', `projects/${id}/changes`, { revision: detail().revision,
    change: { kind: 'project', value: { name: '2048', tracking: { ...schedule, times: ['10:01', '16:00'], workHours: { start: '09:00', end: '17:00' } } } } })
  expect(response).toMatchObject({ status: 200, body: { tracking: { timeZone: 'Asia/Shanghai', times: ['10:01', '16:00'] } } })
  const other = new Projects(runtime.store).create(ProjectInput.parse({ name: 'Other project' }))
  propose.mockImplementation(async prompt => {
    const context = data(prompt)
    expect(context.candidates.map((candidate: { taskId: string }) => candidate.taskId)).toEqual([upstream.id, task.id])
    const candidate = context.candidates[1]
    expect(candidate.evidence[`review:${review.id}`]).toMatchObject({ status: 'pending' })
    expect(candidate.evidence[`task:${task.id}`]).toMatchObject({ status: 'todo', dueDate: '2026-11-20', dependencies: [upstream.id] })
    if (!candidate.lastReminder) return suggest(task.id, owner('丙'), `review:${review.id}`)
    expect(prompt).toContain('五项用例')
    // A repeated recommendation from the provider must still be suppressed by the service.
    return suggest(task.id, owner('丙'), `task:${task.id}`)
  })
  await advance('10:00')
  expect(events('tracking.check.due')).toEqual([])
  await advance('10:01')
  runtime.projectTracking.recover(); runtime.projectTracking.recover(); await runtime.idle()
  expect(events('tracking.check.due')).toHaveLength(1)
  expect(send()).toEqual([{ mentions: ['carol'], content: expect.stringContaining(`请 丙 查看\n\n「${task.title}」`),
    url: 'https://api.dingtalk.com/v1.0/robot/groupMessages/send' }])
  await advance('10:20')
  const recorded = await h.api('POST', progressPath, { messageId: 'web-progress', summary: ready, links: ['https://example.test/cases'] })
  expect(recorded).toMatchObject({ status: 200, body: { source: 'request', actorId: null, summary: ready } })
  expect(await h.api('POST', progressPath, { messageId: 'web-progress', summary: ready })).toEqual(recorded)
  await advance('16:00')
  expect(send()).toHaveLength(1)
  expect(detail().tasks[1]?.progress).toHaveLength(1)
  expect(events('tracking.check.resolved').map(event => event.data)).toMatchObject([{ state: 'skipped', reason: expect.stringContaining('冷却期') }, { state: 'queued' }])
  expect(events('project.message.received')).toEqual([])
  expect(runtime.projectEvents.list({ projectId: other.id }).some(event => event.type === 'tracking.check.due')).toBe(false)
  change({ kind: 'project', value: { name: '2048', tracking: null } })
  await vi.advanceTimersByTimeAsync(24 * 60 * 60_000)
  await runtime.idle()
  expect(events('tracking.check.due')).toHaveLength(2)
  assertions()
})

it('revalidates author and project scope and stores corrections on an unassigned task', async () => {
  const { h, runtime, projects, id, change, owner, say, propose, events, detail, assertions } = await pilot('12:00', false)
  const task = change({ kind: 'task', value: { title: 'D 兼容性调查' } }).tasks.at(-1)!
  const path = `projects/${id}/tasks/${task.id}/progress`
  await say('outsider', '帮忙问问 D。', 'outsider')
  await say('wrong-group', '帮忙问问 D。', 'alice', 'unrelated-group')
  await runtime.idle()
  expect(events('tracking.ping.requested')).toEqual([])
  expect(propose).not.toHaveBeenCalled()
  const accepted = await h.api('POST', path, { messageId: 'first', summary: '已用两个浏览器测试' })
  expect(accepted.status).toBe(200)
  const corrects = accepted.body.id as string
  expect(() => projects.recordProgress(id, task.id, { summary: '错误的更正', corrects },
    { source: 'dingtalk', messageId: 'someone-else', actorId: owner('甲') })).toThrow(/original author/)
  expect(await h.api('POST', path, { messageId: 'correction', summary: '已用三个浏览器测试', corrects })).toMatchObject({ status: 200 })
  expect(await h.api('POST', path, { messageId: 'bad-link', summary: 'Test', links: ['javascript:alert(1)'] })).toMatchObject({ status: 400 })
  expect(detail().tasks.find(item => item.id === task.id)).toMatchObject({ ownerId: null, status: 'todo', progress: [{ id: corrects, summary: '已用两个浏览器测试' },
    { corrects, summary: '已用三个浏览器测试' }] })
  assertions()
})

it('sends one tracking notice mentioning everyone involved, including an upstream contributor', async () => {
  const { h, runtime, id, task, upstream, owner, propose, send, events } = await pilot('14:00', false)
  const alice = owner('甲'), carol = owner('丙')
  propose.mockResolvedValueOnce(suggest(task.id, [carol, alice, carol], `task:${task.id}`, `task:${upstream.id}`))
  const follow = () => h.api('POST', `projects/${id}/tasks/${task.id}/tracking`, { messageId: 'joint-follow-up', focus: '核对两人共同准备的试玩条件' })
  await follow(); await follow(); await runtime.idle()
  expect(send().map(item => item.mentions)).toEqual([['carol', 'alice']])
  expect(events('tracking.check.resolved')).toHaveLength(1)
  expect(events('tracking.check.resolved')[0]?.data).toMatchObject({ state: 'queued' })
})

it('can follow the missing upstream delivery when the downstream preparation is already complete', async () => {
  const { h, task, upstream, review, owner, propose, send, advance, progressPath, events, assertions } = await pilot('09:50')
  await h.api('POST', progressPath, { messageId: 'prepared', summary: ready })
  propose.mockImplementation(async prompt => {
    const context = data(prompt)
    expect(prompt).toContain('跑用例还缺试玩链接')
    expect(context.candidates[1]).toMatchObject({ taskId: task.id, reachable: true })
    return { suggestions: [{ taskId: upstream.id, recipientIds: [owner('甲')], question: '试玩链接可以发给试用负责人了吗？',
      reason: '试玩准备齐全，仍等上游的可运行版本。', evidenceRefs: [`review:${review.id}`] }] }
  })
  await advance('10:00')
  expect(send()).toEqual([{ mentions: ['alice'], content: expect.stringContaining('试玩链接可以发给试用负责人了吗？'), url: expect.any(String) }])
  expect(events('tracking.check.resolved')[0]).toMatchObject({ taskId: upstream.id, data: { state: 'queued' } })
  assertions()
})

it('includes everyone involved in one blocker notice and rejects replacing the addressee with a future reviewer', async () => {
  const { h, runtime, id, change, detail, owner, propose, send, events, advance } = await pilot('09:50')
  const settings = runtime.store.settings()
  runtime.store.saveSettings({ ...settings, policy: { ...settings.policy,
    sources: { ...settings.policy.sources, request: { allowed: [{ id: 'local' }] } } } })
  const task = change({ kind: 'task', value: { title: '候选版交付', executionMode: 'agent', ownerId: owner('甲') } }).tasks.at(-1)!
  expect((await h.api('POST', `projects/${id}/tasks/${task.id}/run`, { revision: detail().revision })).status).toBe(200)
  await runtime.idle()
  const ticketId = detail().tasks.find(item => item.id === task.id)!.ticketId!
  await h.runTool(`worker-${ticketId}`, 'orchestrator_report', { state: 'blocked', summary: '已通过规则测试，真机证据待补',
    human_action: '请丙在真机上检查触屏并回传截图。' })
  await runtime.idle()
  const ref = `ticket:${ticketId}`
  propose.mockResolvedValueOnce(suggest(task.id, owner('甲'), ref))
  const path = `projects/${id}/tasks/${task.id}/tracking`
  await h.api('POST', path, { messageId: 'future-reviewer' })
  await runtime.idle()
  expect(send()).toEqual([])
  expect(events('tracking.check.resolved')[0]?.data).toMatchObject({ state: 'skipped', reason: expect.stringContaining('收件人') })

  propose.mockImplementationOnce(async prompt => {
    const candidate = data(prompt).candidates.find((item: { taskId: string }) => item.taskId === task.id)
    expect(candidate).toMatchObject({ questionRef: ref, questionMembers: [{ id: owner('丙'), name: '丙' }],
      evidence: { [ref]: { question: '请丙在真机上检查触屏并回传截图。' },
        [`task:${task.id}`]: { deliveryReview: { status: 'not-requested', reviewerId: null } } } })
    return { suggestions: [{ taskId: task.id, recipientIds: [owner('丙'), owner('甲')], evidenceRefs: [ref, `task:${task.id}`],
      reason: '丙提供实测情况，甲负责候选版本。', question: '丙的真机反馈有更新吗？请甲一起核对版本。' }] }
  })
  await advance('10:00')
  expect(send()).toEqual([{ mentions: ['carol', 'alice'], content: expect.stringContaining('请甲一起核对版本'), url: expect.any(String) }])
  expect(detail().tasks.find(item => item.id === task.id)).toMatchObject({ status: 'in-progress', ownerId: owner('甲') })
})

it('rejects hallucinated references and drops a stale reminder that was waiting for Outbox retry', async () => {
  const { h, runtime, id, task, owner, propose, send, http, events, progressPath, assertions } = await pilot('10:10', false)
  const path = `projects/${id}/tasks/${task.id}/tracking`
  propose.mockResolvedValueOnce(suggest(task.id, owner('丙'), 'invented'))
  await h.api('POST', path, { messageId: 'bad-reference' }); await runtime.idle()
  expect(events('tracking.check.resolved')[0]?.data).toMatchObject({ state: 'skipped', reason: expect.stringContaining('证据范围') })
  expect(send()).toHaveLength(0)

  // New evidence lands while a valid Agent proposal is still being generated.
  const ai = deferred<unknown>()
  propose.mockImplementationOnce(() => ai.promise)
  await h.api('POST', path, { messageId: 'in-flight' })
  await vi.advanceTimersByTimeAsync(0)
  try {
    expect(propose).toHaveBeenCalledTimes(2)
    await h.api('POST', progressPath, { messageId: 'during-analysis', summary: '提前确认 Chrome 版本' })
  } finally { ai.resolve(suggest(task.id, owner('丙'), `task:${task.id}`)) }
  await runtime.idle()
  expect(events('tracking.check.resolved')[0]?.data).toMatchObject({ state: 'skipped', reason: expect.stringContaining('已经变更') })

  // A definite rate limit leaves an auditable pending receipt. Retry must observe subsequent evidence.
  propose.mockResolvedValueOnce(suggest(task.id, owner('丙'), `task:${task.id}`))
  http.mockResolvedValueOnce(Response.json({ code: 'QpsLimit' }, { status: 429 }))
  await h.api('POST', path, { messageId: 'retry' }); await runtime.idle()
  const outcome = events('tracking.check.resolved')[0]?.data as { receiptId: string }
  expect(runtime.store.receipts.get(outcome.receiptId)?.status).toBe('pending')
  expect(runtime.store.receipts.failure(outcome.receiptId)).toContain('HTTP 429')
  const attempts = http.mock.calls.length
  await h.api('POST', progressPath, { messageId: 'before-retry', summary: ready })
  await vi.advanceTimersByTimeAsync(5_010)
  await runtime.pump(); await runtime.idle()
  expect(runtime.store.receipts.get(outcome.receiptId)).toMatchObject({ status: 'dropped', dropped: { reason: 'obsolete' } })
  expect(http).toHaveBeenCalledTimes(attempts)
  assertions()
})

it('sends one scheduled native group mention to the task owner with an expired session and no custom template', async () => {
  const { h, id, task, owner, propose, advance, http, runtime, events } = await pilot('09:55', true, 'card')
  http.mockClear() // The fixture already submitted a different task for review.
  propose.mockResolvedValueOnce(suggest(task.id, owner('丙'), `task:${task.id}`))
  await advance('10:00')
  runtime.projectTracking.recover(); await runtime.idle()
  const sent = http.mock.calls.filter(([url]) => String(url).endsWith('/robot/interactiveCards/send'))
  expect(sent).toHaveLength(1)
  const body = JSON.parse(String(sent[0]![1]?.body))
  expect(body).toMatchObject({ openConversationId: group, cardTemplateId: 'StandardCard', robotCode: 'fixture-robot' })
  expect(JSON.parse(body.sendOptions.atUserListJson)).toEqual([{ userId: 'carol', nickName: '丙' }])
  const card = JSON.parse(body.cardData)
  expect(card.header.title.text).toBe('进展跟进')
  expect(card.contents[0].text).toBe('**' + task.title + '**\n\n' + question)
  expect(card.contents[1].type).toBe('divider')
  expect(card.contents[2].text).toContain('丙')
  expect(card.contents[2].text).toContain('〔任务 ' + task.id.slice(0, 8) + '〕')
  const history = (await h.api('GET', `projects/${id}/history`)).body
  expect(history).toMatchObject({ notifications: expect.arrayContaining([expect.objectContaining({ status: 'sent',
    transport: 'standard-card', mentionStatus: 'requested', origin: expect.objectContaining({ taskId: task.id }) })]) })
  const { receiptId } = events('tracking.check.resolved')[0]!.data as { receiptId: string }
  expect(runtime.store.receipts.get(receiptId)?.providerReceiptId).toBe('group-card-receipt')
})

it('recovers an offline schedule once from the same SQLite state and keeps its original cadence', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'tracking-restart-'))
  const filename = join(directory, 'state.sqlite')
  let now = clock('09:55').getTime()
  let close: (() => Promise<void>) | undefined
  try {
    const run = () => {
      const store = new Store(filename), lifetime = new AbortController()
      const effects = new Effects(store, new HealthBoard(), () => now)
      const events = new ProjectEvents(store, effects)
      const propose = vi.fn(async () => ({ suggestions: [] }))
      const tracking = new ProjectTracking({ store, effects, events, channels: { forNotice: () => undefined, target: () => undefined, audience: (_project, channel) => ({ channel, mentions: [], errors: [] }) },
        lifetime: lifetime.signal, now: () => now,
        planner: () => ({ name: 'test', propose }), channelAllowed: () => false,
        notify: () => { throw new Error('No external transport in recovery test') }, runnable: () => true })
      close = async () => { lifetime.abort(); await effects.drain(); store.close() }
      tracking.recover(); events.recover(); effects.start()
      return { store, tracking, events, effects, propose }
    }
    const first = run()
    const projects = new Projects(first.store)
    const { id } = projects.create(ProjectInput.parse({ name: 'Recovery', tracking: schedule }))
    const populated: ProjectDetail = projects.change(id, ProjectChange.parse({ revision: 0, change: { kind: 'task', value: { title: 'Waiting' } } }))
    expect(populated.tasks).toHaveLength(1)
    await close!()
    now = clock('16:30').getTime()
    const second = run()
    second.tracking.recover()
    await second.effects.idle()
    const due = second.events.list({ projectId: id }).filter(event => event.type === 'tracking.check.due')
    expect(due.map(event => event.occurredAt)).toEqual([clock('16:00').toISOString()])
    expect(second.propose).toHaveBeenCalledOnce()
    expect(second.store.get(KV.projects.trackingClock(id))?.nextAt).toBe(Date.parse('2026-11-20T02:00:00Z'))
  } finally {
    await close?.()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('uses the configured time zone across a weekend DST change and validates local work hours', () => {
  const local = TrackingSchedule.parse({ timeZone: 'America/New_York', times: ['10:00', '10:00'] })
  expect(local.times).toEqual(['10:00'])
  const sunday = Date.parse('2026-11-01T15:00:00Z')
  expect(trackingSlots(local, sunday)).toEqual({ latest: Date.parse('2026-10-30T14:00:00Z'), next: Date.parse('2026-11-02T15:00:00Z') })
  expect(inWorkingHours(local, sunday)).toBe(false)
  expect(TrackingSchedule.safeParse({ timeZone: 'UTC', times: ['23:00'] }).success).toBe(false)
  expect(TrackingSchedule.safeParse({ timeZone: 'invalid/timezone', times: ['10:00'] }).success).toBe(false)
})

it('only reminds members who have yet to report the current workday, then summarizes those reports on Monday', async () => {
  const { h, runtime, task, upstream, owner, projects, id, propose, say, http, events, progressPath } = await pilot('14:00', false)
  const previous = await h.api('POST', progressPath, {
    messageId: 'thursday-report', reportedFor: owner('丙'), summary: '周四已领取测试设备。',
  })
  expect(previous.status).toBe(200)
  vi.setSystemTime(new Date('2026-11-20T16:40:00+08:00'))
  const corrected = await h.api('POST', progressPath, {
    messageId: 'correct-thursday', corrects: previous.body.id, summary: '周四已领取两台测试设备。',
  })
  expect(corrected).toMatchObject({ status: 200, body: { reportedFor: owner('丙') } })

  const project = projects.detail(id)
  const configured = await h.api('POST', `projects/${id}/changes`, { revision: project.revision, change: {
    kind: 'project', value: { name: project.name, tracking: { ...schedule, times: ['16:50'] },
      dailyProgress: { timeZone: 'Asia/Shanghai', morning: '09:15', evening: '17:00' } },
  } })
  expect(configured.status).toBe(200)

  propose.mockImplementation(async prompt => {
    const context = data(prompt)
    if (context.candidates) {
      expect(context.members)
        .not.toContainEqual(expect.objectContaining({ id: owner('丙') }))
      expect(prompt).toContain('移动版试玩链接已更新')
      return { suggestions: [] }
    }
    if (context.previousSteps.length) return done()
    return tool('progress.record', { taskId: upstream.id, summary: '移动版试玩链接已更新。' })
  })
  await say('friday-report', '今天的完成情况，移动版试玩链接已更新。')
  await runtime.idle()
  expect(projects.detail(id).tasks[0]!.progress).toMatchObject([{
    actorId: owner('甲'), summary: '移动版试玩链接已更新。',
  }])

  const messages = () => http.mock.calls.flatMap(([url, init]) => {
    if (String(url).endsWith('/accessToken')) return []
    const payload = JSON.parse(String(init?.body))
    const body = payload.msgParam ? JSON.parse(payload.msgParam) : undefined
    const text = payload.text?.content ?? payload.markdown?.text ?? body?.content ?? body?.text
    return typeof text === 'string' ? [text] : []
  })
  const advanceTo = async (at: string) => {
    await vi.advanceTimersByTimeAsync(Date.parse(at) - Date.now())
    await runtime.idle()
  }
  await advanceTo('2026-11-20T16:50:01+08:00')
  expect(events('tracking.check.resolved')).toHaveLength(1)
  expect(messages().filter(text => text.includes('当日完成情况 ·'))).toHaveLength(0)

  await advanceTo('2026-11-20T17:00:01+08:00')
  const reminders = messages().filter(text => text.includes('当日完成情况 ·'))
  expect(reminders).toHaveLength(1)
  expect(reminders[0]).toContain('2026-11-20')
  expect(reminders[0]).toContain('请 丙 更新今天做了什么')
  expect(reminders[0]).toContain(task.title)
  expect(reminders[0]).not.toContain('请 甲 更新')

  const saved = await h.api('POST', progressPath, {
    messageId: 'friday-from-web', reportedFor: owner('丙'), summary: '周五已完成触屏用例。', blocker: '小屏设备还没借到。',
  })
  expect(saved).toMatchObject({ status: 200, body: { actorId: null, reportedFor: owner('丙'), summary: '周五已完成触屏用例。' } })

  await advanceTo('2026-11-23T09:15:01+08:00')
  expect(events('tracking.daily.digest.due')).toHaveLength(1)
  expect(events('tracking.daily.update.due')).toHaveLength(1)
  const digests = messages().filter(text => text.includes('进展汇总'))
  expect(digests).toHaveLength(1)
  expect(digests[0]).toContain('2026-11-20 进展汇总')
  expect(digests[0]).toContain('移动版试玩链接已更新')
  expect(digests[0]).toContain('丙 · 1 条')
  expect(digests[0]).toContain('周五已完成触屏用例')
  expect(digests[0]).toContain('小屏设备还没借到')
  expect(digests[0]).not.toContain('周四已领取两台测试设备')
})

async function teamPilot() {
  const fixture = await pilot('09:00', false, 'card')
  const { h, change, projects, owner, id, detail } = fixture
  const source = change({ kind: 'project', value: { name: 'Lab', dailyProgress: {
    timeZone: 'Asia/Shanghai', morning: '10:30', evening: '17:30' } } })
  const second = projects.create(ProjectInput.parse({ name: 'GPU-Lab' }))
  const empty = projects.create(ProjectInput.parse({ name: 'Archive test' }))
  const registration = { name: 'Research', sourceId: id, projects: [source, second, empty].map(({ id, revision }) => ({ id, revision })) }
  const preview = await h.api('POST', 'projects/team', { ...registration, mode: 'preview' })
  expect(preview).toMatchObject({ status: 200, body: { memberCount: 2, openTasks: 2 } })
  expect(detail().teamId).toBeUndefined()
  const result = await h.api('POST', 'projects/team', { ...registration, mode: 'apply' })
  expect(result.status).toBe(200)
  const { teamId } = detail()
  expect(teamId).toBeTruthy()
  expect(projects.detail(second.id)).toMatchObject({ teamId, memberIds: detail().memberIds, dingTalkGroup: group,
    dailyProgress: detail().dailyProgress, participantIds: [] })
  const add = (project: string, title: string) => projects.change(project, ProjectChange.parse({
    revision: projects.detail(project).revision, change: { kind: 'task', value: { title, ownerId: owner('甲'), status: 'in-progress' } },
  })).tasks.at(-1)!
  const first = add(id, '显存验证')
  const other = add(second.id, '吞吐测量')
  const receipts = () => h.runtime.store.db.prepare('SELECT value FROM outbox ORDER BY rowid').all()
    .map(row => JSON.parse(String(row.value)))
  return { ...fixture, first, other, second, empty, teamId, receipts }
}

it('sends one team digest and one native mention per person, recording a numbered reply by task ID once', async () => {
  const { runtime, projects, id, teamId, second, first, other, propose, say, advance, receipts, detail, owner } = await teamPilot()
  await advance('10:31')
  const digests = receipts().filter(r => r.channel.address.dailyProgressSlot === 'morning')
  expect(digests).toHaveLength(1)
  expect(digests[0].text).toContain('【Archive test】暂无开放任务')
  expect(digests[0].text).toContain('【GPU-Lab】')
  expect(digests[0].text).toContain('【Lab】')
  await advance('17:31')
  const reminders = receipts().filter(r => r.channel.address.dailyProgressSlot === 'evening')
  expect(reminders).toHaveLength(1)
  const notice = reminders[0]
  expect(notice).toMatchObject({ status: 'sent', mentions: [{ memberId: owner('甲'), userId: 'alice' }] })
  expect(notice.text).toContain('1. 【GPU-Lab】吞吐测量')
  expect(notice.text).toContain('2. 【Lab】显存验证')
  expect(notice.text).not.toContain('试玩版本')
  expect(notice.text).not.toContain('实机试玩')
  expect(notice.channel.address.teamId).toBe(teamId)
  const report = '第二项还在等设备，第一项已跑完十组'
  propose.mockResolvedValue({ intent: 'reports', memberId: '', evidence: '', answer: '', reports: [
    { index: 2, quote: '第二项还在等设备', started: false }, { index: 1, quote: '第一项已跑完十组', started: true },
  ] })
  await say('other-person', report, 'carol', group, notice.text)
  await runtime.idle()
  expect(detail().tasks.find(t => t.id === first.id)?.progress).toBeUndefined()
  await say('progress-batch', report, 'alice', group, notice.text)
  await runtime.idle()
  await say('progress-batch', report, 'alice', group, notice.text)
  await runtime.idle()
  expect(projects.detail(id).tasks.find(t => t.id === first.id)?.progress).toMatchObject([{ summary: '第二项还在等设备' }])
  expect(projects.detail(second.id).tasks.find(t => t.id === other.id)?.progress).toMatchObject([{ summary: '第一项已跑完十组' }])
  expect(receipts().filter(r => r.text.includes('已登记进展\n'))).toHaveLength(1)
})

it('rechecks each queued team item, hides private reports and does not ping one person twice', async () => {
  const { runtime, projects, id, second, owner, first, other, receipts, advance, say } = await teamPilot()
  await advance('17:31')
  const daily = runtime.projectTracking.daily
  const pending = receipts().find(r => r.channel.address.dailyProgressSlot === 'evening')
  projects.recordProgress(id, first.id, { summary: '内部资料不发布' },
    { actorId: owner('甲'), messageId: 'private', source: 'member-api', teamVisible: false })
  expect(daily.refreshText(pending)).toContain('1. 【GPU-Lab】')
  expect(daily.refreshText(pending)).not.toContain('显存验证')
  await say('my-tasks', '我还有哪些任务？')
  await runtime.idle()
  const answer = receipts().at(-1).text
  expect(answer).toContain('显存验证')
  expect(answer).toContain('吞吐测量')
  expect(answer).not.toContain('内部资料')
  projects.recordProgress(second.id, other.id, { summary: '进展已更新' },
    { actorId: null, messageId: 'board', source: 'request' }, owner('甲'))
  expect(daily.obsolete(pending)).toBe(true)
  runtime.projectTracking.recover()
  await runtime.idle()
  expect(receipts().filter(r => r.channel.address.dailyProgressSlot === 'evening')).toHaveLength(1)
})

it('selects a whole project name, keeps overlapping project names distinct and never auto-routes an ambiguous write', async () => {
  const { runtime, projects, id, second, propose, say, receipts, owner } = await teamPilot()
  propose.mockResolvedValue({ ...done('已查到。'), audience: { mode: 'silent', memberIds: [] } })
  await say('targeted', 'GPU-Lab 最近进展如何？')
  await runtime.idle()
  expect(runtime.projectAgent!.runs(second.id).length).toBeGreaterThan(0)
  expect(runtime.projectAgent!.runs(id)).toHaveLength(0)
  await say('unclear', '在 Lab 和 GPU-Lab 增加测试任务')
  await runtime.idle()
  expect(receipts().at(-1).text).toContain('请说明对应的项目')
  expect(projects.detail(second.id).participantIds).toContain(owner('甲'))
})

it('combines afternoon checks by member while keeping project evidence and refreshed questions separate', async () => {
  const { runtime, projects, id, first, other, owner, change, advance, propose, receipts } = await teamPilot()
  change({ kind: 'project', value: { name: 'Lab', tracking: { ...schedule, times: ['10:00', '14:00'] } } })
  propose.mockImplementation(async prompt => {
    const context = data(prompt)
    const taskId = context.project.name === 'Lab' ? first.id : other.id
    return context.candidates.some((c: { taskId: string }) => c.taskId === taskId)
      ? suggest(taskId, owner('甲'), 'task:' + taskId) : { suggestions: [] }
  })
  const checks = () => receipts().filter(r => r.channel.address.teamCheckMember)
  await advance('10:01')
  expect(checks()).toHaveLength(0)
  await advance('14:01')
  expect(checks()).toHaveLength(1)
  const receipt = checks()[0]!
  expect(receipt).toMatchObject({ status: 'sent', mentions: [{ userId: 'alice' }] })
  expect(receipt.text).toContain('【GPU-Lab】')
  expect(receipt.text).toContain('【Lab】')
  projects.recordProgress(id, first.id, { summary: '已测完' }, { actorId: owner('甲'), source: 'dingtalk', messageId: 'new' })
  expect(runtime.projectTracking.refreshText(receipt)).toContain('【GPU-Lab】')
  expect(runtime.projectTracking.refreshText(receipt)).not.toContain('【Lab】')
})

it('requires separate group creation authority, retains participants and rolls back settings without losing task IDs', async () => {
  const { h, runtime, say, projects, teamId, id, second, other, receipts, owner, advance } = await teamPilot()
  const create = '新建项目，叫推理性能验证，邀请丙参与'
  await say('no-role', create)
  await runtime.idle()
  expect(receipts().at(-1).text).toContain('没有群建项权限')
  expect(projects.teamProjects(teamId!)).toHaveLength(3)
  expect((await h.api('PUT', 'projects/team/creator', { teamId, memberId: owner('甲'), enabled: true })).status).toBe(200)
  await say('verified', create)
  await runtime.idle()
  await say('verified', create)
  await runtime.idle()
  const joined = projects.teamProjects(teamId!)
  expect(joined).toHaveLength(4)
  const fourth = joined.find(p => p.name === '推理性能验证')!
  expect(fourth).toMatchObject({ participantIds: [owner('甲'), owner('丙')], dingTalkGroup: group })
  await advance('10:31')
  expect(receipts().filter(r => r.channel.address.dailyProgressSlot === 'morning')).toHaveLength(1)
  const restore = () => h.api('POST', 'projects/team/restore', { teamId, projects: projects.teamProjects(teamId!).map(({ id, revision }) => ({ id, revision })) })
  projects.recordProgress(second.id, other.id, { summary: '任务还在进行' }, { actorId: owner('甲'), source: 'dingtalk', messageId: 'while-shared' })
  expect((await h.api('POST', 'projects/team/restore', { teamId, projects: joined.map(({ id, revision }) => ({ id, revision })) })).status).toBe(409)
  expect((await restore()).body).toEqual({ restored: 4 })
  expect(projects.team(teamId!)).toBeUndefined()
  expect(projects.forDingTalkGroup(group)?.id).toBe(id)
  expect(projects.detail(fourth.id)).toMatchObject({ dingTalkGroup: null, dailyProgress: null })
  expect(projects.detail(second.id)).toMatchObject({ memberIds: [owner('甲')], dingTalkGroup: null, dailyProgress: null,
    tasks: [{ id: other.id, progress: [{ summary: '任务还在进行' }] }] })
  runtime.projectTracking.recover()
  await runtime.idle()
  expect(receipts().filter(r => r.channel.address.dailyProgressSlot === 'morning')).toHaveLength(1)
})

it('does not act on a stale or altered list, a conflicting title or a quote with incorrect numbers', async () => {
  const { runtime, projects, id, second, propose, say, receipts, advance, first, other } = await teamPilot()
  await advance('17:31')
  const notice = receipts().find(r => r.channel.address.dailyProgressSlot === 'evening')
  propose.mockResolvedValue({ intent: 'reports', memberId: '', evidence: '', answer: '', reports: [
    { index: 2, quote: '第一项已跑完十组', started: true }, { index: 1, quote: '第二项还在等设备', started: false },
  ] })
  await say('untrusted-list', '第二项已经测完', 'alice', group, notice.text + '篡改')
  await say('conflict', 'GPU-Lab 第二项已经测完', 'alice', group, notice.text)
  await say('wrong-index', '第一项已跑完十组，第二项还在等设备', 'alice', group, notice.text)
  await runtime.idle()
  expect(receipts().filter(r => r.text.includes('请说明对应的项目'))).toHaveLength(3)
  expect(projects.detail(id).tasks.find(t => t.id === first.id)?.progress).toBeUndefined()
  expect(projects.detail(second.id).tasks.find(t => t.id === other.id)?.progress).toBeUndefined()
})

it('limits a quoted closure to its exact task and leaves the human verification pending', async () => {
  const { runtime, projects, id, second, propose, say, receipts, advance, first, other, task } = await teamPilot()
  await advance('17:31')
  const notice = receipts().find(r => r.channel.address.dailyProgressSlot === 'evening')
  expect(notice).toMatchObject({ transport: 'standard-card', mentionStatus: 'requested' })
  propose.mockResolvedValueOnce(tool('task.request_close', { taskId: task.id }))
    .mockResolvedValueOnce(tool('task.request_close', { taskId: first.id }))
    .mockResolvedValue({ ...done('已提交待验证。'), audience: { mode: 'participants', memberIds: [] } })
  await say('quoted-close', '关闭第二项', 'alice', group, notice.text)
  await runtime.idle()
  const tasks = projects.detail(id).tasks
  expect(tasks.find(t => t.id === task.id)?.status).toBe('todo')
  expect(tasks.find(t => t.id === first.id)).toMatchObject({ status: 'in-review', reviews: [{ status: 'pending' }] })
  expect(projects.detail(second.id).tasks.find(t => t.id === other.id)?.status).toBe('in-progress')
})

it('keeps the rest of a team check available when one project assessment fails', async () => {
  const { change, propose, other, owner, advance, receipts } = await teamPilot()
  change({ kind: 'project', value: { name: 'Lab', tracking: { ...schedule, times: ['14:00'] } } })
  propose.mockImplementation(async prompt => {
    if (data(prompt).project.name === 'Lab') throw new Error('planner unavailable')
    return suggest(other.id, owner('甲'), 'task:' + other.id)
  })
  await advance('14:01')
  const checks = receipts().filter(r => r.channel.address.teamCheckMember)
  expect(checks).toHaveLength(1)
  expect(checks[0].text).toContain('【GPU-Lab】')
  expect(checks[0].text).not.toContain('【Lab】')
})
