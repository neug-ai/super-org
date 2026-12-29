import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { key, type ChannelRef, type OutboundMessage } from '../core/index.ts'
import type { ProjectEvent, ProjectEventDefinition } from '../sources/project-events.ts'
import { currentReview, reviewReference, type DeliveryEvidence, type ReviewOutcome } from './project-deliveries.ts'
import { announce } from './project-notifications.ts'
import type { ProjectChannels } from './project-channels.ts'
import { ProjectError, Projects, type ProjectTask } from './projects.ts'
import type { ProjectEvents } from './project-events.ts'
import type { Store } from './store.ts'
import { mergedDelivery } from './repository-delivery.ts'
import { repositoryFactKey } from './repository-delivery.ts'
import { isProjectAgent } from './project-member.ts'

const id = z.string().min(1).max(300)
const Context = z.strictObject({ projectId: id, actorId: id.nullable(), operationId: id,
  replyOwner: z.enum(['agent', 'event']).optional(),
  channel: z.strictObject({ source: id, thread: id, address: z.record(z.string(), z.string()) }) })
export type ReviewContext = z.output<typeof Context>
export const ReviewEvidence = z.strictObject({ summary: z.string().trim().min(1).max(12000),
  links: z.array(z.url({ protocol: /^https?$/ })).max(20).default([]) })
const Evidence = ReviewEvidence.extend({ ticketId: id.optional(), reportAt: z.iso.datetime().optional() })
const Request = z.strictObject({ context: Context, evidence: Evidence, basis: z.string(), silent: z.boolean().default(false),
  // Older queued events can still carry this field; the new handler records their delivery inline as well.
  linkedTask: z.literal(true).optional() })
export const ReviewInput = z.strictObject({ outcome: z.enum(['accepted', 'rejected', 'feedback']), reason: z.string().trim().min(1).max(8000),
  reviewerName: z.string().trim().min(1).max(200).optional(), links: ReviewEvidence.shape.links.optional() })
const Decision = ReviewInput.omit({ outcome: true }).extend({ context: Context, reviewId: id })
export const TaskDelivery = ReviewEvidence.extend({ outcome: z.enum(['accepted', 'rejected']).optional() })
function definition(type: string, description: string, schema: z.ZodType): ProjectEventDefinition {
  return { type, category: 'reviews', description, schema, defaults: { enabled: true }, documentation: 'docs/events/delivery.zh-CN.md' }
}
export const reviewRequested = definition('review.requested', '记录本版交付和验证条件，并通知任务负责人安排验证。', Request)
export const reviewAccepted = definition('review.accepted', '记录人工通过结论和依据，并完成原任务。', Decision)
export const reviewRejected = definition('review.rejected', '记录人工退回结论和原因，原任务返回进行中。', Decision)
export const reviewFeedback = definition('review.feedback', '把反馈附到当前交付版本，保持任务待验证。', Decision)
const reviewEvents = { accepted: reviewAccepted, rejected: reviewRejected, feedback: reviewFeedback }
const basis = (task: ProjectTask) => createHash('sha256').update(JSON.stringify([task.deliveryVersion, task.title, task.description,
  task.acceptance, task.ownerId, task.executionMode, task.blockedBy, task.status, task.ticketId, task.executionStartedAt])).digest('hex')
interface Host { store: Store; channels: ProjectChannels; events: ProjectEvents; notify(message: OutboundMessage): void }

/** Provides a shared, durable review entry for worker deliveries, human submissions, the board and Agent tools. */
export class ProjectReviews {
  private readonly projects: Projects
  constructor(private readonly host: Host) {
    this.projects = new Projects(host.store)
    host.events.register('review', [reviewRequested, reviewAccepted, reviewRejected, reviewFeedback])
    host.events.handle(reviewRequested.type, event => this.apply(event, () => this.requested(event)))
    for (const outcome of ['accepted', 'rejected', 'feedback'] as const) {
      const definition = reviewEvents[outcome]
      host.events.handle(definition.type, event => this.apply(event, () => this.decided(event, outcome)))
    }
  }

