import { beforeEach, expect, it, vi, type Mock } from 'vitest'
import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream'
import { dingTalkNotice } from '../src/sources/dingtalk-notice.ts'
import { DingTalk, dingTalkKind, dingTalkRoute, dingTalkTrigger } from '../src/sources/dingtalk.ts'
import { acknowledgeCard, DingTalkCards, pendingCardReplies, receiptId, remindCardReply, replyToCard, resolveCardReply } from '../src/sources/dingtalk-cards.ts'
import type { SourceContext } from '../src/sources/host.ts'
import type { OutboundMessage, Trigger } from '../src/core/index.ts'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Projects } from '../src/app/projects.ts'
import { Store } from '../src/app/store.ts'
import { Effects } from '../src/app/effects.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { ProjectPlanning } from '../src/app/project-planning.ts'
import { dingTalkProjectIntake, dingTalkProjects } from '../src/sources/dingtalk.ts'

let context: SourceContext, origin: Trigger, cards: DingTalkCards
let http: ReturnType<typeof vi.fn>, notify: Mock<(message: OutboundMessage) => void>
const raw = { msgId: 'incoming', conversationId: 'group', conversationType: '2', isInAtList: true,
  senderStaffId: 'author', senderCorpId: 'corp', robotCode: 'robot', chatbotUserId: 'bot-dingtalk-id', msgtype: 'text', text: { content: '检查 PR' },
  sessionWebhook: 'https://oapi.dingtalk.com/robot/send?example', sessionWebhookExpiredTime: Date.now() + 60000 }
beforeEach(() => {
  const state = new Map(), triggers = new Map<string, Trigger>()
  notify = vi.fn()
  context = { state: { get: (key: string) => state.get(key), set: (key: string, value: unknown) => { state.set(key, value) },
    keys: (family: { prefix: string }) => [...state.keys()].filter(key => key.startsWith(family.prefix)) },
    triggers: { get: (id: string) => triggers.get(id) }, tickets: { get: (id: string) => id === 'ticket' ? { id, origin: { triggerId: origin.id } } : undefined, open: () => [] },
    receive: vi.fn((trigger: Trigger) => {
      if (triggers.has(trigger.id)) return 'duplicate'
      triggers.set(trigger.id, trigger)
      return trigger.meta.projectEnrollment || trigger.meta.projectMeeting || trigger.meta.projectDiscussion ? 'filtered' : 'stored'
    }), config: () => ({}), notify, atomic: (work: () => unknown) => work(),
  } as unknown as SourceContext
  origin = dingTalkTrigger(raw, context)!.trigger
  context.receive(origin)
  http = vi.fn(async () => ({ ok: true, json: async () => ({ outTrackId: 'card' }) }))
  cards = new DingTalkCards(context, 'template.schema', async () => 'access-token', http as typeof fetch)
})
const message = (overrides: Partial<OutboundMessage> = {}): OutboundMessage => ({
  id: 'ack', channel: origin.channel!, text: '正在检查', kind: 'acknowledgement', ticketId: 'ticket', ...overrides,
})
async function receipt() {
  cards.received(origin)
  const pending = notify.mock.calls.at(-1)![0] as OutboundMessage
  await cards.send(pending)
  return pending
}
const requestBody = (call: number) => JSON.parse(http.mock.calls[call]![1].body)
it.each([
  { msgType: 'text', content: { text: ' #012345abcdef 阶段完成。 ' }, text: '#012345abcdef 阶段完成。' },
  { msgType: undefined, content: { text: '已有产出。' }, text: '已有产出。' },
  { msgType: undefined, content: 'opaque', text: undefined },
  { msgType: 'text', content: '42', text: '42' },
  { msgType: 'richText', content: JSON.stringify({ richText: [{ text: '基线已跑通。' }, { type: 'br' },
    { text: '明天复核。' }, { pictureDownloadCode: 'opaque' }] }), text: '基线已跑通。\n明天复核。' },
  { msgType: 'richText', content: { richText: [{ type: 'picture', pictureDownloadCode: 'opaque' }] }, text: undefined },
  { msgType: 'text', content: { unknownMsgType: 'encrypted' }, text: undefined },
  { msgType: 'file', content: { fileName: 'report.pdf' }, text: undefined },
  { msgType: 'chatRecord', content: { text: 'hidden' }, text: undefined },
])('keeps readable member quotes separate from routing ($msgType / $text)', ({ msgType, content, text }) => {
  const parsed = dingTalkTrigger({ ...raw, senderId: 'requester',
    content: JSON.stringify({ isReplyMsg: true, repliedMsg: { msgType, content, senderId: 'other', msgId: 'original' } }) }, context)
  expect(parsed?.trigger.meta.inlineQuote).toEqual(text ? { text, fromCurrentSender: false } : undefined)
  expect(parsed?.trigger.meta.replyToBotText).toBeUndefined()
  expect(parsed?.trigger.meta.ticketReference).toBeUndefined()
})
it('marks a bounded copy of a long quote and leaves unknown authorship unspecified', () => {
  const parsed = dingTalkTrigger({ ...raw, text: { content: '记录', isReplyMsg: true,
    repliedMsg: { msgType: 'text', content: { text: '字'.repeat(9000) } } } }, context)
  expect(parsed?.trigger.meta.inlineQuote).toEqual({ text: '字'.repeat(8000), truncated: true })
})
const standardApi = 'https://api.dingtalk.com/v1.0/im/v1.0/robot/interactiveCards/send'
it('delivers an unthreaded project notice to the group when cards are enabled', async () => {
  const request = vi.fn(async (url: string, _init?: RequestInit) => new Response(JSON.stringify(
    url.endsWith('/accessToken') ? { accessToken: 'token' } : { processQueryKey: 'sent' },
  )))
  const bot = new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch, 'template.schema')
  await bot.send({ id: 'review', kind: 'notice', text: '任务待验收',
    channel: { source: 'dingtalk', thread: 'dingtalk:group', address: { conversationId: 'group' } },
  })
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    'https://api.dingtalk.com/v1.0/oauth2/accessToken',
    standardApi,
  ])
  const body = JSON.parse(String(request.mock.calls[1]![1]?.body))
  expect(body.sendOptions).toEqual({ atAll: false })
  expect(body.cardTemplateId).toBe('StandardCard')
})
const mentionNotice = (address: Record<string, string> = {}): OutboundMessage => ({
  id: 'reminder', kind: 'notice', text: '请更新任务进度',
  channel: { source: 'dingtalk', thread: 'dingtalk:group', address: {
    conversationId: 'group', mentionUserId: 'reviewer', mentionUserName: 'Reviewer', projectRecipientId: 'member', ...address,
  } },
})
const groupApi = 'https://api.dingtalk.com/v1.0/robot/groupMessages/send'
const token = { accessToken: 'token', expireIn: 7200 }

