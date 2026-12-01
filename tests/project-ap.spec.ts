import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { DWClient } from 'dingtalk-stream'
import { ApQuery } from '../src/app/project-ap.ts'
import { ProjectInput, Projects } from '../src/app/projects.ts'
import { apCli } from '../src/infra/ap-cli.ts'
import { apBadcases, apComparison, apSummary } from '../src/infra/ap-analytics.ts'
import { DingTalk, dingTalkKind, dingTalkProjectIntake } from '../src/sources/dingtalk.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let host: Host | undefined
afterEach(async () => { await host?.stop(); host = undefined })

it('queues one read for a verified DingTalk sender and blocks other members and the web operator', async () => {
  const input = { action: 'summary', cluster: 'example', groupId: 'group-one' } as const
  const query = vi.fn(async () => 'AP fixture result')
  const prompts: string[] = []
  const propose = async (prompt: string) => {
    prompts.push(prompt)
    // Exercise server-side enforcement even if a planner proposes a hidden tool.
    return { calls: [{ tool: 'ap.query', arguments: JSON.stringify(input) }], reply: '' }
  }
  const h = host = await startRuntime(undefined, undefined, undefined, undefined, undefined, { name: 'Fixture', propose }, undefined, undefined,
    { allows: principal => principal.corpId === 'test-corp' && principal.staffId === '000123', query })
  const projects = new Projects(h.runtime.store)
  const { id } = projects.create(ProjectInput.parse({ name: 'Experiment team', dingTalkGroup: 'test-group' }))
  projects.addDingTalkSender(id, 'test-corp', '000123', 'Alice')
  projects.addDingTalkSender(id, 'test-corp', '000456', 'Bob')
  const send = vi.fn(async () => {})
  const kind = dingTalkKind(send)
  h.runtime.sources.register(kind)
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources, dingtalk: { enabled: true, config: {} } } })

  let receive!: (frame: { headers: { messageId: string }; data: string }) => Promise<void>
  const callback = vi.spyOn(DWClient.prototype, 'registerCallbackListener').mockImplementation(function (this: DWClient, _topic, fn) {
    receive = fn as typeof receive
    return this
  })
  const ack = vi.spyOn(DWClient.prototype, 'socketCallBackResponse').mockImplementation(() => {})
  try {
    const intake = dingTalkProjectIntake(projects, h.runtime.projectPlanning!, 'test-group', h.runtime.projectAgent)
    new DingTalk(h.runtime.context(kind), { clientId: 'test', clientSecret: 'test' }, () => {}, fetch, undefined, undefined, intake)
    const frame = (msgId: string, senderStaffId: string) => ({ headers: { messageId: msgId }, data: JSON.stringify({
      msgId, senderStaffId, senderCorpId: 'test-corp', conversationId: 'test-group', conversationType: '2', isInAtList: true,
      chatbotUserId: 'bot', robotCode: 'robot', msgtype: 'text', text: { content: '查 AP 实验组 group-one' },
      sessionWebhook: 'https://oapi.dingtalk.com/robot/send?fixture', sessionWebhookExpiredTime: Date.now() + 60000,
    }) })
    await receive(frame('allowed', '000123'))
    await receive(frame('allowed', '000123'))
    await h.runtime.idle()
    expect(query).toHaveBeenCalledExactlyOnceWith({ projectId: id, corpId: 'test-corp', staffId: '000123' }, input, expect.any(AbortSignal))
    expect(prompts[0]).toContain('"name":"ap.query"')
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: 'AP fixture result',
      origin: expect.objectContaining({ projectId: id }), channel: expect.objectContaining({ thread: 'dingtalk:test-group' }) }))
    await receive(frame('denied', '000456'))
    await h.runtime.idle()
    expect(prompts[1]).not.toContain('"name":"ap.query"')
    expect(query).toHaveBeenCalledTimes(1)
    const web = await h.api('POST', `projects/${id}/messages`, { text: '从网页查 AP' })
    expect(web.status).toBe(200)
    await h.runtime.idle()
    expect(query).toHaveBeenCalledTimes(1)
    expect(projects.detail(id).tasks).toEqual([])
  } finally { callback.mockRestore(); ack.mockRestore() }
})