  reference(projectId: string, quoted: string): string | undefined {
    const matches = this.projects.detail(projectId).tasks.flatMap(task => task.reviews ?? []).filter(review => quoted.includes(reviewReference(review)))
    if (matches.length > 1) throw new ProjectError(409, '引用中有多次验收，请明确这次要处理哪一项。')
    return matches[0]?.id
  }

  submit(context: ReviewContext, taskId: string, evidence: DeliveryEvidence, silent = false) {
    context = Context.strip().parse(context)
    const { task } = this.authorize(context, taskId)
    const data = { evidence: Evidence.parse(evidence), silent }
    const replay = this.replay(reviewRequested, context, taskId, data)
    if (replay) return replay
    if (context.channel.source !== 'execution' && task.executionMode === 'agent')
      throw new ProjectError(409, 'Agent 任务使用当前工单的成功交付报告发起验收。')
    return this.publish(reviewRequested, context, taskId, { ...data, basis: basis(task) })
  }

  deliver(context: ReviewContext, taskId: string, input: z.input<typeof TaskDelivery>, quotedReviewId?: string, silent = false) {
    context = Context.strip().parse(context)
    const { task } = this.authorize(context, taskId)
    const { outcome, summary, links } = TaskDelivery.parse(input)
    if (task.reviewOf) {
      if (!outcome) throw new ProjectError(400, '请说明当前交付通过验收还是需要修改。')
      return this.decide(context, task.reviewOf.taskId, task.reviewOf.reviewId, outcome, summary, quotedReviewId, links)
    }
    if (outcome) throw new ProjectError(400, '请在原任务的待验证交付版本上记录结论。')
    if (task.executionMode === undefined && context.actorId !== null && task.ownerId !== context.actorId)
      throw new ProjectError(403, '请由任务负责人提交结果。')
    return this.submit(context, taskId, { summary, links }, silent)
  }

  /** A human can ask the team to review the existing work without submitting a result on the owner's behalf. */
  requestClosure(context: ReviewContext, taskId: string, text: string, quotedReviewId?: string, silent = false) {
    context = Context.strip().parse(context)
    const { project, task } = this.authorize(context, taskId)
    const actor = project.members.find(member => member.id === context.actorId)
    if (context.channel.source === 'execution' || isProjectAgent(actor) || !text.trim())
      throw new ProjectError(403, '请由人工项目成员在当前消息中明确提出关闭请求。')
    const review = currentReview(task)
    if (quotedReviewId && (quotedReviewId !== review?.id || review.status !== 'pending'))
      throw new ProjectError(409, '引用的验收与当前任务版本不符，请核对后再申请关闭。')
    if (review?.status === 'pending') return { status: 'in-review', reviewId: review.id }
    if (task.reviewOf || !['todo', 'in-progress'].includes(task.status))
      throw new ProjectError(409, '只能为待办或进行中的原任务申请关闭。')
    const progress = task.progress?.at(-1)
    const request = `${actor?.name ?? '本机管理者'}申请关闭任务，待人工核验。`
    // The personal transcript stays private. Include only the existing board facts.
    const summary = [context.channel.address.personalOperation ? request : request + '原文：' + text.trim().slice(0, 8000),
      progress && `最近登记的进展：${progress.summary.slice(0, 3000)}`].filter(Boolean).join('\n')
    // The originating group gets the review reference and owner mention on the Agent's final reply.
    return this.submit(context, taskId, { summary, links: [] }, silent || this.host.channels.matches(project, context.channel))
  }