it.each(['expired', 'absent', 'fresh'])('uses proactive native @ independently of a %s session', async state => {
  const route = dingTalkTrigger(raw, context)!.route
  if (state !== 'absent') context.state.set(dingTalkRoute(route.conversationId), { ...route, expires: state === 'fresh' ? Date.now() + 60_000 : 0 })
  const request = vi.fn(async (url: string, _options?: RequestInit) => Response.json(
    url.endsWith('/accessToken') ? token : { processQueryKey: 'accepted' },
  ))
  const bot = new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch,
    'template.schema', undefined, undefined, 'group-api')
  const notice = mentionNotice()
  await expect(bot.send(notice)).resolves.toEqual({ mentionStatus: 'requested', transport: 'application-group-api',
    providerReceiptId: 'accepted', mentionReason: undefined })
  const [url, options] = request.mock.calls[1]!
  expect(url).toBe(groupApi)
  expect(JSON.parse(String(options?.body))).toMatchObject({ openConversationId: 'group', atUserIds: ['reviewer'], msgKey: 'sampleText',
    msgParam: JSON.stringify({ content: '请 Reviewer 查看\n\n请更新任务进度' }) })
  await bot.send(notice)
  expect(request).toHaveBeenCalledTimes(2)
})

it('uses native text for an immediate reply, including when the reply was formatted as Markdown', async () => {
  const route = dingTalkTrigger(raw, context)!.route
  context.state.set(dingTalkRoute(route.conversationId), { ...route, expires: Date.now() + 60_000 })
  const request = vi.fn(async (url: string | URL, _options?: RequestInit) => Response.json(
    String(url).endsWith('/accessToken') ? token : { errcode: 0 },
  ))
  const bot = new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch,
    'template.schema', undefined, undefined, 'group-api')
  const notice = { ...mentionNotice({ triggerId: origin.id }), format: 'markdown' } as const
  await expect(bot.send(notice)).resolves.toMatchObject({ mentionStatus: 'requested', transport: 'session-webhook' })
  const [url, options] = request.mock.calls[1]!
  expect(String(url)).toBe(route.webhook)
  expect(JSON.parse(String(options?.body))).toEqual({ msgtype: 'text', text: { content: '@reviewer 请更新任务进度' },
    at: { atUserIds: ['reviewer'], isAtAll: false } })
})

it.each(['success', 'expired', 'invalid', 'ambiguous', 'timeout', 'limited'])(
  'prefers one native text @ for a proactive card-mode reminder and handles %s safely', async scenario => {
    const route = dingTalkTrigger(raw, context)!.route
    context.state.set(dingTalkRoute('group'), { ...route, expires: Date.now() + 60_000 })
    const request = vi.fn(async (url: string | URL, _init?: RequestInit) => {
      if (String(url).endsWith('/accessToken')) return Response.json(token)
      if (String(url) === standardApi) return Response.json({ processQueryKey: 'fallback' })
      if (scenario === 'timeout') throw new Error('timeout')
      if (scenario === 'expired') return Response.json({}, { status: 410 })
      if (scenario === 'invalid') return Response.json({ errcode: 310000 })
      if (scenario === 'limited') return Response.json({}, { status: 429 })
      if (scenario === 'ambiguous') return Response.json({}, { status: 503 })
      return Response.json({ errcode: 0 })
    })
    const bot = new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch,
      'reply.schema', undefined, undefined, 'card')
    const one = { memberId: 'm1', userId: 'u1', name: '甲' }
    const notice: OutboundMessage = { ...mentionNotice({ projectNotice: 'true' }), format: 'markdown',
      mentions: [one, { memberId: 'm2', userId: 'u2', name: '乙' }, one] }
    if (scenario === 'limited') {
      await expect(bot.send(notice)).rejects.toMatchObject({ status: 429 })
      expect(request).toHaveBeenCalledTimes(2)
      return
    }
    const result = await bot.send(notice)
    expect(await bot.send(notice)).toEqual(result)
    expect(String(request.mock.calls[1]![0])).toBe(route.webhook)
    expect(JSON.parse(String(request.mock.calls[1]![1]?.body))).toEqual({
      msgtype: 'text', text: { content: '@u1 @u2 请更新任务进度' }, at: { atUserIds: ['u1', 'u2'], isAtAll: false },
    })
    if (scenario === 'expired' || scenario === 'invalid') {
      expect(result).toMatchObject({ transport: 'standard-card', mentionStatus: 'requested', providerReceiptId: 'fallback' })
      expect(request).toHaveBeenCalledTimes(3)
      expect(request.mock.calls[2]![0]).toBe(standardApi)
      const body = JSON.parse(String(request.mock.calls[2]![1]?.body))
      expect(JSON.parse(body.sendOptions.atUserListJson)).toEqual([{ userId: 'u1', nickName: '甲' }, { userId: 'u2', nickName: '乙' }])
      expect(JSON.parse(body.cardData).contents[0].text).toBe(notice.text)
    } else {
      expect(request).toHaveBeenCalledTimes(2)
      expect(result).toMatchObject(scenario === 'success'
        ? { transport: 'session-webhook', mentionStatus: 'requested' }
        : { transport: 'session-webhook', mentionStatus: 'unknown', notDelivered: 'deliveryUnknown' })
    }
  })

it.each(['absent', 'near expiry', 'expired'])('uses StandardCard for a proactive mention with a %s session', async state => {
  const route = dingTalkTrigger(raw, context)!.route
  if (state !== 'absent') context.state.set(dingTalkRoute('group'), { ...route, expires: state === 'near expiry' ? Date.now() + 1000 : 0 })
  const request = vi.fn(async (url: string, _init?: RequestInit) => Response.json(
    url.endsWith('/accessToken') ? token : { processQueryKey: 'confirmed' },
  ))
  const bot = new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch,
    undefined, undefined, undefined, 'card')
  await expect(bot.send(mentionNotice())).resolves.toMatchObject({ mentionStatus: 'requested', transport: 'standard-card',
    providerReceiptId: 'confirmed' })
  const [url, options] = request.mock.calls[1]!
  expect(String(url)).toBe(standardApi)
  const body = JSON.parse(String(options?.body))
  expect(body).toMatchObject({ cardTemplateId: 'StandardCard', cardBizId: expect.any(String), openConversationId: 'group',
    robotCode: state === 'absent' ? 'client' : 'robot', pullStrategy: false })
  expect(body.sendOptions).toEqual({ atAll: false, atUserListJson: JSON.stringify([{ userId: 'reviewer', nickName: 'Reviewer' }]) })
  expect(JSON.parse(body.cardData)).toMatchObject({ header: { title: { text: '项目更新' } },
    contents: [{ type: 'markdown', text: '请更新任务进度' }, { type: 'divider' },
      { type: 'markdown', text: expect.stringContaining('Reviewer') }] })
  expect(request).toHaveBeenCalledTimes(2)
})

