/** A member-scoped API. No request can acquire the local operator identity or select an IM destination. */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { z } from 'zod'
import { initProgressFiles, progressFiles, progressUploads, readProgressFile, stageProgressFiles, type ProgressFile } from './progress-files.ts'
import { interpretMemberMessage } from './member-message.ts'
import { progressNoticeId, type ProgressDecision } from './progress-notice.ts'
import { routeMemberMessage } from './member-routing.ts'
import type { EffectPayloads } from './effects.ts'
import { KV } from '../kv.ts'
import { isProjectAgent } from './project-member.ts'
import { Projects, type Project, type ProjectTask } from './projects.ts'
import type { Runtime } from './runtime.ts'
import type { Store } from './store.ts'

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const credential = z.strictObject({
  agentId: z.uuid(), memberId: id, name: z.string().min(1).max(80), expiresAt: z.iso.datetime(),
  digest: z.string().regex(/^[a-f0-9]{64}$/), projects: z.array(id).min(1).max(50),
  scopes: z.array(z.enum(['tasks:read', 'progress:write', 'group:notify', 'messages:send'])),
})
const credentials = z.array(credential).max(1000)
type Grant = z.output<typeof credential>
const hash = (input: string) => createHash('sha256').update(input).digest()
const report = z.strictObject({
  summary: z.string().trim().min(1).max(2000), blocker: z.string().trim().min(1).max(600).optional(),
  workStarted: z.boolean().default(false), notify: z.enum(['auto', 'private', 'group']).default('auto'),
  expectedProjectRevision: z.number().int().nonnegative().optional(),
})
const message = z.strictObject({
  text: z.string().trim().min(1).max(4000), intent: z.enum(['ask', 'apply']).default('ask'),
  notify: report.shape.notify, taskId: id.optional(), projectName: z.string().trim().min(1).max(200).optional(),
})
const requestKey = z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/)
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('me') }),
  z.strictObject({ action: z.literal('projects') }),
  z.strictObject({ action: z.literal('myTasks') }),
  z.strictObject({ action: z.literal('tasks'), projectId: id, taskId: id.optional() }),
  z.strictObject({ action: z.literal('progress'), projectId: id, taskId: id,
    requestKey, body: report.extend({ files: progressUploads }) }),
  z.strictObject({ action: z.literal('message'), projectId: id.optional(), requestKey, body: message.extend({ files: progressUploads }) }),
  z.strictObject({ action: z.literal('file'), fileId: z.uuid() }),
  z.strictObject({ action: z.literal('operation'), operationId: z.uuid() }),
  z.strictObject({ action: z.literal('inbox'), after: z.number().int().nonnegative().safe() }),
])
type Submission = Extract<z.output<typeof command>, { action: 'progress' }>
type Message = Extract<z.output<typeof command>, { action: 'message' }>
type Host = Pick<Runtime, 'store' | 'projectChannels' | 'communication' | 'effects' | 'projectPlanning' | 'lifetime'>
type Operation = {
  operationId: string; projectId: string; notificationId?: string; unavailable: boolean; skip?: 'private' | 'no_scope'
  business: { state: 'applied'; taskId: string; progressId: string; previousStatus: string; currentStatus: string; projectRevision: number; files?: ProgressFile[] }
}
const noticeReasons: Record<ProgressDecision['reason'] | 'no_scope' | 'assessing' | 'unavailable', string> = {
  started: '任务已实际开工', milestone: '有关键成果', blocked: '出现新的阻塞', resolved: '阻塞已解除', help: '需要团队协助',
  routine: '属于日常进展', plan: '属于后续计划', duplicate: '近期已有相同通知', private: '此次上报限制了群分享',
  no_scope: '当前授权不含群通知', stale: '项目、群绑定或任务状态已变化', assessment_failed: '未能安全生成群摘要',
  assessing: 'Super Org 正在判断是否通知项目群', unavailable: '未找到可用的钉钉项目群',
}
/** Safe, stable error code returned to the external client. */
export class MemberApiError extends Error {
  constructor(readonly status: number, code: string) { super(code) }
}