  decide(context: ReviewContext, taskId: string, reviewId: string, outcome: ReviewOutcome, reason: string,
    quotedReviewId?: string, links?: string[], reviewerName?: string) {
    context = Context.strip().parse(context)
    if (context.channel.source === 'execution') throw new ProjectError(403, '工单执行不能替代人工验收。')
    const { project, task } = this.authorize(context, taskId)
    const definition = reviewEvents[outcome]
    const data = { reviewId, reason: Decision.shape.reason.parse(reason), ...(links?.length && { links }),
      ...(reviewerName !== undefined && { reviewerName: Decision.shape.reviewerName.parse(reviewerName) }) }
    const replay = this.replay(definition, context, taskId, data)
    if (replay) return replay
    if (quotedReviewId && quotedReviewId !== reviewId) throw new ProjectError(409, '只能处理本条消息引用的验收，不能自动换成本版。')
    const review = currentReview(task)
    if (!review || task.status !== 'in-review' || review.id !== reviewId || review.status !== 'pending')
      throw new ProjectError(409, '引用的验收已结束或交付已更新，请查看当前交付。')
    this.projects.checkReviewActor(project, task, review, context.actorId, outcome, data.reviewerName)
    return this.publish(definition, context, taskId, data)
  }

  recover(): void {
    for (const project of this.projects.list()) {
      if (project.status === 'archived') continue
      for (const task of this.projects.detail(project.id).tasks) {
        if (task.status !== 'in-review' || task.reviews?.length) continue
        const ticket = this.projects.detail(project.id).tickets.find(item => item.id === task.ticketId)
        // Historical review state is preserved without claiming missing evidence or sending a bulk reminder.
        this.publish(reviewRequested, { projectId: project.id, actorId: null, operationId: key('legacy-review', task.id),
          channel: { source: 'request', thread: project.id, address: { projectId: project.id } } }, task.id,
          { evidence: { summary: ticket?.summary || '历史待验收任务未保存交付摘要，请核对原任务记录。', links: ticket?.pullUrls ?? [] }, basis: basis(task), silent: true })
      }
    }
  }

  private authorize(context: ReviewContext, taskId: string) {
    const project = this.projects.detail(context.projectId)
    if (project.status === 'archived') throw new ProjectError(409, '项目已归档。')
    if (context.actorId === null) {
      if (!['request', 'execution'].includes(context.channel.source)) throw new ProjectError(403, '缺少有效的成员身份。')
    } else if (!project.memberIds.includes(context.actorId)) throw new ProjectError(403, '请先登记为这个项目的成员。')
    if (context.actorId && !['request', 'execution'].includes(context.channel.source)) {
      if (!this.host.channels.matches(project, context.channel))
        throw new ProjectError(403, '这条验收消息来自另一个项目群。')
      const member = project.members.find(item => item.id === context.actorId)!
      if (!this.host.channels.authorize(project, context.channel, member))
        throw new ProjectError(403, '这条验收消息的项目群或成员身份无效。')
    }
    const task = project.tasks.find(item => item.id === taskId)
    if (!task) throw new ProjectError(404, '任务不属于当前项目。')
    return { project, task }
  }

  private publish(definition: ProjectEventDefinition, context: ReviewContext, taskId: string, data: object) {
    const event = this.host.events.publisher('review').publish({ id: key(definition.type, context.operationId), type: definition.type,
      projectId: context.projectId, taskId, causeId: context.operationId, data: { context, ...data } })
    return this.receipt(event)
  }

  private receipt(event: ProjectEvent) {
    const enabled = this.host.events.settings('review', event.type).enabled
    return { eventId: event.id, status: event.status !== 'pending' ? event.status : enabled ? 'queued' : 'disabled' }
  }

  private replay(definition: ProjectEventDefinition, context: ReviewContext, taskId: string, data: object) {
    const event = this.host.events.get('review', key(definition.type, context.operationId))
    if (!event) return
    const saved = event.data as Record<string, unknown>
    if (event.projectId !== context.projectId || event.taskId !== taskId || !isDeepStrictEqual(saved.context, context) ||
      Object.entries(data).some(([name, value]) => !isDeepStrictEqual(saved[name], value)))
      throw new ProjectError(409, '这次操作 ID 已用于其他内容，请刷新后重新操作。')
    return this.receipt(event)
  }