it('routes a list-only notice to each unique account once, never to the entire group', async () => {
  const request = vi.fn(async (url: string, _init?: RequestInit) => Response.json(
    url.endsWith('/accessToken') ? token : { processQueryKey: 'confirmed' },
  ))
  const bot = new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch)
  const first = { memberId: 'm1', userId: 'u1', name: '小一' }
  const notice = mentionNotice()
  notice.channel.address = { conversationId: 'group', projectNotice: 'true' }
  notice.mentions = [first, { memberId: 'm2', userId: 'u2', name: '小二' }, first]
  await Promise.all([bot.send(notice), bot.send(notice)])
  const calls = request.mock.calls.filter(([url]) => url === standardApi)
  expect(calls).toHaveLength(1)
  const body = JSON.parse(String(calls[0]![1]?.body))
  expect(body.sendOptions.atAll).toBe(false)
  expect(JSON.parse(body.sendOptions.atUserListJson)).toEqual([{ userId: 'u1', nickName: '小一' }, { userId: 'u2', nickName: '小二' }])
  expect(body.cardData).not.toMatch(/u1|u2/)
})

it('switches to proactive @ when DingTalk explicitly rejects a stale session URL', async () => {
  const route = dingTalkTrigger(raw, context)!.route
  context.state.set(dingTalkRoute(route.conversationId), { ...route, expires: Date.now() + 60_000 })
  const request = vi.fn(async (url: string | URL, _options?: RequestInit) => {
    if (String(url).endsWith('/accessToken')) return Response.json(token)
    if (String(url) === route.webhook) return Response.json({}, { status: 410 })
    return Response.json({ processQueryKey: 'accepted' })
  })
  const bot = new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch,
    undefined, undefined, undefined, 'group-api')
  await expect(bot.send(mentionNotice({ triggerId: origin.id }))).resolves.toMatchObject({
    mentionStatus: 'requested', transport: 'application-group-api',
  })
  expect(request.mock.calls.slice(1).map(([url]) => String(url))).toEqual([route.webhook, groupApi])
  expect(JSON.parse(String(request.mock.calls[2]?.[1]?.body)).atUserIds).toEqual(['reviewer'])
})

it('blocks required mentions with no capable transport and names the recipient in an allowed text fallback', async () => {
  const request = vi.fn(async (url: string, _init?: RequestInit) => Response.json(
    url.endsWith('/accessToken') ? token : { processQueryKey: 'sent' },
  ))
  const bot = new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch)
  await expect(bot.send(mentionNotice({ mentionUserName: '' }))).resolves.toEqual({ mentionStatus: 'unavailable', mentionReason: 'transportUnavailable',
    notDelivered: 'mentionUnavailable' })
  expect(request).not.toHaveBeenCalled()
  await expect(bot.send(mentionNotice({ mentionPolicy: 'prefer', mentionUserId: '' })))
    .resolves.toMatchObject({ mentionStatus: 'text', mentionReason: 'accountUnavailable', transport: 'standard-card' })
  const body = JSON.parse(String(request.mock.calls[1]?.[1]?.body))
  expect(body.sendOptions).toEqual({ atAll: false })
  expect(JSON.parse(body.cardData).contents[0].text).toBe('请更新任务进度')
  expect(JSON.parse(body.cardData).contents[2].text).toContain('Reviewer')
  expect(body.cardData).not.toContain('原生 @')
})

it.each(['targeted', 'broadcast', 'unbound'])('falls back to one ordinary Markdown message after a rejected %s card', async mode => {
  const request = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.endsWith('/accessToken')) return Response.json(token)
    if (url === standardApi) return Response.json({ code: 'invalid.card' }, { status: 400 })
    return Response.json({ processQueryKey: 'markdown-accepted' })
  })
  const bot = () => new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch)
  const notice = mentionNotice(mode === 'unbound' ? { mentionPolicy: 'prefer', mentionUserId: '' } : {})
  if (mode === 'broadcast') notice.channel.address = { conversationId: 'group', projectNotice: 'true' }
  notice.title = '进展跟进'
  notice.origin = { projectId: 'project', taskId: '1234abcd-1' }
  notice.text = '「测试任务」进展跟进\n\n- **已完成** 第一轮\n- [查看记录](https://example.org/log)\n\n〔任务 1234abcd〕'
  const result = await bot().send(notice)
  expect(result).toMatchObject({ transport: 'application-group-api', providerReceiptId: 'markdown-accepted' })
  if (mode === 'broadcast') expect(result).not.toHaveProperty('mentionStatus')
  else expect(result).toMatchObject({ mentionStatus: 'text', mentionReason: 'providerRejected' })
  expect(await bot().send(notice)).toEqual(result)
  expect(request.mock.calls.map(([url]) => url).slice(1)).toEqual([standardApi, groupApi])
  const payload = JSON.parse(String(request.mock.calls[2]![1]?.body))
  expect(payload).toMatchObject({ msgKey: 'sampleMarkdown', openConversationId: 'group' })
  expect(payload).not.toHaveProperty('atUserIds')
  const { title, text } = JSON.parse(payload.msgParam)
  expect(title).toBe('进展跟进')
  expect(text).toContain('**测试任务**\n\n- **已完成** 第一轮\n- [查看记录](https://example.org/log)')
  expect(text).toContain('〔任务 1234abcd〕')
  expect(text.includes('Reviewer')).toBe(mode !== 'broadcast')
  expect(text).not.toMatch(/<font|@reviewer|原生 @/)
})

it('does not resend an unconfirmed broadcast or fall back on a failed Markdown receipt', async () => {
  const request = vi.fn(async (url: string) => {
    if (url.endsWith('/accessToken')) return Response.json(token)
    if (url === standardApi) return Response.json({}, { status: 403 })
    return Response.json({}, { status: 503 })
  })
  const bot = new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch)
  const notice = mentionNotice()
  notice.channel.address = { conversationId: 'group', dailyProgressSlot: 'morning' }
  const result = await bot.send(notice)
  expect(result).toEqual({ transport: 'application-group-api', notDelivered: 'deliveryUnknown' })
  expect(await bot.send(notice)).toEqual(result)
  expect(request).toHaveBeenCalledTimes(3)
})

it('does not downgrade an explicitly required mention to an ordinary group post', async () => {
  const request = vi.fn(async (url: string) => url.endsWith('/accessToken') ? Response.json(token)
    : Response.json({}, { status: 400 }))
  const bot = new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch)
  expect(await bot.send(mentionNotice({ explicitMentionMemberId: 'member' }))).toMatchObject({
    transport: 'standard-card', notDelivered: 'mentionUnavailable' })
  expect(request).toHaveBeenCalledTimes(2)
})

it('keeps the exact text of numbered team reminders and escapes directory labels separately', () => {
  const notice = mentionNotice({ teamId: 'team', teamCheckMember: 'member' })
  const text = '团队进展跟进\n1. 【项目一】准备材料 〔任务 1234abcd〕\n2. 【项目二】准备评审 〔任务 4567defa〕'
  const { cardData } = dingTalkNotice(notice, text, 'A</font>[x](https://example.org)')
  expect(cardData.contents[0]).toEqual({ type: 'markdown', id: 'notice', text })
  expect(cardData.contents.at(-1)?.text).not.toContain('A</font>')
  expect(cardData.contents.at(-1)?.text).not.toContain('[x](')
})

