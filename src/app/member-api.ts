/** A member-scoped API. No request can acquire the local operator identity or select an IM destination. */
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { bearer, matchingGrant, memberApiId as id, readGrants, type Grant } from './member-grants.ts'
import { initProgressFiles, progressFiles, progressUploads, readProgressFile, stageProgressFiles, type ProgressFile } from './progress-files.ts'
import { interpretMemberMessage } from './member-message.ts'
import { progressNoticeId, type ProgressDecision } from './progress-notice.ts'
import { canSync, initMemberSync, readInbox, shareProgress, shareSuggestion } from './member-sync.ts'
import { initMemberProjects, memberProjectAccess, newMemberProject, registerMemberProject } from './member-projects.ts'
import { teamSnapshot } from './team-progress.ts'
import { routeMemberMessage } from './member-routing.ts'
import { initMemberTurns, rememberTurn, replyProject, planMemberTurn } from './member-turn.ts'
import { Later, type EffectPayloads } from './effects.ts'
import { KV } from '../kv.ts'
import { isProjectAgent } from './project-member.ts'
import { Projects, ProjectError, type Project, type ProjectTask } from './projects.ts'
import type { Runtime } from './runtime.ts'
import type { Store } from './store.ts'

const hash = (input: string) => createHash('sha256').update(input).digest()
const report = z.strictObject({
  summary: z.string().trim().min(1).max(2000), blocker: z.string().trim().min(1).max(600).optional(),
  workStarted: z.boolean().default(false), notify: z.enum(['auto', 'private', 'group']).default('auto'),
  expectedProjectRevision: z.number().int().nonnegative().optional(),
})
const message = z.strictObject({
  text: z.string().trim().min(1).max(4000), intent: z.enum(['ask', 'apply', 'progress']).default('ask'),
  conversationId: id.optional(), replyTo: z.uuid().optional(),
  notify: report.shape.notify, taskId: id.optional(), projectName: z.string().trim().min(1).max(200).optional(),
})
const requestKey = z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/)
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('me') }),
  z.strictObject({ action: z.literal('overview') }),
  z.strictObject({ action: z.literal('projects') }),
  z.strictObject({ action: z.literal('createProject'), requestKey, body: newMemberProject }),
  z.strictObject({ action: z.literal('myTasks') }),
  z.strictObject({ action: z.literal('tasks'), projectId: id, taskId: id.optional() }),
  z.strictObject({ action: z.literal('progress'), projectId: id, taskId: id,
    requestKey, body: report.extend({ files: progressUploads }) }),
  z.strictObject({ action: z.literal('message'), projectId: id.optional(), requestKey, body: message.extend({ files: progressUploads }) }),
  z.strictObject({ action: z.literal('file'), fileId: z.uuid() }),
  z.strictObject({ action: z.literal('operation'), operationId: z.uuid() }),
  z.strictObject({ action: z.literal('inbox'), projectId: id.optional(), after: z.number().int().nonnegative().safe() }),
])
type Registration = Extract<z.output<typeof command>, { action: 'createProject' }>
type Submission = Extract<z.output<typeof command>, { action: 'progress' }>
type Message = Extract<z.output<typeof command>, { action: 'message' }>
type Host = Pick<Runtime, 'store' | 'projectChannels' | 'communication' | 'effects' | 'projectPlanning' | 'projectAgent' | 'projectTools' | 'projectEvents' | 'lifetime'>
type Operation = {
  operationId: string; projectId: string; notificationId?: string; unavailable: boolean; skip?: 'private' | 'no_scope'
  reply?: string
  business: { state: 'applied'; tool?: string; taskId: string; progressId?: string; previousStatus: string; currentStatus: string; projectRevision: number; files?: ProgressFile[] }
}
interface PendingEvent {
  eventId: string; source: string; tool: string; taskId: string; previousStatus: string; silent: boolean; progressId?: string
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
  try { return readGrants(path).filter(entry => !entry.activateBy) }
  catch { throw new MemberApiError(503, 'credentials_unavailable') }
}

function authenticate(path: string, authorization: string) {
  const token = bearer(authorization)
  if (!token) throw new MemberApiError(401, 'invalid_token')
  const grant = matchingGrant(grants(path), token)
  if (!grant) throw new MemberApiError(401, 'invalid_token')
  return grant
}