function grants(path: string) {
  const info = statSync(path)
  if (!info.isFile() || info.mode & 0o077 || info.uid !== process.getuid?.() || info.size > 2_000_000)
    throw new MemberApiError(503, 'credentials_unavailable')
  const entries = credentials.safeParse(JSON.parse(readFileSync(path, 'utf8')))
  if (!entries.success) throw new MemberApiError(503, 'credentials_unavailable')
  return entries.data
}

function authenticate(path: string, authorization: string) {
  const token = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(authorization)?.[1]
  if (!token) throw new MemberApiError(401, 'invalid_token')
  const digest = hash(token)
  const matches = grants(path).filter(item => timingSafeEqual(digest, Buffer.from(item.digest, 'hex')))
  const grant = matches[0]
  if (!grant || matches.length !== 1 || Date.parse(grant.expiresAt) <= Date.now()) throw new MemberApiError(401, 'invalid_token')
  return grant
}

// Pin routing facts across queue delays without invalidating a report for changes to other members' progress.
function routeScope(projects: Map<string, Project>, memberId: string) {
  return hash(JSON.stringify([...projects.values()].map(p => [p.id, p.name, p.dingTalkGroup,
    p.tasks.filter(t => t.ownerId === memberId).map(t => [t.id, t.title])]))).toString('hex')
}

function visibleTask(task: ProjectTask) {
  const { id, title, status, description, acceptance, dueDate, priority } = task
  return { id, title, status, description, acceptance, dueDate, priority }
}