it('keeps a long title in the wrapping body once and preserves quoted review references', () => {
  const notice = mentionNotice()
  notice.title = '「实验」· 对比两组不同部署参数下训练吞吐量和显存占用情况'
  const text = '**' + notice.title + '**\n\n**状态：**待验证\n\n〔验收 abc123〕'
  const { cardData } = dingTalkNotice(notice, text)
  expect(cardData.header.title.text).toBe('任务动态')
  expect(cardData.contents).toEqual([{ type: 'markdown', id: 'notice', text }])
})

it.each([
  { response: { processQueryKey: 'card-1' }, status: 200, outcome: 'requested' },
  { response: { code: 'ServiceUnavailable' }, status: 503, outcome: 'unknown' },
  { response: {}, status: 200, outcome: 'unknown' },
  { response: { processQueryKey: ' ' }, status: 200, outcome: 'unknown' },
  { response: { success: false, processQueryKey: 'card-1' }, status: 200, outcome: 'unknown' },
])('checks the StandardCard receipt and never duplicates the send ($outcome)', async ({ response, status, outcome }) => {
  const request = vi.fn(async (url: string) => url.endsWith('/accessToken')
    ? Response.json(token) : Response.json(response, { status }))
  const bot = () => new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch, 'template.schema')
  const notice = mentionNotice({ mentionPolicy: 'prefer' })
  const result = await bot().send(notice)
  expect(result).toMatchObject({ mentionStatus: outcome, transport: 'standard-card' })
  expect(result).not.toHaveProperty('nativeMention')
  expect(request.mock.calls[1]![0]).toBe(standardApi)
  if (outcome === 'requested') expect(result).toMatchObject({ providerReceiptId: 'card-1' })
  else expect(result).toHaveProperty('notDelivered')
  expect(await bot().send(notice)).toEqual(result)
  expect(request).toHaveBeenCalledTimes(2)
})

it('lets the outbox retry a rate-limited StandardCard with the same idempotency key', async () => {
  let limited = true
  const request = vi.fn(async (url: string, _init?: RequestInit) => url.endsWith('/accessToken') ? Response.json(token)
    : limited ? Response.json({}, { status: 429 }) : Response.json({ processQueryKey: 'accepted' }))
  const bot = new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch)
  await expect(bot.send(mentionNotice())).rejects.toMatchObject({ status: 429 })
  limited = false
  await expect(bot.send(mentionNotice())).resolves.toMatchObject({ transport: 'standard-card', mentionStatus: 'requested' })
  const calls = request.mock.calls.filter(([url]) => url === standardApi)
  expect(calls).toHaveLength(2)
  expect(calls[0]![1]?.body).toEqual(calls[1]![1]?.body)
})

it.each([200, 410, 503, 429])('uses the live group session first and handles HTTP %i without duplicate mentions', async status => {
  origin.meta.projectDiscussion = true
  const route = dingTalkTrigger(raw, context)!.route
  context.state.set(dingTalkRoute('group'), { ...route, expires: Date.now() + 60_000 })
  const request = vi.fn(async (url: string | URL, init?: RequestInit) => {
    if (String(url).endsWith('/accessToken')) return Response.json(token)
    if (String(url) === route.webhook) return Response.json({ errcode: 0 }, { status })
    const body = JSON.parse(String(init?.body))
    return Response.json({ success: true, result: { outTrackId: body.outTrackId,
      deliverResults: [{ spaceType: 'IM_GROUP', spaceId: 'group', success: true, carrierId: 'card' }] } })
  })
  const bot = new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch, 'reply.schema')
  const final = { ...mentionNotice({ triggerId: origin.id }), mentions: [
    { memberId: 'member', userId: 'reviewer', name: 'Reviewer' }, { memberId: 'other', userId: 'owner', name: 'Owner' }] }
  if (status === 429) {
    await expect(bot.send(final)).rejects.toMatchObject({ status })
    expect(request).toHaveBeenCalledTimes(2)
    expect(String(request.mock.calls[1]![0])).toBe(route.webhook)
    return
  }
  const result = await bot.send(final)
  expect(await bot.send(final)).toEqual(result)
  await bot.send(message({ id: 'late-ack', ticketId: undefined }))
  expect(notify).not.toHaveBeenCalled()
  expect(String(request.mock.calls[1]![0])).toBe(route.webhook)
  expect(JSON.parse(String(request.mock.calls[1]![1]?.body))).toMatchObject({
    msgtype: 'text', text: { content: '@reviewer @owner 请更新任务进度' }, at: { atUserIds: ['reviewer', 'owner'], isAtAll: false },
  })
  if (status === 410) {
    expect(request).toHaveBeenCalledTimes(3)
    expect(result).toMatchObject({ transport: 'group-mention-card', mentionStatus: 'requested' })
    expect(JSON.parse(String(request.mock.calls[2]![1]?.body))).toMatchObject({
      cardTemplateId: 'reply.schema', imGroupOpenDeliverModel: { atUserIds: { reviewer: 'Reviewer', owner: 'Owner' } },
    })
  } else {
    expect(request).toHaveBeenCalledTimes(2)
    expect(result).toMatchObject(status === 200 ? { transport: 'session-webhook', mentionStatus: 'requested' }
      : { transport: 'session-webhook', notDelivered: 'deliveryUnknown' })
  }
})

it('does not resend an ambiguous card reply through a later session', async () => {
  origin.meta.projectDiscussion = true
  const request = vi.fn(async (url: string) => url.endsWith('/accessToken') ? Response.json(token)
    : Response.json({ code: 'ServiceUnavailable' }, { status: 503 }))
  const bot = new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch, 'reply.schema')
  const final = mentionNotice({ triggerId: origin.id })
  const result = await bot.send(final)
  expect(result).toMatchObject({ transport: 'group-mention-card', notDelivered: 'deliveryUnknown' })
  context.state.set(dingTalkRoute('group'), { ...dingTalkTrigger(raw, context)!.route, expires: Date.now() + 60_000 })
  expect(await bot.send(final)).toEqual(result)
  expect(request).toHaveBeenCalledTimes(2)
})

it.each(['different conversation', 'near expiry', 'wrong host'])('does not send a reply to an unsafe session (%s)', async problem => {
  origin.meta.projectDiscussion = true
  const route = dingTalkTrigger(raw, context)!.route
  context.state.set(dingTalkRoute('group'), { ...route,
    conversationId: problem === 'different conversation' ? 'other' : 'group',
    expires: Date.now() + (problem === 'near expiry' ? 1000 : 60_000),
    webhook: problem === 'wrong host' ? 'https://invalid.example/robot/send' : route.webhook })
  const request = vi.fn(async (url: string | URL) => String(url).endsWith('/accessToken')
    ? Response.json(token) : Response.json({}, { status: 503 }))
  const bot = new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch,
    undefined, undefined, undefined, 'card')
  const result = await bot.send(mentionNotice({ triggerId: origin.id }))
  expect(result).toMatchObject({ transport: 'standard-card', notDelivered: 'deliveryUnknown' })
  expect(request.mock.calls.slice(1).map(([url]) => String(url))).toEqual([standardApi])
})

