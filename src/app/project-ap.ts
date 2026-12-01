import { z } from 'zod'
import { key, type OutboundMessage } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { Effects } from './effects.ts'
import type { ProjectChannels } from './project-channels.ts'
import { isProjectAgent } from './project-member.ts'
import type { ProjectOperation, ProjectToolContext } from './project-tools.ts'
import { ProjectError } from './projects.ts'
import type { Store } from './store.ts'

export const ApIdentifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/)
const filter = z.string().trim().min(1).max(100).regex(/^[^\r\n\0]+$/)
const target = z.strictObject({ cluster: ApIdentifier, groupId: ApIdentifier })
export const ApQuery = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('catalog'), page: z.number().int().min(1).max(1000).optional() }),
  z.strictObject({ action: z.literal('discover'), cluster: ApIdentifier, groupId: ApIdentifier.optional(), name: filter.optional(),
    dataset: filter.optional(), model: filter.optional(), scaffold: filter.optional(),
    createdAfter: z.iso.datetime({ offset: true }).optional(), createdBefore: z.iso.datetime({ offset: true }).optional(),
    offset: z.number().int().min(0).max(100000).optional() }),
  target.extend({ action: z.literal('summary') }),
  z.strictObject({ action: z.literal('compare'), left: target, right: target }),
  target.extend({ action: z.literal('badcases') }),
])
export type ApQuery = z.output<typeof ApQuery>
export interface ApPrincipal { projectId: string; corpId: string; staffId: string }
export interface ApReader {
  allows(principal: ApPrincipal): boolean
  query(principal: ApPrincipal, query: ApQuery, signal: AbortSignal): Promise<string>
}
type Context = Pick<ProjectToolContext, 'projectId' | 'messageId' | 'actorId' | 'channel'>
export type ApAttempt = { context: Context; query: ApQuery; done?: true }

interface Host {
  store: Store
  effects: Effects
  channels: Pick<ProjectChannels, 'authorize'>
  reader?: ApReader
  notify(message: OutboundMessage): void
  signal: AbortSignal
  runnable(): boolean
}

/** AP I/O runs outside project transactions. The sender and group are checked again before a result is shared. */
export class ProjectAp {
  constructor(private readonly host: Host) {
    host.effects.handle('project-ap', (_, id) => this.run(id), { limit: () => host.runnable() ? 2 : 0 })
  }

  operation(): ProjectOperation {
    return {
      name: 'ap.query',
      description: '只读查询 Agent Platform 实验。catalog 查看当前项目可查询集群和评测基准。discover 按集群、组 ID、名称、数据集、模型或脚手架找候选。summary 查状态和分数，compare 比较两组同数据集的已评分同题，badcases 查看评测缺口、运行异常与零分题。组有歧义先列候选，查询完成后回到本会话。',
      schema: ApQuery,
      available: context => !context.event && !!this.principal(context),
      execute: (context, query) => {
        if (context.event || !this.principal(context)) throw new ProjectError(403, '当前成员或会话未获 AP 查询授权。')
        const id = key('project-ap', context.projectId, context.operationId)
        if (!this.host.store.get(KV.projects.apAttempt(id))) {
          const { projectId, messageId, actorId, channel } = context
          this.host.store.set(KV.projects.apAttempt(id), { context: { projectId, messageId, actorId, channel }, query: query as ApQuery })
          this.host.effects.enqueue('project-ap', id, {})
        }
        return { summary: '已提交 AP 只读查询，结果会发回当前会话。', completion: 'effect' }
      },
    }
  }

  obsolete(message: OutboundMessage): boolean {
    const id = message.channel.address.apQueryId
    if (!id) return false
    const attempt = this.host.store.get(KV.projects.apAttempt(id))
    return !attempt || !this.principal(attempt.context)
  }

  private principal(context: Context): ApPrincipal | undefined {
    const { store, reader, channels } = this.host
    if (!reader || !context.actorId || context.channel.source !== 'dingtalk') return
    const project = store.get(KV.projects.project(context.projectId))
    if (!project || project.status === 'archived' || !project.memberIds.includes(context.actorId)) return
    const member = store.get(KV.projects.member(context.actorId))
    const trigger = store.triggers.get(context.messageId)
    const corpId = trigger?.meta.senderCorpId
    if (!member || isProjectAgent(member) || trigger?.source !== 'dingtalk' || !trigger.human ||
      trigger.channel?.thread !== context.channel.thread ||
      trigger.channel?.address.conversationId !== context.channel.address.conversationId ||
      typeof corpId !== 'string' || !member.accounts.some(account =>
        account.provider === 'dingtalk' && account.scope === corpId && account.accountId === trigger.actor.id) ||
      !channels.authorize(project, context.channel, member)) return
    const principal = { projectId: context.projectId, corpId, staffId: trigger.actor.id }
    return reader.allows(principal) ? principal : undefined
  }

  private async run(id: string) {
    const { store, reader, signal, notify } = this.host
    const entry = KV.projects.apAttempt(id)
    const attempt = store.get(entry)
    if (!attempt || attempt.done) return
    const principal = this.principal(attempt.context)
    if (!principal || !reader) { store.set(entry, { ...attempt, done: true }); return }
    let text: string
    try { text = await reader.query(principal, attempt.query, signal) }
    catch (error) {
      signal.throwIfAborted()
      text = error instanceof ProjectError ? error.message : 'AP 查询失败。请核对服务连接和 AP 读取权限。'
    }
    signal.throwIfAborted()
    store.atomic(() => {
      if (this.principal(attempt.context)) {
        const { channel, projectId, messageId } = attempt.context
        notify({ id: key('project-ap-result', id), channel: { ...channel, address: { ...channel.address, apQueryId: id, projectNotice: 'true' } },
          origin: { projectId, runId: key('project-agent', channel.source, messageId) }, kind: 'notice', format: 'text', text })
      }
      store.set(entry, { ...attempt, done: true })
    })
  }
}