// Committed results and the terminal transition of the existing FIFO outbox share one SQLite timeline.
// The trigger also runs if the runtime is restarted without the optional HTTP listener.
function initialize(store: Store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS member_operation (
      id TEXT PRIMARY KEY, agent TEXT NOT NULL, member TEXT NOT NULL, project TEXT NOT NULL,
      dedupe TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL, notice TEXT UNIQUE, result TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS member_inbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, operation TEXT NOT NULL,
      kind TEXT NOT NULL, UNIQUE(operation, kind)
    );
    CREATE INDEX IF NOT EXISTS member_inbox_agent ON member_inbox(agent, seq);
    CREATE TRIGGER IF NOT EXISTS member_notice_withdrawn AFTER DELETE ON outbox
    WHEN OLD.value ->> '$.composing' = 1
    BEGIN
      INSERT OR IGNORE INTO member_inbox(agent, operation, kind)
        SELECT agent, id, 'group.decision' FROM member_operation WHERE notice = OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS member_delivery AFTER UPDATE OF value ON outbox
    WHEN NEW.value ->> '$.status' IN ('sent', 'dropped') AND OLD.value ->> '$.status' = 'pending'
    BEGIN
      INSERT OR IGNORE INTO member_inbox(agent, operation, kind)
        SELECT agent, id, 'group.delivery' FROM member_operation WHERE notice = NEW.id;
    END;
  `)
}

/** Executes authenticated member operations and exposes their committed results only to the originating agent. */
export class MemberApi {
  private readonly projects: Projects
  private readonly limits = new Map<string, { until: number; count: number; writes: number }>()
  constructor(private readonly host: Host, private readonly file: string, concurrency = 3) {
    this.projects = new Projects(host.store)
    initialize(host.store)
    initProgressFiles(host.store)
    host.effects.handle('member-message', (job, operationId) => this.process(operationId, job), {
      orderedBy: 'memberId', limit: () => host.store.settings().paused ? 0 : concurrency,
    })
  }

  private authorizedProjects(grant: Grant) {
    const projects = new Map<string, Project>()
    for (const projectId of grant.projects) {
      const project = this.host.store.get(KV.projects.project(projectId))
      if (project && project.status !== 'archived' && project.memberIds.includes(grant.memberId)) projects.set(project.id, project)
    }
    return projects
  }

  handle(authorization: string, input: unknown) {
    const grant = authenticate(this.file, authorization)
    const now = Date.now()
    for (const [key, limit] of this.limits) if (limit.until <= now) this.limits.delete(key)
    const limit = this.limits.get(grant.agentId) ?? { until: now + 60_000, count: 0, writes: 0 }
    this.limits.set(grant.agentId, limit)
    if (++limit.count > 120) throw new MemberApiError(429, 'rate_limited')
    const parsed = command.safeParse(input)
    if (!parsed.success) throw new MemberApiError(400, 'invalid_request')
    const request = parsed.data
    const { store } = this.host
    const member = store.get(KV.projects.member(grant.memberId))
    if (!member || isProjectAgent(member)) throw new MemberApiError(403, 'member_unavailable')
    const projects = this.authorizedProjects(grant)
    const list = [...projects.values()].map(({ id, name, status }) => ({ id, name, status }))
    if (request.action === 'me') return { memberId: member.id, memberName: member.name, agentId: grant.agentId,
      agentName: grant.name, expiresAt: grant.expiresAt, scopes: grant.scopes, projects: list }
    if (request.action === 'projects') return { projects: list }
    if (request.action === 'myTasks') {
      if (!grant.scopes.includes('tasks:read')) throw new MemberApiError(403, 'scope_required')
      return { projects: [...projects.values()].map(p => ({ projectId: p.id, projectName: p.name, projectRevision: p.revision,
        tasks: p.tasks.filter(t => t.ownerId === member.id).map(({ id, title, status, dueDate }) => ({ id, title, status, dueDate })),
      })) }
    }
    if (request.action === 'file') {
      if (!grant.scopes.includes('tasks:read')) throw new MemberApiError(403, 'scope_required')
      const row = store.db.prepare(`SELECT o.project, o.result FROM member_operation o
        JOIN progress_file f ON f.operation = o.id WHERE f.id = ? AND o.agent = ? AND o.member = ?`)
        .get(request.fileId, grant.agentId, member.id)
      const project = row && projects.get(String(row.project))
      if (!row || !project) throw new MemberApiError(404, 'not_found')
      const { business } = JSON.parse(String(row.result)) as Operation
      if (business.state !== 'applied' || !project.tasks.some(t => t.id === business.taskId && t.ownerId === member.id))
        throw new MemberApiError(404, 'not_found')
      const original = readProgressFile(store, { projectId: project.id, taskId: business.taskId,
        progressId: business.progressId, fileId: request.fileId })
      if (!original) throw new MemberApiError(404, 'not_found')
      return { ...original.file, base64: original.bytes.toString('base64') }
    }
    if (request.action === 'inbox') {
      const events = store.db.prepare(`SELECT i.seq, i.kind, o.result FROM member_inbox i
        JOIN member_operation o ON o.id = i.operation WHERE i.agent = ? AND o.member = ? AND i.seq > ?
        AND (o.project = '' OR o.project IN (SELECT value FROM json_each(?))) ORDER BY i.seq LIMIT 50`)
        .all(grant.agentId, member.id, request.after, JSON.stringify([...projects.keys()]))
        .map(row => ({ eventId: String(row.seq), type: row.kind, ...this.result(String(row.result), projects) }))
      return { events, nextCursor: events.at(-1)?.eventId ?? String(request.after) }
    }
    if (request.action === 'operation') {
      const row = store.db.prepare('SELECT project, result FROM member_operation WHERE id = ? AND agent = ? AND member = ?')
        .get(request.operationId, grant.agentId, member.id)
      if (!row || row.project && !projects.has(String(row.project))) throw new MemberApiError(404, 'not_found')
      return this.result(String(row.result), projects)
    }
    if (request.action === 'message') {
      if (!grant.scopes.includes('messages:send') || !grant.scopes.includes('tasks:read') ||
        request.body.intent === 'apply' && !grant.scopes.includes('progress:write') ||
        request.body.notify === 'group' && !grant.scopes.includes('group:notify'))
        throw new MemberApiError(403, 'scope_required')
      if (request.body.files && request.body.intent !== 'apply') throw new MemberApiError(400, 'progress_required')
      if (!projects.size) throw new MemberApiError(403, 'no_authorized_projects')
      const selected = request.projectId ? projects.get(request.projectId) : undefined
      if (request.projectId && !selected) throw new MemberApiError(404, 'not_found')
      if (selected && request.body.projectName) throw new MemberApiError(400, 'conflicting_project_selectors')
      const candidates = selected ? [selected] : [...projects.values()]
      if (request.body.taskId && !candidates.some(p => p.tasks.some(t => t.ownerId === member.id && t.id === request.body.taskId)))
        throw new MemberApiError(404, 'not_found')
      if (!this.host.projectPlanning) throw new MemberApiError(503, 'planner_unavailable')
      if (++limit.writes > 12) throw new MemberApiError(429, 'rate_limited')
      return store.atomic(() => this.submit(grant, request, projects))
    }
    const project = projects.get(request.projectId)
    if (!project) throw new MemberApiError(404, 'not_found')
    const tasks = project.tasks.filter(task => task.ownerId === member.id)
    const task = tasks.find(item => item.id === request.taskId)
    if (request.action === 'tasks') {
      if (!grant.scopes.includes('tasks:read')) throw new MemberApiError(403, 'scope_required')
      if (request.taskId && !task) throw new MemberApiError(404, 'not_found')
      return task ? { projectRevision: project.revision, task: visibleTask(task) }
        : { projectRevision: project.revision, tasks: tasks.map(visibleTask) }
    }
    if (!grant.scopes.includes('progress:write') || request.body.notify === 'group' && !grant.scopes.includes('group:notify'))
      throw new MemberApiError(403, 'scope_required')
    if (!task) throw new MemberApiError(404, 'not_found')
    if (++limit.writes > 12) throw new MemberApiError(429, 'rate_limited')
    return store.atomic(() => this.submit(grant, request, projects, task))
  }

  private submit(grant: Grant, request: Submission | Message, projects: Map<string, Project>, task?: ProjectTask) {
    const { store, effects } = this.host
    // An unscoped request keeps its identity even if a retry would resolve to another project.
    const projectId = request.projectId
    const dedupe = hash(JSON.stringify([grant.agentId, grant.memberId, projectId, request.action, task?.id, request.requestKey])).toString('hex')
    const fingerprint = hash(JSON.stringify(request.body)).toString('hex')
    const prior = store.db.prepare('SELECT project, fingerprint, result FROM member_operation WHERE dedupe = ?').get(dedupe)
    if (prior) {
      if (prior.project && !projects.has(String(prior.project))) throw new MemberApiError(404, 'not_found')
      if (prior.fingerprint !== fingerprint) throw new MemberApiError(409, 'idempotency_conflict')
      return this.result(String(prior.result), projects)
    }
    const operationId = randomUUID()
    const pending = { operationId, projectId, business: { state: 'queued' }, reply: '已提交给项目 Agent。' }
    store.db.prepare('INSERT INTO member_operation(id, agent, member, project, dedupe, fingerprint, result) VALUES (?,?,?,?,?,?,?)')
      .run(operationId, grant.agentId, grant.memberId, projectId ?? '', dedupe, fingerprint, JSON.stringify(pending))
    const failure = stageProgressFiles(store, operationId, grant.agentId, request.body.files)
    if (failure) throw new MemberApiError(failure === 'attachment_quota' ? 413 : 400, failure)
    if (request.action === 'message') {
      const { files: _files, ...message } = request.body
      effects.enqueue('member-message', operationId, { ...message, memberId: grant.memberId, credential: hash(grant.digest).toString('hex'),
        routeScope: projectId ? undefined : routeScope(projects, grant.memberId) })
      return pending
    }
    const { files: _files, ...facts } = request.body
    return this.apply(operationId, grant, projects.get(request.projectId)!, task!, facts)
  }

  private apply(operationId: string, grant: Grant, project: Project, task: ProjectTask, body: z.output<typeof report>) {
    const { store, projectChannels, communication } = this.host
    const { notify, expectedProjectRevision, ...facts } = body
    if (expectedProjectRevision !== undefined && expectedProjectRevision !== project.revision)
      throw new MemberApiError(409, 'revision_conflict')
    if (project.status === 'completed' || !['todo', 'in-progress'].includes(task.status))
      throw new MemberApiError(409, 'not_open')
    const files = progressFiles(store, operationId)
    const attachments = files.length ? { files } : {}
    const entry = this.projects.recordProgress(project.id, task.id, facts, {
      actorId: grant.memberId, source: 'member-api', messageId: operationId, ...attachments,
    })
    const updated = store.get(KV.projects.project(project.id))!
    const current = updated.tasks.find(item => item.id === task.id)!
    const skip = notify === 'private' ? 'private' : !grant.scopes.includes('group:notify') ? 'no_scope' : undefined
    const channel = skip ? undefined : projectChannels.forNotice(updated, undefined, 'dingtalk')
    const notificationId = channel ? progressNoticeId(operationId) : undefined
    const result: Operation = { operationId, projectId: project.id, notificationId, skip, unavailable: !skip && !channel,
      business: { state: 'applied', taskId: task.id, progressId: entry.id, previousStatus: task.status,
        currentStatus: current.status, projectRevision: updated.revision, ...attachments } }
    store.db.prepare('UPDATE member_operation SET project = ?, notice = ?, result = ? WHERE id = ?')
      .run(project.id, notificationId ?? null, JSON.stringify(result), operationId)
    store.db.prepare("INSERT INTO member_inbox(agent, operation, kind) VALUES (?, ?, 'progress.applied')").run(grant.agentId, operationId)
    if (channel && notificationId) {
      communication.notify({ id: notificationId, kind: 'notice', channel, format: 'text', text: '',
        origin: { projectId: project.id, taskId: task.id } },
      { progressId: entry.id, started: task.status === 'todo' && current.status === 'in-progress' })
    }
    return this.result(JSON.stringify(result), new Map([[project.id, project]]))
  }

  private async process(operationId: string, job: EffectPayloads['member-message']) {
    const { store, projectPlanning, lifetime } = this.host
    const row = store.db.prepare('SELECT * FROM member_operation WHERE id = ?').get(operationId)
    if (!row || JSON.parse(String(row.result)).business.state !== 'queued') return
    let projectId = String(row.project) || undefined
    const authorize = () => {
      const grant = grants(this.file).find(g => g.agentId === row.agent && g.memberId === row.member &&
        hash(g.digest).toString('hex') === job.credential && Date.parse(g.expiresAt) > Date.now())
      const member = store.get(KV.projects.member(String(row.member)))
      if (!grant || !member || isProjectAgent(member) ||
          !grant.scopes.includes('messages:send') || !grant.scopes.includes('tasks:read') ||
          job.intent === 'apply' && !grant.scopes.includes('progress:write') ||
          job.notify === 'group' && !grant.scopes.includes('group:notify')) throw new MemberApiError(403, 'scope_required')
      const projects = this.authorizedProjects(grant)
      if (!projects.size || projectId && !projects.has(projectId)) throw new MemberApiError(403, 'scope_required')
      if (job.routeScope && routeScope(projects, grant.memberId) !== job.routeScope)
        throw new MemberApiError(409, 'routing_changed')
      return { grant, projects }
    }
    const finish = (state: string, reply: string) => store.atomic(() => {
      store.db.prepare('DELETE FROM progress_file WHERE operation = ?').run(operationId)
      const data = { operationId, projectId, business: { state }, reply }
      store.db.prepare('UPDATE member_operation SET project = ?, result = ? WHERE id = ?').run(projectId ?? '', JSON.stringify(data), operationId)
      store.db.prepare("INSERT INTO member_inbox(agent, operation, kind) VALUES (?, ?, 'message.result')").run(row.agent!, operationId)
    })
    try {
      let context = authorize()
      if (!projectPlanning) return finish('failed', '项目 Agent 不可用。')
      const planner = projectPlanning.planner
      if (!projectId) {
        projectId = await routeMemberMessage(planner, [...context.projects.values()], context.grant.memberId, job, lifetime)
        lifetime.throwIfAborted()
        context = authorize()
        if (!projectId) return finish('needs_input', '请补充项目名称后重发完整消息。')
      }
      const { grant, projects } = context
      const project = projects.get(projectId)!
      const own = (p: Project) => p.tasks.filter(t => t.ownerId === grant.memberId && (!job.taskId || t.id === job.taskId))
      const tasks = own(project)
      if (job.taskId && !tasks.length) return finish('rejected', '任务已转交或不可用。')
      const decision = await interpretMemberMessage(planner, job.text, job.intent, tasks,
        job.intent === 'apply' && job.notify !== 'private' && grant.scopes.includes('group:notify'), lifetime, project.name)
      lifetime.throwIfAborted()
      const current = authorize()
      const latest = current.projects.get(projectId)!
      if (latest.revision !== project.revision && (latest.status !== project.status || latest.name !== project.name ||
          latest.dingTalkGroup !== project.dingTalkGroup || JSON.stringify(own(latest)) !== JSON.stringify(tasks)))
        return finish('needs_input', '项目已变更，请重新确认任务后再提交。')
      if (decision.action !== 'progress') return finish(decision.action, decision.reply)
      const task = own(latest).find(t => t.id === decision.taskId)
      if (job.intent !== 'apply' || !task || !decision.summary)
        return finish('needs_input', '请确认要更新的本人任务及具体进展。')
      const body = report.parse({ summary: decision.summary, blocker: decision.blocker || undefined,
        notify: decision.private ? 'private' : job.notify, workStarted: decision.workStarted, expectedProjectRevision: latest.revision })
      store.atomic(() => this.apply(operationId, current.grant, latest, task, body))
    } catch (error) {
      if (lifetime.aborted) throw error
      if (error instanceof MemberApiError) return finish('rejected', '当前授权、项目范围或任务状态已变化，请重新确认。')
      finish('failed', '项目 Agent 处理失败，本次未更新进度。')
    }
  }

  private result(data: string, projects?: Map<string, Project>) {
    const parsed = JSON.parse(data)
    if (parsed.projectId && projects) parsed.projectName = projects.get(parsed.projectId)?.name
    if (projects && !parsed.projectId && parsed.business.state === 'needs_input') {
      const candidates = [...projects.values()].map(p => p.name)
      return { ...parsed, candidates, reply: candidates.length
        ? `请补充项目名称后重发完整消息。可选项目有${candidates.join('、')}。` : '当前没有可用项目。' }
    }
    if (parsed.business.state !== 'applied') return parsed as { operationId: string; projectId: string; business: { state: string }; reply: string }
    const { notificationId, unavailable, skip, ...operation } = parsed as Operation
    const receipt = notificationId ? this.host.store.receipts.get(notificationId) : undefined
    const composition = notificationId ? this.host.store.get(KV.communication.notice(notificationId)) : undefined
    const reason = skip ?? (unavailable ? 'unavailable' : composition?.status === 'pending' ? 'assessing' : composition?.reason)
    const state = unavailable ? 'unavailable' : reason === 'assessment_failed' ? 'failed'
      : !notificationId || composition?.status === 'withdrawn' ? 'not_required' : receipt?.status === 'sent' ? 'accepted'
      : receipt?.status === 'pending' ? 'queued' : receipt?.dropped?.reason === 'deliveryUnknown' ? 'unknown' : 'failed'
    const message = { unavailable: '未找到可用的钉钉项目群。', not_required: '未请求额外群通知。', accepted: '钉钉已受理群通知。',
      queued: '群通知已排队。', unknown: '群投递结果待核对。', failed: '群通知未送达。' }
    const detail = reason && noticeReasons[reason]
    const reply = state === 'not_required' && detail ? detail + '，未发群通知。'
      : reason === 'assessing' ? detail + '。' : reason === 'assessment_failed' ? detail + '，未发送。'
        : detail && !unavailable ? detail + '。' + message[state] : message[state]
    return { ...operation, groupDelivery: { state, reason, notificationId, channel: notificationId ? 'dingtalk' : undefined },
      reply: '进展已保存。' + reply }
  }
}