it('can still mention on a StandardCard if the project template is rejected and the session expired', async () => {
  origin.meta.projectDiscussion = true
  context.state.set(dingTalkRoute('group'), { ...dingTalkTrigger(raw, context)!.route, expires: 0 })
  const templates: string[] = []
  const request = async (url: string, init?: RequestInit) => {
    if (url.endsWith('/accessToken')) return Response.json(token)
    const body = JSON.parse(String(init?.body))
    templates.push(body.cardTemplateId)
    if (body.cardTemplateId === 'reply.schema') {
      expect(body.imGroupOpenDeliverModel.atUserIds).toEqual({ reviewer: 'Reviewer' })
      return Response.json({}, { status: 403 })
    }
    expect(JSON.parse(body.sendOptions.atUserListJson)).toEqual([{ userId: 'reviewer', nickName: 'Reviewer' }])
    return Response.json({ processQueryKey: 'standard' })
  }
  const bot = new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch, 'reply.schema')
  expect(await bot.send(mentionNotice({ triggerId: origin.id }))).toMatchObject({ mentionStatus: 'requested', providerReceiptId: 'standard' })
  expect(templates).toEqual(['reply.schema', 'StandardCard'])
})

it('creates a single completed project card without an audience and leaves worker receipts alone', async () => {
  origin.meta.projectDiscussion = true
  await cards.send(message({ id: 'answer', kind: 'notice', text: '已核对。', ticketId: undefined }))
  expect(notify).not.toHaveBeenCalled()
  expect(requestBody(0).cardData.cardParamMap).toMatchObject({ flowStatus: '3', markdown: '已核对。' })
  expect(requestBody(0).imGroupOpenDeliverModel).not.toHaveProperty('atUserIds')
  await cards.send(message({ id: 'late', ticketId: undefined }))
  expect(http).toHaveBeenCalledOnce()
})

it('closes a previously posted processing card and retries its update without repeating the mention', async () => {
  origin.meta.projectDiscussion = true
  const first = await receipt()
  const updates: { outTrackId: string; cardData: { cardParamMap: { flowStatus: string; markdown: string } } }[] = []
  const request = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/accessToken')) return Response.json(token)
    const body = JSON.parse(String(init?.body))
    if (init?.method === 'PUT') {
      updates.push(body)
      return updates.length === 1 ? Response.json({}, { status: 503 }) : Response.json({ success: true })
    }
    return Response.json({ success: true, result: { outTrackId: body.outTrackId,
      deliverResults: [{ spaceId: 'group', spaceType: 'IM_GROUP', success: true, carrierId: 'result' }] } })
  })
  const bot = new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch, 'template.schema')
  const final = mentionNotice({ triggerId: origin.id, cardId: first.channel.address.cardId! })
  await expect(bot.send(final)).rejects.toMatchObject({ status: 503 })
  expect(await bot.send(final)).toMatchObject({ mentionStatus: 'requested', providerReceiptId: 'result' })
  await bot.send(message({ id: 'late', ticketId: undefined }))
  expect(request.mock.calls.filter(([url]) => url.endsWith('createAndDeliver'))).toHaveLength(1)
  expect(updates).toHaveLength(2)
  expect(updates[1]).toEqual(updates[0])
  expect(updates[1]).toMatchObject({ outTrackId: first.channel.address.cardId, cardData: { cardParamMap: { flowStatus: '3' } } })
  expect(updates[1]!.cardData.cardParamMap.markdown).not.toContain(final.text)
})