// Pin routing facts across queue delays without invalidating a report for changes to other members' progress.
function routeScope(projects: Map<string, Project>, memberId: string) {
  return hash(JSON.stringify([...projects.values()].map(p => [p.id, p.name, p.dingTalkGroup,
    p.tasks.filter(t => t.ownerId === memberId).map(t => [t.id, t.title])]))).toString('hex')
}

// Pin the eligible audience at submission so enabling sync or adding people cannot widen a queued turn.
function syncScope(project: Project) {
  return hash(JSON.stringify([project.id, project.teamId, project.memberIds])).toString('hex')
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
    initMemberTurns(host.store)
    initMemberSync(host.store, host.lifetime)
    initMemberProjects(host.store, host.lifetime)
    host.effects.handle('member-message', (job, operationId) => this.process(operationId, job), {
      orderedBy: 'memberId', limit: () => host.store.settings().paused ? 0 : concurrency,
    })
  }

  handle(authorization: string, input: unknown) {
    const device = authenticate(this.file, authorization)
    const now = Date.now()
    for (const [key, limit] of this.limits) if (limit.until <= now) this.limits.delete(key)
    const limit = this.limits.get(device.agentId) ?? { until: now + 60_000, count: 0, writes: 0 }
    this.limits.set(device.agentId, limit)
    if (++limit.count > 120) throw new MemberApiError(429, 'rate_limited')
    const parsed = command.safeParse(input)
    if (!parsed.success) throw new MemberApiError(400, 'invalid_request')
    const request = parsed.data
    const { store } = this.host
    const member = store.get(KV.projects.member(device.memberId))
    if (!member || isProjectAgent(member)) throw new MemberApiError(403, 'member_unavailable')
    const access = memberProjectAccess(store, device)
    const { projects, grant } = access
    if (request.action === 'createProject') {
      if (!access.create || !access.teams.size) throw new MemberApiError(403, 'scope_required')
      if (++limit.writes > 12) throw new MemberApiError(429, 'rate_limited')
      return store.atomic(() => this.submit(access, request))
    }
    const list = [...projects.values()].map(p => ({ id: p.id, name: p.name, status: p.status,
      ...(p.teamId && { teamId: p.teamId, teamName: p.teamName }),
      ...(access.create && access.teams.has(p.id) && { canCreateProjects: true }),
      ...(canSync(grant, p) && { agentSync: true }) }))
    if (request.action === 'me') return { memberId: member.id, memberName: member.name, agentId: grant.agentId,
      agentName: grant.name, expiresAt: grant.expiresAt, scopes: grant.scopes, projects: list }
    if (request.action === 'projects') return { projects: list }
    if (request.action === 'overview') {
      if (!grant.scopes.includes('tasks:read') || !grant.scopes.includes('tasks:manage')) throw new MemberApiError(403, 'scope_required')
      const visible = [...projects.values()].filter(p => p.teamId && p.status === 'active' && canSync(grant, p))
      const names = new Map(this.projects.members().map(m => [m.id, m.name]))
      return { teams: [...new Set(visible.map(p => p.teamId!))].map(id => ({
        id, name: this.projects.team(id)?.name, projects: teamSnapshot(visible.filter(p => p.teamId === id), undefined, names),
      })) }
    }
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
      if (business.state !== 'applied' || !business.progressId || !project.tasks.some(t => t.id === business.taskId && t.ownerId === member.id))
        throw new MemberApiError(404, 'not_found')
      const original = readProgressFile(store, { projectId: project.id, taskId: business.taskId,
        progressId: business.progressId, fileId: request.fileId })
      if (!original) throw new MemberApiError(404, 'not_found')
      return { ...original.file, base64: original.bytes.toString('base64') }
    }
    if (request.action === 'inbox') {
      if (request.projectId && !projects.has(request.projectId)) throw new MemberApiError(404, 'not_found')
      return readInbox(store, grant, projects, request.after, value => this.result(value, projects), request.projectId)
    }
    if (request.action === 'operation') {
      const row = store.db.prepare('SELECT project, result FROM member_operation WHERE id = ? AND agent = ? AND member = ?')
        .get(request.operationId, grant.agentId, member.id)
      if (!row || row.project && !projects.has(String(row.project))) throw new MemberApiError(404, 'not_found')
      return this.result(String(row.result), projects)
    }
    if (request.action === 'message') {
      if (!grant.scopes.includes('messages:send') || !grant.scopes.includes('tasks:read') ||
        request.body.intent !== 'ask' && !grant.scopes.includes('progress:write') ||
        request.body.notify === 'group' && !grant.scopes.includes('group:notify'))
        throw new MemberApiError(403, 'scope_required')
      if (request.body.files && request.body.intent !== 'apply') throw new MemberApiError(400, 'progress_required')
      if (!projects.size) throw new MemberApiError(403, 'no_authorized_projects')
      if (request.body.replyTo) {
        const project = replyProject(store, grant.agentId, member.id, request.body.conversationId ?? 'default', request.body.replyTo)
        if (!project || !grant.scopes.includes('tasks:manage') || !projects.has(project) || request.projectId && project !== request.projectId)
          throw new MemberApiError(404, 'not_found')
        request.projectId = project
      }
      const selected = request.projectId ? projects.get(request.projectId) : undefined
      if (request.projectId && !selected) throw new MemberApiError(404, 'not_found')
      if (selected && request.body.projectName && (!request.body.replyTo || selected.name !== request.body.projectName)) throw new MemberApiError(400, 'conflicting_project_selectors')
      const candidates = selected ? [selected] : [...projects.values()]
      if (request.body.taskId && !candidates.some(p => p.tasks.some(t => (t.ownerId === member.id || grant.scopes.includes('tasks:manage')) && t.id === request.body.taskId)))
        throw new MemberApiError(404, 'not_found')
      if (!this.host.projectPlanning) throw new MemberApiError(503, 'planner_unavailable')
      if (++limit.writes > 12) throw new MemberApiError(429, 'rate_limited')
      return store.atomic(() => this.submit(access, request))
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
    return store.atomic(() => this.submit(access, request, task))
  }

  private submit(access: ReturnType<typeof memberProjectAccess>, request: Submission | Message | Registration, task?: ProjectTask) {
    const { grant, projects } = access
    const { store, effects } = this.host
    // An unscoped request keeps its identity even if a retry would resolve to another project.
    const projectId = request.action === 'createProject' ? undefined : request.projectId
    const dedupe = hash(JSON.stringify([grant.agentId, grant.memberId, projectId, request.action, task?.id, request.requestKey])).toString('hex')
    const fingerprint = hash(JSON.stringify(request.body)).toString('hex')
    const prior = store.db.prepare('SELECT project, fingerprint, result FROM member_operation WHERE dedupe = ?').get(dedupe)
    if (prior) {
      if (prior.project && !projects.has(String(prior.project))) throw new MemberApiError(404, 'not_found')
      if (prior.fingerprint !== fingerprint) throw new MemberApiError(409, 'idempotency_conflict')
      return this.result(String(prior.result), projects)
    }
    const operationId = randomUUID()
    if (request.action === 'createProject') {
      const created = registerMemberProject(store, this.projects, access, request.body)
      if (!created.project) throw new MemberApiError(created.status, created.error)
      const project = created.project
      const data = { operationId, projectId: project.id, projectName: project.name, business: {
        state: 'applied', tool: 'project.create', memberCount: project.memberIds.length, projectRevision: project.revision,
      }, reply: '已创建项目「' + project.name + '」。' }
      store.db.prepare('INSERT INTO member_operation(id, agent, member, project, dedupe, fingerprint, result) VALUES (?,?,?,?,?,?,?)')
        .run(operationId, grant.agentId, grant.memberId, project.id, dedupe, fingerprint, JSON.stringify(data))
      return this.result(JSON.stringify(data))
    }
    const pending = { operationId, projectId, business: { state: 'queued' }, reply: '已提交给项目 Agent。' }
    store.db.prepare('INSERT INTO member_operation(id, agent, member, project, dedupe, fingerprint, result) VALUES (?,?,?,?,?,?,?)')
      .run(operationId, grant.agentId, grant.memberId, projectId ?? '', dedupe, fingerprint, JSON.stringify(pending))
    const failure = stageProgressFiles(store, operationId, grant.agentId, request.body.files)
    if (failure) throw new MemberApiError(failure === 'attachment_quota' ? 413 : 400, failure)
    if (request.action === 'message') {
      const { files: _files, ...message } = request.body
      const managed = grant.scopes.includes('tasks:manage') && message.intent !== 'progress'
      if (managed) rememberTurn(store, operationId, message)
      const syncScopes = [...projects.values()].filter(p => (!projectId || projectId === p.id) && canSync(grant, p)).map(syncScope)
      effects.enqueue('member-message', operationId, { ...message, managed, syncScopes, memberId: grant.memberId, credential: hash(grant.digest).toString('hex'),
        routeScope: projectId ? undefined : routeScope(projects, grant.memberId) })
      return pending
    }
    const { files: _files, ...facts } = request.body
    return this.apply(operationId, grant, projects.get(request.projectId)!, task!, facts, true)
  }

  private apply(operationId: string, grant: Grant, project: Project, task: ProjectTask, body: z.output<typeof report>, allowSync: boolean) {
    const { store, projectChannels, communication } = this.host
    const { notify, expectedProjectRevision, ...facts } = body
    if (expectedProjectRevision !== undefined && expectedProjectRevision !== project.revision)
      throw new MemberApiError(409, 'revision_conflict')
    if (project.status === 'completed' || !['todo', 'in-progress'].includes(task.status))
      throw new MemberApiError(409, 'not_open')
    const files = progressFiles(store, operationId)
    const attachments = files.length ? { files } : {}
    const skip = notify === 'private' ? 'private' : !grant.scopes.includes('group:notify') ? 'no_scope' : undefined
    const reviewForTeam = !!project.teamId && !skip
    const entry = this.projects.recordProgress(project.id, task.id, facts, {
      actorId: grant.memberId, source: 'member-api', messageId: operationId, ...attachments,
      ...(skip || reviewForTeam ? { teamVisible: false } : {}),
    })
    const updated = store.get(KV.projects.project(project.id))!
    const current = updated.tasks.find(item => item.id === task.id)!
    const channel = skip ? undefined : projectChannels.forNotice(updated, undefined, 'dingtalk')
    const notificationId = channel ? progressNoticeId(operationId) : undefined
    const recipients = !reviewForTeam && allowSync && notify !== 'private' ? shareProgress(store, grant, updated, current, entry) : 0
    const result: Operation = { operationId, projectId: project.id,
      ...(recipients && { reply: '进展已保存，已写入 ' + recipients + ' 位项目成员的收件箱。' }), notificationId, skip, unavailable: !skip && !channel,
      business: { state: 'applied', tool: 'progress.record', taskId: task.id, progressId: entry.id, previousStatus: task.status,
        currentStatus: current.status, projectRevision: updated.revision, ...attachments } }
    store.db.prepare('UPDATE member_operation SET project = ?, notice = ?, result = ? WHERE id = ?')
      .run(project.id, notificationId ?? null, JSON.stringify(result), operationId)
    store.db.prepare("INSERT INTO member_inbox(agent, operation, kind) VALUES (?, ?, 'progress.applied')").run(grant.agentId, operationId)
    if (channel && notificationId) {
      communication.notify({ id: notificationId, kind: 'notice', channel, format: 'text', text: '',
        origin: { projectId: project.id, taskId: task.id } },
      { progressId: entry.id, started: task.status === 'todo' && current.status === 'in-progress',
        ...(updated.teamId && { team: { id: updated.teamId, memberIds: updated.memberIds, sync: allowSync && canSync(grant, updated) } }) })
    }
    return this.result(JSON.stringify(result), new Map([[project.id, project]]))
  }

  private execute(operationId: string, grant: Grant, project: Project, job: EffectPayloads['member-message'],
    tool: string, args: Record<string, unknown>, task: ProjectTask | undefined, silent: boolean) {
    const { store, projectTools } = this.host
    const files = progressFiles(store, operationId)
    // A member request is an authenticated internal call, never the null local operator.
    const context = { actorId: grant.memberId, projectId: project.id, operationId, messageId: operationId,
      text: job.text, silentReview: silent,
      channel: { source: 'request', thread: grant.agentId, address: { personalOperation: operationId } } }
    const progress = files.length && tool === 'delivery.submit' && task
      ? this.projects.recordProgress(project.id, task.id, { summary: String(args.summary), workStarted: true },
        { actorId: grant.memberId, source: 'member-api', messageId: operationId, files }) : undefined
    const result = projectTools!.execute(tool, args, context)
    const updated = this.projects.detail(project.id)
    const data = result.data as { id?: string; eventId?: string; status?: string } | undefined
    const current = updated.tasks.find(t => t.id === (task?.id ?? data?.id))
    if (!current) throw new MemberApiError(409, 'task_changed')
    if (data?.eventId) {
      if (data.status === 'disabled') throw new ProjectError(409, '验收流程已暂停，请联系管理员。')
      const pendingEvent: PendingEvent = { eventId: data.eventId, source: tool === 'tracking.request' ? 'tracking' : 'review',
        taskId: current.id, tool, previousStatus: task!.status, silent, progressId: progress?.id }
      store.db.prepare('UPDATE member_operation SET project = ?, result = ? WHERE id = ?').run(project.id,
        JSON.stringify({ operationId, projectId: project.id, pendingEvent, business: { state: 'queued' }, reply: '等待项目事件处理。' }), operationId)
      return pendingEvent
    }
    const assigned = !silent && current.ownerId && current.ownerId !== grant.memberId && task?.ownerId !== current.ownerId
      && (tool === 'task.create' || tool === 'task.update')
    const recipient = assigned && updated.members.find(m => m.id === current.ownerId)
    const channel = recipient && this.host.projectChannels.forNotice(updated, recipient, 'dingtalk')
    if (channel && recipient) this.host.communication.notify({ id: operationId, kind: 'notice', channel, format: 'text',
      text: `「${current.title}」已分配给${recipient.name}，请在项目看板查看任务详情。`,
      origin: { projectId: project.id, taskId: current.id } })
    this.saveAction(operationId, grant.agentId, updated, current, tool, task?.status ?? '', result.summary,
      channel ? operationId : undefined, !!assigned && !channel)
    return false
  }

  /** Review and tracking events commit asynchronously. Resume the same FIFO item without re-planning. */
  private resolveEvent(operationId: string, agentId: string, projectId: string, pending: PendingEvent) {
    const { store, projectEvents } = this.host
    const event = projectEvents.get(pending.source, pending.eventId)
    if (event?.status === 'pending') throw new Later()
    const project = store.get(KV.projects.project(projectId))
    const task = project?.tasks.find(t => t.id === pending.taskId)
    const accepted = event?.status === 'applied'
    store.atomic(() => {
      if (!task || !project || !accepted && !pending.progressId) {
        store.db.prepare('DELETE FROM progress_file WHERE operation = ?').run(operationId)
        const result = { operationId, projectId, business: { state: 'rejected' },
          reply: event?.reason?.slice(0, 500) || '项目已变化，本次操作未生效。' }
        store.db.prepare('UPDATE member_operation SET result = ? WHERE id = ?').run(JSON.stringify(result), operationId)
        store.db.prepare("INSERT INTO member_inbox(agent, operation, kind) VALUES (?, ?, 'message.result')").run(agentId, operationId)
        return
      }
      const submission = ['delivery.submit', 'task.request_close'].includes(pending.tool)
      const announce = accepted && submission && !pending.silent
      const receipt = announce && store.receipts.get(operationId)
      const reply = !accepted ? '进度与原件已保存，提交待验证未成功。' + (event?.reason ?? '')
        : submission ? `「${task.title}」已提交待验证。`
          : pending.tool === 'tracking.request' ? '已登记进度检查，是否提醒由项目跟进流程决定。' : '已保存验收反馈。'
      this.saveAction(operationId, agentId, project, task, accepted ? pending.tool : 'progress.record',
        pending.previousStatus, reply, receipt ? operationId : undefined, announce && !receipt, pending.progressId)
    })
  }

  private saveAction(operationId: string, agentId: string, project: Project, task: ProjectTask, tool: string,
    previousStatus: string, reply: string, notificationId?: string, unavailable = false, progressId?: string) {
    const { store } = this.host
    const result: Operation = { operationId, projectId: project.id, reply, notificationId, unavailable,
      business: { state: 'applied', tool, taskId: task.id, previousStatus, currentStatus: task.status, projectRevision: project.revision,
        ...(progressId && { progressId, files: progressFiles(store, operationId) }) } }
    store.db.prepare('UPDATE member_operation SET project = ?, notice = ?, result = ? WHERE id = ?')
      .run(project.id, notificationId ?? null, JSON.stringify(result), operationId)
    const insert = store.db.prepare('INSERT OR IGNORE INTO member_inbox(agent, operation, kind) VALUES (?,?,?)')
    insert.run(agentId, operationId, 'task.applied')
    if (notificationId && ['sent', 'dropped'].includes(store.receipts.get(notificationId)?.status ?? ''))
      insert.run(agentId, operationId, 'group.delivery')
  }

  private async process(operationId: string, job: EffectPayloads['member-message']) {
    const { store, projectPlanning, lifetime } = this.host
    const row = store.db.prepare('SELECT * FROM member_operation WHERE id = ?').get(operationId)
    if (!row) return
    const pending = JSON.parse(String(row.result)) as { business: { state: string }; pendingEvent?: PendingEvent }
    if (pending.business.state !== 'queued') return
    if (pending.pendingEvent) return this.resolveEvent(operationId, String(row.agent), String(row.project), pending.pendingEvent)
    let projectId = String(row.project) || undefined
    const authorize = () => {
      const grant = grants(this.file).find(g => g.agentId === row.agent && g.memberId === row.member &&
        hash(g.digest).toString('hex') === job.credential && Date.parse(g.expiresAt) > Date.now())
      const member = store.get(KV.projects.member(String(row.member)))
      if (!grant || !member || isProjectAgent(member) ||
          !grant.scopes.includes('messages:send') || !grant.scopes.includes('tasks:read') ||
          job.intent !== 'ask' && !grant.scopes.includes('progress:write') ||
          job.managed && !grant.scopes.includes('tasks:manage') ||
          job.notify === 'group' && !grant.scopes.includes('group:notify')) throw new MemberApiError(403, 'scope_required')
      const { projects, grant: effective } = memberProjectAccess(store, grant)
      if (!projects.size || projectId && !projects.has(projectId)) throw new MemberApiError(403, 'scope_required')
      if (job.routeScope && routeScope(projects, grant.memberId) !== job.routeScope)
        throw new MemberApiError(409, 'routing_changed')
      return { grant: effective, projects, member }
    }
    const finish = (state: string, reply: string, details?: { tool: 'project.suggest'; recipientId: string }) => store.atomic(() => {
      store.db.prepare('DELETE FROM progress_file WHERE operation = ?').run(operationId)
      const data = { operationId, projectId, business: { state, ...details }, reply }
      store.db.prepare('UPDATE member_operation SET project = ?, result = ? WHERE id = ?').run(projectId ?? '', JSON.stringify(data), operationId)
      store.db.prepare("INSERT INTO member_inbox(agent, operation, kind) VALUES (?, ?, 'message.result')").run(row.agent!, operationId)
    })
    try {
      let context = authorize()
      if (!projectPlanning) return finish('failed', '项目 Agent 不可用。')
      const planner = projectPlanning.planner
      if (!projectId) {
        projectId = await routeMemberMessage(planner, [...context.projects.values()], context.grant.memberId, job, lifetime, context.member.name)
        lifetime.throwIfAborted()
        context = authorize()
        if (!projectId) return finish('needs_input', '请补充项目名称后重发完整消息。')
      }
      const { grant, projects } = context
      const project = projects.get(projectId)!
      const sender = { memberId: grant.memberId, name: context.member.name, agentId: grant.agentId }
      const allowSync = canSync(grant, project) && !!job.syncScopes?.includes(syncScope(project))
      if (job.managed) {
        const { projectAgent, projectTools } = this.host
        if (!projectAgent || !projectTools) return finish('failed', '项目 Agent 未启动。')
        const canNotify = grant.scopes.includes('group:notify') && job.notify !== 'private'
        const verify = () => {
          const current = authorize()
          const fresh = current.projects.get(project.id)!
          if (current.member.name !== sender.name || fresh.name !== project.name || fresh.status !== project.status ||
              project.agentSync !== fresh.agentSync || project.dingTalkGroup !== fresh.dingTalkGroup || JSON.stringify(project.memberIds) !== JSON.stringify(fresh.memberIds) ||
              JSON.stringify(grant.scopes) !== JSON.stringify(current.grant.scopes))
            throw new MemberApiError(409, 'context_changed')
        }
        const decision = await planMemberTurn(store, projectAgent, projectTools, this.projects.detail(project.id), sender,
          job, operationId, canNotify, grant.scopes.includes('tasks:assign'), allowSync, lifetime, verify)
        verify()
        const latest = authorize().projects.get(project.id)!
        if (latest.revision !== project.revision) {
          // Keep unrelated members' concurrent updates independent. Recheck the exact
          // selected task and all routing facts before committing against the latest board.
          const target = decision.task
          const changed = target && JSON.stringify(target) !== JSON.stringify(latest.tasks.find(t => t.id === target.id))
          const catalog = (p: Project) => p.tasks.map(t => [t.id, t.ownerId, t.title])
          if (!decision.tool || changed || JSON.stringify(catalog(project)) !== JSON.stringify(catalog(latest)))
            return finish('needs_input', '项目或任务已变化，请核对后重试。')
        }
        if (decision.suggestion) {
          const suggestion = decision.suggestion
          return store.atomic(() => {
            const name = shareSuggestion(store, grant, this.projects.detail(latest.id), job, suggestion)
            finish('applied', '已将建议放入' + name + '的项目收件箱，对方下次同步时可获取。',
              { tool: 'project.suggest', recipientId: suggestion.recipientId })
          })
        }
        if (!decision.tool) return finish(decision.needsInput ? 'needs_input' : 'answered', decision.reply || '请确认任务和具体操作。')
        if (project.status === 'completed') return finish('rejected', '项目已完成。')
        const { tool, task, args, restricted } = decision
        if (tool === 'progress.record') {
          const body = report.parse({ summary: args.summary, blocker: args.blocker || undefined, workStarted: args.workStarted,
            notify: decision.privateTurn ? 'private' : job.notify, expectedProjectRevision: latest.revision })
          store.atomic(() => this.apply(operationId, grant, latest, task!, body, allowSync))
          return
        }
        const waiting = store.atomic(() => this.execute(operationId, grant, latest, job, tool, args, task, restricted))
        if (waiting) {
          // An accepted event is durable. A transient receipt failure must never roll back its attachments.
          try {
            await this.host.effects.idle('project-events')
            this.resolveEvent(operationId, grant.agentId, project.id, waiting)
          } catch { throw new Later() }
        }
        return
      }
      const own = (p: Project) => p.tasks.filter(t => t.ownerId === grant.memberId && (!job.taskId || t.id === job.taskId))
      const tasks = own(project)
      if (job.taskId && !tasks.length) return finish('rejected', '任务已转交或不可用。')
      const decision = await interpretMemberMessage(planner, job.text, job.intent === 'ask' ? 'ask' : 'apply', tasks,
        job.intent !== 'ask' && job.notify !== 'private' && grant.scopes.includes('group:notify'), lifetime, project.name, sender)
      lifetime.throwIfAborted()
      const current = authorize()
      const latest = current.projects.get(projectId)!
      if (latest.revision !== project.revision && (latest.status !== project.status || latest.name !== project.name ||
          latest.dingTalkGroup !== project.dingTalkGroup || JSON.stringify(own(latest)) !== JSON.stringify(tasks)))
        return finish('needs_input', '项目已变更，请重新确认任务后再提交。')
      if (decision.action !== 'progress') return finish(decision.action, decision.reply)
      const task = own(latest).find(t => t.id === decision.taskId)
      if (job.intent === 'ask' || !task || !decision.summary)
        return finish('needs_input', '请确认要更新的本人任务及具体进展。')
      const body = report.parse({ summary: decision.summary, blocker: decision.blocker || undefined,
        notify: decision.private ? 'private' : job.notify, workStarted: decision.workStarted, expectedProjectRevision: latest.revision })
      store.atomic(() => this.apply(operationId, current.grant, latest, task, body, allowSync && syncScope(latest) === syncScope(project)))
    } catch (error) {
      if (lifetime.aborted || error instanceof Later) throw error
      if (error instanceof ProjectError) return finish('needs_input', error.message.slice(0, 500))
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
    delete parsed.pendingEvent
    if (parsed.business.tool === 'project.suggest' || parsed.business.tool === 'project.create') return { ...parsed, groupDelivery: { state: 'not_required' } }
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
      reply: (operation.reply?.replace(/([^。！？])$/u, '$1。') ?? '进展已保存。') + reply }
  }
}
