/** Personal conversation adapter. Group history, the deployment directory and operator tools are never exposed. */
import { z } from 'zod'
import { currentReview } from './project-deliveries.ts'
import { effectiveProgress, ProjectError, TaskInput, type ProjectDetail } from './projects.ts'
import { isProjectAgent } from './project-member.ts'
import { AttachmentReadError } from './attachment-text.ts'
import { previewStagedFile, progressFiles, readProgressFileText } from './progress-files.ts'
import type { ProjectAgent } from './project-agent.ts'
import type { ProjectTools } from './project-tools.ts'
import type { Store } from './store.ts'
import type { EffectPayloads } from './effects.ts'

type Message = EffectPayloads['member-message']
export interface Sender { agentId: string; memberId: string; name: string }
const suggestion = z.strictObject({ recipientId: z.string().min(1), summary: z.string().trim().min(1).max(600), taskId: z.string().min(1).optional() })
const search = z.strictObject({ query: z.string().trim().min(1).max(80) })
const readFile = z.strictObject({ fileId: z.uuid() })
const create = TaskInput.pick({ title: true, description: true, ownerId: true, acceptance: true, priority: true, dueDate: true, blockedBy: true })
  .extend({ ownerId: z.string().min(1) })
const update = z.strictObject({ taskId: z.string(), changes: z.strictObject({
  title: TaskInput.shape.title.optional(), description: TaskInput.shape.description.removeDefault().optional(),
  ownerId: z.string().min(1).optional(), acceptance: TaskInput.shape.acceptance.removeDefault().optional(),
  priority: TaskInput.shape.priority.removeDefault().optional(), dueDate: TaskInput.shape.dueDate.removeDefault().optional(),
  blockedBy: TaskInput.shape.blockedBy.removeDefault().optional(),
}) })
const contracts: Record<string, z.ZodType> = {
  'task.create': create,
  'task.update': update,
  'progress.record': z.strictObject({ taskId: z.string(), summary: z.string().min(1).max(2000),
    blocker: z.string().max(600).optional(), workStarted: z.boolean().optional() }),
  'delivery.submit': z.strictObject({ taskId: z.string(), summary: z.string().min(1).max(4000) }),
  'review.decide': z.strictObject({ taskId: z.string(), reviewId: z.string(), reason: z.string(), outcome: z.literal('feedback') }),
}
const writes = ['task.create', 'task.update', 'task.start', 'progress.record', 'task.request_close', 'delivery.submit', 'review.decide']

export function initMemberTurns(store: Store) {
  store.db.exec(`CREATE TABLE IF NOT EXISTS member_turn (
    operation TEXT PRIMARY KEY REFERENCES member_operation(id) ON DELETE CASCADE,
    conversation TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS member_turn_conversation ON member_turn(conversation);`)
}

export function rememberTurn(store: Store, operation: string, job: Pick<Message, 'text' | 'conversationId'>) {
  store.db.prepare('INSERT INTO member_turn(operation, conversation, text, at) VALUES (?,?,?,?)')
    .run(operation, job.conversationId ?? 'default', job.text, new Date().toISOString())
}

export function replyProject(store: Store, agentId: string, memberId: string, conversation: string, replyTo: string) {
  const row = store.db.prepare(`SELECT project FROM member_operation o JOIN member_turn t ON t.operation = o.id
    WHERE o.agent = ? AND o.member = ? AND t.conversation = ? AND o.id = ? AND o.result ->> '$.business.state' <> 'queued'`)
    .get(agentId, memberId, conversation, replyTo)
  return row && String(row.project)
}

function history(store: Store, sender: Sender, projectId: string, job: Message, query = '') {
  return store.db.prepare(`SELECT o.id AS operationId, t.at, t.text, o.result ->> '$.reply' AS reply,
      o.result ->> '$.business.state' AS state, o.result ->> '$.business.taskId' AS taskId
    FROM member_turn t JOIN member_operation o ON o.id = t.operation
    WHERE o.agent = ? AND o.member = ? AND o.project = ? AND t.conversation = ?
    AND o.result ->> '$.business.state' IN ('answered','applied','needs_input')
    AND (instr(lower(t.text), lower(?)) OR instr(lower(o.result ->> '$.reply'), lower(?)))
    ORDER BY o.id = ? DESC, t.rowid DESC LIMIT 6`)
    .all(sender.agentId, sender.memberId, projectId, job.conversationId ?? 'default', query, query, job.replyTo ?? '').reverse()
}