it('does not send a second notice after an ambiguous request or process restart', async () => {
  const request = vi.fn(async (url: string) => {
    if (url.endsWith('/accessToken')) return Response.json(token)
    throw new Error('request timed out')
  })
  const bot = () => new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, request as typeof fetch,
    undefined, undefined, undefined, 'group-api')
  const notice = mentionNotice({ mentionPolicy: 'prefer' })
  await expect(bot().send(notice)).resolves.toMatchObject({ mentionStatus: 'unknown', notDelivered: 'deliveryUnknown' })
  await expect(bot().send(notice)).resolves.toMatchObject({ mentionStatus: 'unknown', notDelivered: 'deliveryUnknown' })
  expect(request.mock.calls.map(([url]) => url)).toEqual(['https://api.dingtalk.com/v1.0/oauth2/accessToken', groupApi])
})
it.each([
  { source: 'dingtalk', eventLabel: 'GitHub Main CI', label: 'GitHub Main CI' },
  { source: 'request', eventLabel: undefined, label: 'request' },
])('identifies $label in the pending receipt', async ({ source, eventLabel, label }) => {
  origin.source = source
  if (eventLabel) origin.channel!.address.eventLabel = eventLabel
  const pending = await receipt()
  const text = `已收到 ${label} 消息。`
  expect(pending.text).toBe(text)
  expect(requestBody(0).cardData.cardParamMap).toMatchObject({ flowStatus: '2', markdown: expect.stringContaining(text) })
})
it('queues a durable AI waiting card immediately on intake without registering a private reply callback', async () => {
  const listeners = new Map<string, (frame: any) => Promise<void>>()
  const register = vi.spyOn(DWClient.prototype, 'registerCallbackListener').mockImplementation(function (this: DWClient, topic, listener) {
    listeners.set(topic, listener as any); return this
  })
  const ack = vi.spyOn(DWClient.prototype, 'socketCallBackResponse').mockImplementation(() => {})
  try {
    new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, http as typeof fetch, 'template.schema')
    expect(listeners.size).toBe(1)
    const frame = { data: JSON.stringify({ ...raw, msgId: 'second' }), headers: { messageId: 'delivery' } }
    await listeners.get(TOPIC_ROBOT)!(frame)
    expect(notify).toHaveBeenCalledOnce()
    const pending = notify.mock.calls[0]![0] as OutboundMessage
    expect(pending.text).toBe('已收到 dingtalk 消息。')
    expect(context.triggers.get(pending.channel.address.triggerId!)).toBeDefined()
    expect(ack).toHaveBeenCalledWith('delivery', null)
    expect(http).not.toHaveBeenCalled() // No remote API or model call blocks the Stream receive ACK.
    await listeners.get(TOPIC_ROBOT)!(frame)
    expect(notify).toHaveBeenCalledOnce()
  } finally { register.mockRestore(); ack.mockRestore() }
})
it('plans directly from a member’s minutes and resumes from a clarification through the durable intake', async () => {
  let receive: ((frame: { data: string; headers: { messageId: string } }) => Promise<void>) | undefined
  const register = vi.spyOn(DWClient.prototype, 'registerCallbackListener').mockImplementation(function (this: DWClient, _topic, listener) {
    receive = listener as typeof receive; return this
  })
  const ack = vi.spyOn(DWClient.prototype, 'socketCallBackResponse').mockImplementation(() => {})
  const directory = mkdtempSync(join(tmpdir(), 'dingtalk-project-enrollment-'))
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  const projects = new Projects(store)
  const effects = new Effects(store, new HealthBoard())
  const propose = vi.fn()
  const planning = new ProjectPlanning(store, effects, { name: 'Test planner', propose }, message => { notify(message) },
    new AbortController().signal)
  try {
    const { id } = projects.create({ name: 'Pilot', objective: '', description: '', status: 'planning' })
    new DingTalk(context, { clientId: 'client', clientSecret: 'secret' }, () => {}, http as typeof fetch, undefined, undefined,
      dingTalkProjects('group', id, projects, planning))
    const message = { ...raw, msgId: 'onboarding', senderNick: '林同学' }
    const deliver = (data: typeof message) => receive!({ data: JSON.stringify(data), headers: { messageId: data.msgId } })
    await deliver({ ...message, conversationId: 'another-group' })
    expect(projects.detail(id).members).toEqual([])
    await deliver(message)
    await deliver(message)
    await deliver({ ...message, msgId: 'second-mention' })
    expect(projects.detail(id).members).toEqual([expect.objectContaining({ name: '林同学',
      accounts: [{ provider: 'dingtalk', scope: 'corp', accountId: 'author' }] })])
    expect(projects.detail(id).revision).toBe(1)
    const enrollment = { ...message, msgId: 'enrollment-command', text: { content: '登记项目成员' } }
    await deliver(enrollment)
    await deliver(enrollment)
    expect(notify).toHaveBeenCalledTimes(3)
    expect(notify.mock.calls[0]![0]).toMatchObject({ kind: 'notice', text: '已收到这条请求，正在判断如何处理。' })
    expect(notify.mock.calls[2]![0]).toMatchObject({ kind: 'notice', text: '你已是「Pilot」的项目成员。' })
    const meeting = { ...message, msgId: 'meeting', text: { content: '项目会议纪要\nAgent 实现原型，交付试玩链接，由林同学验收。通过后需要整理测试用例，待确认谁来执行。' } }
    await deliver({ ...meeting, msgId: 'unauthorized-meeting', senderStaffId: 'unknown' })
    expect(effects.pending('project-plan')).toBe(false)
    expect(projects.detail(id).decisions).toEqual([])
    const reviewer = projects.detail(id).members[0]!.id
    const question = '测试用例由谁执行？'
    propose.mockImplementationOnce(async (prompt: string) => {
      expect(prompt).toContain('交付试玩链接')
      return { objective: '', question, tasks: [{ ref: 'new:prototype', title: '实现原型', description: '交付可玩的原型',
        acceptance: '给出试玩链接', assignee: 'agent', memberId: reviewer, dependsOn: null, cancel: false }] }
    })
    await deliver(meeting)
    await deliver(meeting)
    expect(projects.detail(id)).toMatchObject({ tasks: [], tickets: [], decisions: [{ context: meeting.text.content, answeredAt: null }] })
    expect(notify).toHaveBeenCalledTimes(5)
    expect(notify.mock.lastCall?.[0]).toMatchObject({ kind: 'notice', text: '已收到「Pilot」会议纪要，正在把已确认的行动整理到看板。' })
    expect(effects.pending('project-plan')).toBe(true)
    expect(propose).not.toHaveBeenCalled()
    effects.start()
    await effects.idle('project-plan')
    expect(propose).toHaveBeenCalledOnce()
    expect(notify.mock.lastCall?.[0]).toMatchObject({ kind: 'notice', text: expect.stringContaining('新增 实现原型') })
    expect(notify.mock.lastCall?.[0].text).toContain(question)
    const before = projects.detail(id)
    expect(before).toMatchObject({ status: 'planning', tasks: [{ title: '实现原型', ownerId: projects.ensureProjectAgent().id, ticketId: null }], tickets: [] })
    const prototype = before.tasks[0]!

    const reply = { ...message, msgId: 'review-reply', text: { content: '会议反馈：测试用例由 Agent 执行，由林同学验收，至少包含失败场景。' } }
    await deliver({ ...reply, msgId: 'unauthorized-reply', senderStaffId: 'unknown' })
    expect(projects.meetingStatus(id).meeting?.meetingReplies).toEqual([])
    expect(propose).toHaveBeenCalledOnce()
    propose.mockImplementationOnce(async (prompt: string) => {
      expect(prompt).toContain(question)
      expect(prompt).toContain('至少包含失败场景')
      expect(prompt).toContain(prototype.id)
      return { objective: '', question: '', tasks: [{ ref: 'new:cases', title: '整理测试用例', description: '提交用例列表',
        acceptance: '至少包含失败场景', assignee: 'agent', memberId: reviewer, dependsOn: [prototype.id], cancel: false }] }
    })
    await deliver(reply)
    await deliver(reply)
    await effects.idle('project-plan')
    expect(propose).toHaveBeenCalledTimes(2)
    expect(projects.meetingStatus(id).meeting?.meetingReplies).toEqual([expect.objectContaining({ name: '林同学', text: '测试用例由 Agent 执行，由林同学验收，至少包含失败场景。' })])
    expect(notify.mock.lastCall?.[0]).toMatchObject({ kind: 'notice', text: expect.stringContaining('新增 整理测试用例') })
    expect(notify.mock.lastCall?.[0].text).not.toContain(question)
    expect(projects.detail(id)).toMatchObject({ status: 'planning', tasks: [prototype, { title: '整理测试用例',
      ownerId: projects.ensureProjectAgent().id, blockedBy: [prototype.id], status: 'todo', ticketId: null }], tickets: [] })

    await deliver({ ...reply, msgId: 'additional-feedback' })
    await effects.idle('project-plan')
    expect(propose).toHaveBeenCalledTimes(2)
  } finally { await effects.drain(); store.close(); rmSync(directory, { recursive: true, force: true }); register.mockRestore(); ack.mockRestore() }
})
it.each([
  { line: '', repository: null },
  { line: '\nGitHub 仓库：https://github.com/Example/Existing', repository: 'example/existing' },
])('opens a project from its first meeting with optional repository $repository', async ({ line, repository }) => {
  const directory = mkdtempSync(join(tmpdir(), 'project-first-minutes-'))
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  const projects = new Projects(store)
  const effects = new Effects(store, new HealthBoard())
  const author = projects.registerDingTalkSender('corp', 'author', '提交人').member
  const reviewer = projects.registerDingTalkSender('corp', 'reviewer', '验收人').member
  projects.registerDingTalkSender('corp', 'other', '未参与')
  const propose = vi.fn(async (prompt: string) => {
    expect(prompt).toContain(reviewer.id)
    return { objective: '提交首版边界', question: '', tasks: [{ ref: 'new:scope', title: '整理首版边界', description: '提交清单',
      acceptance: '列出本期范围', assignee: 'agent', memberId: reviewer.id, dependsOn: null, cancel: false }] }
  })
  const planning = new ProjectPlanning(store, effects, { name: 'Test planner', propose }, notify, new AbortController().signal)
  const intake = dingTalkProjectIntake(projects, planning, 'group')
  const trigger = (id: string, text: string, senderStaffId = 'author') => dingTalkTrigger({ ...raw, msgId: id, senderStaffId,
    text: { content: text } }, context)!.trigger
  try {
    expect(intake.forConversation!('other-group')).toBeUndefined()
    const first = intake.forConversation!('group')!
    const minutes = trigger('first', `项目会议纪要\n项目名称：样例项目${line}\nAgent 提交范围清单，由验收人验收。`)
    first.onMeeting!(trigger('missing', '项目会议纪要\n还在讨论方向'))
    first.onMeeting!(trigger('unknown', minutes.text, 'unknown'))
    expect(projects.list()).toEqual([])
    expect(first.onMeeting!(minutes)).toContain('当前待开工')
    expect(projects.list()).toHaveLength(1)
    intake.forConversation!('group')!.onMeeting!(minutes)
    expect(projects.list()).toHaveLength(1)
    effects.start()
    await effects.idle('project-plan')
    expect(propose).toHaveBeenCalledOnce()
    const [project] = projects.list()
    const detail = projects.detail(project!.id)
    expect(detail).toMatchObject({ name: '样例项目', repository, status: 'planning', autoAdvance: false,
      dingTalkGroup: 'group', tickets: [], decisions: [{ initialMeeting: true }],
      tasks: [{ title: '整理首版边界', ownerId: projects.ensureProjectAgent().id, ticketId: null, issueUrl: null }] })
    expect(new Set(detail.memberIds)).toEqual(new Set([author.id, projects.ensureProjectAgent().id]))
  } finally { await effects.drain(); store.close(); rmSync(directory, { recursive: true, force: true }) }
})
it('keeps the source receipt and appends confirmation and result, retaining the spinner until the final reply', async () => {
  await receipt()
  expect(requestBody(0)).toMatchObject({ cardTemplateId: 'template.schema',
    openSpaceId: 'dtv1.card//IM_GROUP.group', cardData: { cardParamMap: {
      flowStatus: '2', status: '输出中', markdown: '已收到 dingtalk 消息。' } } })
  await cards.send(message())
  expect(http.mock.calls[1]![1].method).toBe('PUT')
  expect(requestBody(1)).toMatchObject({ outTrackId: receiptId(origin.id), cardData: { cardParamMap: {
    flowStatus: '2', status: '输出中', markdown: '#ticket\n\n已收到 dingtalk 消息。\n\n---\n\n正在检查' } } })
  await cards.send(message({ id: 'result', kind: 'reply', text: '检查完成' }))
  expect(http.mock.calls[2]![1].method).toBe('PUT')
  expect(requestBody(2).outTrackId).toBe(receiptId(origin.id))
  expect(requestBody(2).cardData.cardParamMap).toMatchObject({
    flowStatus: '3', status: '完成', markdown: '#ticket\n\n已收到 dingtalk 消息。\n\n---\n\n正在检查\n\n---\n\n检查完成' })
})
it('completes a direct answer without creating a worker or leaving the card writing', async () => {
  await receipt()
  await expect(cards.send(message({ id: 'early-answer', kind: 'reply', ticketId: undefined })))
    .rejects.toThrow('Send the initial card confirmation')
  await cards.send(message({ ticketId: undefined }))
  await cards.send(message({ id: 'answer', kind: 'reply', ticketId: undefined, text: '直接回答' }))
  expect(requestBody(2)).toMatchObject({ outTrackId: receiptId(origin.id), cardData: { cardParamMap: {
    flowStatus: '3', status: '完成', markdown: '已收到 dingtalk 消息。\n\n---\n\n正在检查\n\n---\n\n直接回答',
  } } })
})
it('retains appended feedback across transport restarts and retries without duplicates or status regression', async () => {
  await receipt()
  await cards.send(message())
  cards = new DingTalkCards(context, 'template.schema', async () => 'access-token', http as typeof fetch)
  http.mockResolvedValueOnce({ ok: false, status: 503 })
  const result = message({ id: 'result', kind: 'reply', text: '检查完成' })
  await expect(cards.send(result)).rejects.toThrow('HTTP 503')
  await cards.send(result)
  await cards.send(message())
  for (const call of [2, 3, 4]) {
    expect(requestBody(call).outTrackId).toBe(receiptId(origin.id))
    expect(requestBody(call).cardData.cardParamMap).toMatchObject({ flowStatus: '3',
      markdown: '#ticket\n\n已收到 dingtalk 消息。\n\n---\n\n正在检查\n\n---\n\n检查完成' })
  }
})
it('uses a new event card for a quoted followup and preserves the original event on task handoff', async () => {
  await receipt()
  await cards.send(message())
  const followup = { ...origin, id: 'followup', channel: { ...origin.channel!, address: { ...origin.channel!.address, triggerId: 'followup' } } }
  context.receive(followup)
  cards.received(followup)
  const pending = notify.mock.calls.at(-1)![0] as OutboundMessage
  await cards.send(pending)
  // An idle worker starts a new round; confirm the new card before its final reply.
  cards.delivery('ticket', 'followup-delivery', 'followup')
  await cards.send(message({ id: 'followup-ack', channel: followup.channel, text: '继续检查' }))
  await cards.send(message({ id: 'followup-result', kind: 'reply', channel: followup.channel, text: '追问结果' }))
  expect(requestBody(4)).toMatchObject({ outTrackId: receiptId('followup'), cardData: { cardParamMap: {
    flowStatus: '3', markdown: '#ticket\n\n已收到 dingtalk 消息。\n\n---\n\n继续检查\n\n---\n\n追问结果' } } })
  await cards.send(message({ id: 'other-ack', ticketId: 'other' }))
  await cards.send(message({ id: 'other-ticket', kind: 'reply', ticketId: 'other', text: '其他任务' }))
  expect(requestBody(6).outTrackId).not.toBe(receiptId('followup'))
  expect(requestBody(6).outTrackId).toBe(receiptId(origin.id))
})