  private requested(event: ProjectEvent) {
    const { context, evidence, basis: expected, silent } = Request.parse(event.data)
    const { project, task } = this.authorize(context, event.taskId!)
    if (basis(task) !== expected) throw new ProjectError(409, '提交后任务或交付已变化，请基于当前内容重新提交验收。')
    const merged = mergedDelivery(this.host.store, project, task)
    if (task.deliveryMode === 'pull-request' && !merged)
      throw new ProjectError(409, '当前代码交付尚无匹配仓库、版本和目标分支的合并证据。')
    if (context.channel.source === 'execution') {
      const ticket = evidence.ticketId && this.host.store.tickets.get(evidence.ticketId)
      const report = ticket && ticket.assignments.at(-1)?.report
      if (!ticket || task.ticketId !== ticket.id || !['completed', 'merged'].includes(ticket.ended?.outcome ?? '') ||
        !report || report.state !== 'ready' || report.at !== evidence.reportAt)
        throw new ProjectError(409, '该工单已不是当前有效交付。')
    }
    const code = merged && { url: merged.url, head: merged.head!, mergeCommit: merged.mergeCommit!, base: merged.base, updatedAt: merged.updatedAt }
    const updated = this.projects.requestReview(project.id, task.id, { ...evidence, ...(code && { code }) }, event.recordedAt)
    if (merged) this.host.store.set(repositoryFactKey(project.id, task.id, updated.tasks.find(item => item.id === task.id)!.deliveryVersion!, merged.url),
      { ...merged, deliveryVersion: updated.tasks.find(item => item.id === task.id)!.deliveryVersion!, projectId: project.id, taskId: task.id })
    const review = currentReview(updated.tasks.find(item => item.id === task.id)!)!
    const owner = updated.members.find(item => item.id === task.ownerId && !isProjectAgent(item))
    if (!silent) announce(this.host, updated, event.causeId ?? event.id, {
      title: `「${project.name}」· ${task.title}`, status: '待验证',
      summary: '本版交付已保存。',
      action: owner ? `请 ${owner.name} 协调验证。验证人可引用本消息，在原任务上记录反馈或结论，负责人也可注明实际验证人后代录。`
        : '验证人可引用本消息，在原任务上记录反馈或结论。',
      evidence: JSON.stringify({ result: evidence.summary, acceptance: review.requirements.acceptance, links: evidence.links }),
      reference: reviewReference(review), details: `项目看板 →「${project.name}」→「${task.title}」→ 交付与验收记录。`,
    }, owner, ['request', 'execution'].includes(context.channel.source) ? undefined : context.channel.source)
    return { status: 'applied' as const }
  }

  private decided(event: ProjectEvent, outcome: ReviewOutcome) {
    const { context, reviewId, reason, links, reviewerName } = Decision.parse(event.data)
    const { task } = this.authorize(context, event.taskId!)
    const updated = this.projects.decideReview(context.projectId, task.id, reviewId, outcome,
      { actorId: context.actorId, source: context.channel.address.personalOperation ? 'member-api' : context.channel.source, reason, at: event.recordedAt, ...(links && { links }),
        ...(reviewerName && { reviewerName }) })
    if (outcome === 'feedback') return { status: 'applied' as const }
    const review = currentReview(updated.tasks.find(item => item.id === task.id)!)!
    if (!(context.replyOwner === 'agent' && this.host.channels.matches(updated, context.channel)))
      announce(this.host, updated, event.id, `${reviewReference(review)}「${task.title}」${outcome === 'accepted' ? '验收通过，任务已完成。' : '已退回，任务返回进行中。'}\n原因：${reason.slice(0, 1200)}${outcome === 'rejected' ? '\n请按退回意见修订后再次提交交付。' : ''}`,
        undefined, context.channel.source)
    return { status: 'applied' as const }
  }

  private apply(event: ProjectEvent, run: () => { status: 'applied' }) {
    try { return run() }
    catch (error) {
      if (!(error instanceof ProjectError)) throw error
      const context = Context.parse((event.data as { context: unknown }).context)
      if (context.channel.source === 'execution') {
        if (this.projects.list().some(project => project.id === context.projectId))
          announce(this.host, this.projects.detail(context.projectId), key('project-review-result', event.id), error.message)
      } else if (!context.channel.address.personalOperation) this.host.notify({ id: key('project-review-result', event.id), channel: context.channel, kind: 'notice', text: error.message })
      return { status: 'ignored' as const, reason: error.message }
    }
  }
}