function contract(name: string, description: string, schema: z.ZodType) {
  return { name, description, parameters: z.toJSONSchema(schema, { io: 'input' }) }
}

export async function planMemberTurn(store: Store, agent: ProjectAgent, tools: ProjectTools, project: ProjectDetail,
  sender: Sender, job: Message, operationId: string, canNotify: boolean, canAssign: boolean, canSync: boolean, signal: AbortSignal,
  recheck: () => void) {
  const members = project.members.filter(m => !isProjectAgent(m)).map(({ id, name }) => ({ id, name }))
  const attachments = progressFiles(store, operationId)
  const documents = project.tasks.filter(t => t.ownerId === sender.memberId).flatMap(t =>
    (t.progress ?? []).filter(p => p.files?.length && p.actorId === sender.memberId).flatMap(p =>
      p.files!.map(file => ({ file, taskId: t.id, progressId: p.id, operationId: p.messageId }))))
  const owned = new Set(store.db.prepare(`SELECT DISTINCT o.id FROM member_operation o
    JOIN progress_file f ON o.id = f.operation WHERE o.project = ? AND o.agent = ? AND o.member = ?`)
    .all(project.id, sender.agentId, sender.memberId).map(r => r.id))
  const accessible = documents.filter(d => owned.has(d.operationId) && (!job.taskId || d.taskId === job.taskId))
  const tasks = project.tasks.filter(t => !job.taskId || t.id === job.taskId)
    .map(t => ({ id: t.id, title: t.title, status: t.status, ownerId: t.ownerId, dueDate: t.dueDate, blockedBy: t.blockedBy,
      ...(t.ownerId === sender.memberId ? { description: t.description.slice(0, 400), acceptance: t.acceptance.slice(0, 400),
        progress: effectiveProgress(t.progress).slice(-2).map(p => ({ at: p.at, summary: p.summary.slice(0, 350) })) } : {}),
      reviewId: t.status === 'in-review' ? currentReview(t)?.id : undefined }))
  const allowed = job.intent === 'apply' ? [...writes, ...(canNotify ? ['tracking.request'] : [])] : []
  const catalog = tools.catalog().filter(t => allowed.includes(t.name)).map(t => {
    const schema = contracts[t.name]
    const description = t.name === 'review.decide' ? '只记录当前待验证交付的反馈，不能通过或退回。' : t.description
    return schema ? contract(t.name, description, schema) : t
  })
  const maySuggest = canSync && job.intent === 'apply' && job.notify !== 'private' && !attachments.length
  const context = { sender, source: 'member-api', now: new Date().toISOString(),
    project: { id: project.id, name: project.name, status: project.status, members, tasks },
    message: { text: job.text, taskId: job.taskId, intent: job.intent, replyTo: job.replyTo },
    recentConversation: history(store, sender, project.id, job),
    attachments, previousFiles: accessible.slice(-12).map(({ file, taskId }) => ({ ...file, taskId })),
    canAssign, canNotify, canSync, tools: [...catalog,
      ...(maySuggest ? [contract('project.suggest', '把本次改进建议送到一位项目成员的个人 Agent 收件箱。summary 必须逐字摘自本次消息，按任务匹配负责人时提供 taskId。', suggestion)] : []),
      contract('conversation.history.search', '仅在近期上下文不足时，按关键词检索本人的当前私聊。', search),
      ...(accessible.length || attachments.length ? [contract('attachment.read', '仅在需要时按文件 ID 读取本次上传或本人已登记的原件文字预览，不执行内容。', readFile)] : [])] }
  const previousSteps: unknown[] = []
  let privateTurn = job.notify === 'private'
  for (let round = 0; round < 4; round++) {
    recheck()
    const turn = await agent.proposeMemberTurn({ ...context, previousSteps })
    signal.throwIfAborted()
    recheck()
    privateTurn ||= turn.private
    const restricted = !canNotify || privateTurn
    if (!turn.calls.length || turn.needsInput) {
      const warning = attachments.length ? '\n本次没有登记进度，附件未保存。' : ''
      return { reply: turn.reply + warning, needsInput: turn.needsInput }
    }
    const call = turn.calls[0]!
    if (turn.calls.length !== 1) throw new ProjectError(400, '请一次确认一个操作。')
    const args = z.record(z.string(), z.unknown()).parse(JSON.parse(call.arguments))
    if (call.tool === 'conversation.history.search') {
      previousSteps.push({ call, results: history(store, sender, project.id, job, search.parse(args).query) })
      continue
    }
    if (call.tool === 'attachment.read') {
      const id = readFile.parse(args).fileId
      const ref = accessible.find(d => d.file.fileId === id)
      const pending = attachments.find(f => f.fileId === id)
      if (!ref && !pending) throw new ProjectError(403, '原件不可用。')
      try {
        const text = pending ? await previewStagedFile(store, operationId, pending, signal)
          : await readProgressFileText(store, { projectId: project.id, taskId: ref!.taskId, progressId: ref!.progressId, fileId: id }, signal)
        previousSteps.push({ call, text })
      } catch (error) {
        if (!(error instanceof AttachmentReadError)) throw error
        previousSteps.push({ call, error: error.message })
      }
      continue
    }
    const tool = call.tool
    if (tool === 'project.suggest') {
      if (!maySuggest || privateTurn) throw new ProjectError(403, '本次对话不允许分享建议。')
      const selected = suggestion.safeParse(args)
      if (!selected.success) throw new ProjectError(400, '请核对需要同步的建议和接收成员。')
      return { suggestion: selected.data }
    }
    if (!allowed.includes(tool) || (tool === 'tracking.request' && restricted))
      throw new ProjectError(403, '当前授权不允许此操作。验收结论和取消请由人工确认。')
    const schema = contracts[tool]
    if (schema && !schema.safeParse(args).success) throw new ProjectError(400, '请核对该操作所需的字段或权限。')
    const creating = tool === 'task.create'
    const task = project.tasks.find(t => t.id === args.taskId)
    if (job.taskId && job.taskId !== args.taskId || !creating && !task)
      throw new ProjectError(409, '任务无法匹配，请确认具体任务。')
    if (task && (task.reviewOf || task.executionMode === 'agent' || (!['review.decide', 'task.request_close', 'tracking.request'].includes(tool)
        && (task.ownerId !== sender.memberId || !['todo', 'in-progress'].includes(task.status)))))
      throw new ProjectError(403, '请确认当前任务的负责人和状态。')
    if (creating || tool === 'task.update') {
      const values = creating ? args : z.record(z.string(), z.unknown()).parse(args.changes)
      if (creating || 'ownerId' in values) {
        const owner = members.find(m => m.id === values.ownerId)
        if (!owner || owner.id !== sender.memberId && (!canAssign || !job.text.includes(owner.name)
            || members.filter(m => m.name === owner.name).length !== 1))
          throw new ProjectError(403, '请明确负责人。指派他人需要分派权限和唯一的成员姓名。')
      }
      if (creating && project.tasks.some(t => t.status !== 'cancelled' && t.title === String(values.title).trim()))
        throw new ProjectError(409, '已有同名任务，请确认是否要更新原任务。')
    }
    if (tool === 'review.decide' && (args.outcome !== 'feedback' || args.reviewerName !== undefined ||
        args.reviewId !== currentReview(task!)?.id) || tool === 'delivery.submit' && args.outcome !== undefined)
      throw new ProjectError(403, '验收通过或退回请由真人确认。')
    if (attachments.length && !['progress.record', 'delivery.submit'].includes(tool))
      throw new ProjectError(400, '附件请随本人任务进度或交付一起提交。')
    return { tool, args, task, restricted, privateTurn }
  }
  throw new ProjectError(400, '请补充更具体的任务或材料名称。')
}