it('reuses the acceptance confirmation on first delivery even without an intake receipt', async () => {
  // Reproduces the former fallback-send path: acknowledgement precedes any receipt binding.
  await cards.send(message())
  const binding = cards.delivery('ticket', 'assignment:ticket', origin.id)
  expect(binding).toEqual({ card_id: receiptId(origin.id), ticket_id: 'ticket', trigger_id: origin.id })
  expect(acknowledgeCard(context, binding!.card_id, 'do not duplicate', 'ticket')).toBe('ack')
  await cards.send(message({ id: 'done', kind: 'reply', text: '完成', channel: resolveCardReply(context, binding!.card_id, 'ticket').channel }))
  expect(http.mock.calls.map(call => call[1].method)).toEqual(['POST', 'PUT'])
  expect(requestBody(1).outTrackId).toBe(requestBody(0).outTrackId)
})

it('keeps one event card across deliveries, task splits, restarts and retries', async () => {
  context.triggers.targets = () => ['ticket']
  await receipt()
  await cards.send(message())
  const first = cards.delivery('ticket', 'first', origin.id)!
  const next = cards.delivery('other', 'handoff', origin.id)!
  expect(next.card_id).toBe(first.card_id)
  expect(resolveCardReply(context, next.card_id, 'other').channel.address.cardId).toBe(first.card_id)
  expect(pendingCardReplies(context, 'other')).toHaveLength(1)
  cards = new DingTalkCards(context, 'template.schema', async () => 'access-token', http as typeof fetch)
  expect(cards.delivery('other', 'handoff', origin.id)).toEqual(next)
  replyToCard(context, next.card_id, '交接后完成', 'other')
  await cards.send(notify.mock.calls.at(-1)![0])
  expect(http.mock.calls.filter(call => call[1].method === 'POST')).toHaveLength(1)
  expect(requestBody(http.mock.calls.length - 1).cardData.cardParamMap.markdown).toContain('交接后完成')
})