it('passes only the configured member key to the read command and sanitizes its response', async () => {
  const root = mkdtempSync(join(tmpdir(), 'project-ap-test-'))
  try {
    const id = '00000000-0000-4000-8000-000000000001'
    const binary = join(root, 'ap')
    const keyFile = join(root, 'member-key')
    const config = join(root, 'config.json')
    writeFileSync(keyFile, 'test-member-key', { mode: 0o600 })
    writeFileSync(binary, `#!/bin/sh
test "$AP_API_KEY" = "test-member-key" || exit 1
test "$AP_BASE_URL" = "https://ap.example.test" || exit 1
test "$1 $2 $3 $4" = "--cluster example group list" || exit 1
test "$9" = "--name=--help" || exit 1
printf '{"groups":[{"group_id":"group-one","name":"test-member-key","dataset":"https://private.invalid","model":"sample","private":"do not show"}]}'
`, { mode: 0o700 })
    writeFileSync(config, JSON.stringify({ binary, baseUrl: 'https://ap.example.test',
      projects: { [id]: { clusters: ['example'], members: [{ corpId: 'corp', staffId: '000123', keyFile }] } } }))
    const reader = apCli(config)!
    const principal = { projectId: id, corpId: 'corp', staffId: '000123' }
    const signal = new AbortController().signal
    const input = ApQuery.parse({ action: 'discover', cluster: 'example', name: '--help' })
    const result = await reader.query(principal, input, signal)
    expect(result).toContain('group-one · [已隐藏] · sample')
    expect(result).not.toMatch(/test-member-key|private/)
    await expect(reader.query({ ...principal, staffId: '00123' }, input, signal)).rejects.toThrow('未获 AP')
    await expect(reader.query(principal, { ...input, cluster: 'other' } as typeof input, signal)).rejects.toThrow('未授权')
    chmodSync(keyFile, 0o644)
    await expect(reader.query(principal, input, signal)).rejects.toThrow('授权文件不可用')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('preserves valid zero scores and compares the intersection of actually scored tasks', () => {
  const stats = { dataset: 'same', scaffold: 'agent', stats: { total: 3, succeeded: 3 } }
  const left = { summary: { total_tasks: 3, scored_tasks: 0, avg_score: 0 }, per_task: [
    { task_id: 'a', scored: 1, trials: 1, avg_score: 1, has_exception: 0 },
    { task_id: 'b', scored: 1, trials: 1, avg_score: 0, has_exception: true },
    { task_id: 'c', scored: 0, trials: 1, avg_score: 0 },
  ] }
  const right = { per_task: [
    { task_id: 'a', scored: 1, trials: 1, avg_score: 0, has_exception: 0 },
    { task_id: 'b', scored: 1, trials: 1, avg_score: 0, has_exception: 0 },
    { task_id: 'c', scored: 1, trials: 1, avg_score: 1 },
  ] }
  expect(apSummary(stats, left).join('\n')).toContain('均分 N/A')
  expect(apSummary(stats, undefined)).toContain('评分数据不可用。')
  const result = apComparison(stats, stats, left, right)
  expect(result.join('\n')).toContain('同题交集 n=2 · 左减右 50.00 个百分点')
  expect(result.join('\n')).toContain('明确无异常的同题 n=1 · 差值 100.00 个百分点')
  expect(apComparison(stats, stats, left, right)).toEqual(result)
  expect(() => apComparison(stats, { ...stats, dataset: 'different' }, left, right)).toThrow('数据集不一致')
  expect(apBadcases(left)).toEqual(['未产分或评分缺口 1 题 · 示例 c', '已产分且有运行或评测异常 1 题 · 示例 b', '明确无异常的零分 0 题'])
  expect(apBadcases(right)[2]).toBe('明确无异常的零分 2 题 · 示例 a；b')
})