it('routes interleaved inputs and late reports by their input binding instead of worker history', async () => {
  const first = cards.delivery('ticket', 'first', origin.id)!
  acknowledgeCard(context, first.card_id, '处理旧消息', 'ticket')
  await cards.send(notify.mock.calls.at(-1)![0])
  const followup = { ...origin, id: 'new-event', channel: { ...origin.channel!, address: { ...origin.channel!.address, triggerId: 'new-event' } } }
  context.receive(followup)
  const second = cards.delivery('ticket', 'second', followup.id)!
  expect(second.card_id).not.toBe(first.card_id)
  acknowledgeCard(context, second.card_id, '处理新消息', 'ticket')
  await cards.send(notify.mock.calls.at(-1)![0])
  replyToCard(context, first.card_id, '旧消息结果', 'ticket')
  await cards.send(notify.mock.calls.at(-1)![0])
  expect(requestBody(2).outTrackId).toBe(first.card_id)
  expect(requestBody(2).cardData.cardParamMap.markdown).not.toContain('新消息')
  replyToCard(context, second.card_id, '新消息结果', 'ticket')
  await cards.send(notify.mock.calls.at(-1)![0])
  expect(requestBody(3).outTrackId).toBe(second.card_id)
  expect(requestBody(3).cardData.cardParamMap.markdown).not.toContain('旧消息')
  expect(cards.delivery('ticket', 'first', origin.id)).toEqual(first)
  expect(pendingCardReplies(context, 'ticket')).toHaveLength(0)
})
it('puts the task reference in the native quote summary and body without unsupported client API actions', async () => {
  await receipt()
  expect(requestBody(0).cardData.cardParamMap.markdown).toBe('已收到 dingtalk 消息。')
  await cards.send(message())
  const data = requestBody(1).cardData.cardParamMap
  expect(data.title).toBe('#ticket Super agent')
  expect(data.markdown).toBe('#ticket\n\n已收到 dingtalk 消息。\n\n---\n\n正在检查')
  expect(data.replyHint).toBe('---\n\n引用此卡片以回复消息。')
  expect(requestBody(0).callbackType).toBeUndefined()
  expect(http.mock.calls.every(call => call[0].startsWith('https://api.dingtalk.com/v1.0/card/instances'))).toBe(true)
})
it('exports a complete AI template with sibling states and nonstreaming feedback bound to the transport fields', () => {
  const read = (name: string) => JSON.parse(readFileSync(new URL(`../cards/${name}`, import.meta.url), 'utf8'))
  const schema = read('dingtalk-superagent.editor.json')
  expect(JSON.parse(read('dingtalk-superagent.json').editorData)).toEqual(schema)
  expect(schema.extension).toMatchObject({ extendType: 'AI', aiStatusList: [2, 3] })
  const root = schema.schema.componentsTree[0]
  expect(root.props.summaryContent.variable).toBe('title')
  expect(root.props.enablePending).toBe(false)
  expect(root.children.map((node: any) => node.props.status)).toEqual([2, 3])
  const writing = root.children[0].children[0]
  expect(writing.componentName).toBe('AICardContent')
  expect(writing.children[0]).toMatchObject({ componentName: 'MarkdownBlock',
    props: { isStreaming: false, content: { type: 'variableValue', variable: 'markdown' } } })
  const feedback = root.children[1].children[0].children
  expect(feedback[0]).toMatchObject({ componentName: 'MarkdownBlock', props: { isStreaming: false, content: { variable: 'markdown' } } })
  expect(writing.children.find((node: any) => node.componentName === 'AIPending').props.pendingTip)
    .toEqual({ type: 'dynamicString', content: '处理中…', i18n: false })
  expect(feedback.some((node: any) => node.componentName === 'AIPending')).toBe(false)
  const visit = (node: any) => {
    expect(node.componentName).not.toBe('SingleButton')
    if (node !== root) expect(node.children?.some((child: any) => child.componentName === 'AICardStatusContainer') ?? false).toBe(false)
    node.children?.forEach(visit)
  }
  visit(root)
})
it('uses a stable card ID on retry and never lets a delayed placeholder overwrite feedback', async () => {
  const pending = await receipt()
  http.mockResolvedValueOnce({ ok: false, status: 503 })
  await expect(cards.send(message())).rejects.toThrow('HTTP 503')
  await cards.send(message())
  expect(requestBody(1).outTrackId).toBe(requestBody(2).outTrackId)
  const before = http.mock.calls.length
  await cards.send(pending)
  expect(http).toHaveBeenCalledTimes(before)
})

it.each(['projectDiscussion', 'projectMeeting', 'projectEnrollment'])('lets the project own %s cards and ignores late progress after the outcome', async flag => {
  origin.meta[flag] = true
  const first = await receipt()
  const cardId = first.channel.address.cardId!
  expect(pendingCardReplies(context)).toEqual([])
  expect(remindCardReply(context, cardId)).toBe(false)
  expect(() => resolveCardReply(context, cardId)).toThrow('handled by the project')
  expect(() => acknowledgeCard(context, cardId, '补答')).toThrow('no open delivery binding')

  await cards.send(message({ id: 'project-processing', ticketId: undefined, text: '正在处理日程' }))
  expect(requestBody(1).cardData.cardParamMap.flowStatus).toBe('2')
  expect(() => replyToCard(context, cardId, '会议未创建')).toThrow('no current delivery binding')
  const final = message({ id: 'project-outcome', ticketId: undefined, kind: 'notice', text: '已核验日程结果' })
  await cards.send(final)
  await cards.send(message({ id: 'late-project-progress', ticketId: undefined, text: '正在处理日程，请等待' }))
  expect(http).toHaveBeenCalledTimes(3)
  // Replaying a final delivery does not append it again and is safe if the prior delivery did not reach DingTalk.
  await cards.send(final)
  const card = requestBody(3).cardData.cardParamMap
  expect(card.flowStatus).toBe('3')
  expect(card.markdown.match(/已核验日程结果/g)).toHaveLength(1)
  expect(card.markdown).not.toMatch(/未创建|请等待/)
})
