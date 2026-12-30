/** Project planning records share the runtime store. Execution authority stays with the Engine. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { latestReport, type ReportState, type Ticket } from '../core/model.ts'
import { key } from '../core/ids.ts'
import { ticketStage, type TicketStage } from '../core/stage.ts'
import { workerSessionId } from '../executor/dsh.ts'
import { KV, type Family } from '../kv.ts'
import type { Health } from '../sources/host.ts'
import type { ProgressFile } from './progress-files.ts'
import type { Store } from './store.ts'
import type { ExecutorLoad } from './views/tickets.ts'
import { currentReview, deliveryScopeChanged, nextDelivery, type DeliveryEvidence, type ProjectReview, type ReviewEntry, type ReviewOutcome } from './project-deliveries.ts'
import { DailyProgressSchedule, TrackingSchedule } from './tracking-schedule.ts'
import { isProjectAgent, projectAgentAccount } from './project-member.ts'

const title = z.string().trim().min(1).max(200)
const description = z.string().trim().max(8000)
const longText = z.string().trim().max(26_000)
const id = z.string().min(1).max(128)
export const ProjectRepository = z.string().trim().transform(value => {
  const url = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/?$/i.exec(value)
  return url ? url[1]!.replace(/\.git$/i, '') : value
}).pipe(z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/, 'owner/name')
  .refine(value => !/\/\.{1,2}$/.test(value), 'owner/name').transform(value => value.toLowerCase()))
const ids = z.array(id).max(100)
const dueDate = z.iso.date().nullable()
const issue = z.string().trim().transform((url, ctx) => {
  const parsed = githubIssueUrl(url)
  if (parsed) return parsed
  ctx.addIssue({ code: 'custom', message: 'Use a GitHub issue URL such as https://github.com/owner/repo/issues/42' })
  return z.NEVER
}).nullable()

export function githubIssueUrl(url: string): string | undefined {
  const match = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/issues\/([1-9]\d*)\/?(?:#[\w-]+)?$/i.exec(url)
  if (match && !/\/\.{1,2}$/.test(match[1]!) && Number.isSafeInteger(Number(match[2])))
    return `https://github.com/${match[1]!.toLowerCase()}/issues/${match[2]}`
}

const account = z.strictObject({
  provider: z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9-]{0,31}$/),
  scope: z.string().trim().max(128),
  accountId: z.string().trim().min(1).max(128),
})
export const MemberInput = z.strictObject({ name: title, accounts: z.array(account).max(10).default([]) })
export type MemberInput = z.input<typeof MemberInput>
export type Member = z.output<typeof MemberInput> & { id: string }

export const ProjectInput = z.strictObject({
  name: title, description: description.default(''), objective: description.default(''),
  status: z.enum(['planning', 'active', 'paused', 'completed', 'archived']).default('active'),
  repository: ProjectRepository.nullable().optional(),
  dingTalkGroup: z.string().trim().min(1).max(300).nullable().optional(),
  feishuChatId: z.string().trim().max(300).regex(/^oc_[a-zA-Z0-9]+$/).nullable().optional(),
  conversationBindings: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), z.string().trim().min(1).max(300)).optional(),
  autoAdvance: z.boolean().optional(),
  agentSync: z.boolean().optional(),
  tracking: TrackingSchedule.nullable().optional(),
  dailyProgress: DailyProgressSchedule.nullable().optional(),
})
export type ProjectInput = z.input<typeof ProjectInput>
// Initial membership belongs to registration only. Later edits must use the checked member operations.
export const ProjectRegistration = ProjectInput.extend({ memberIds: ids.optional(), teamId: id.optional() })
export type ProjectRegistration = z.input<typeof ProjectRegistration>
const Priority = z.enum(['do', 'schedule', 'delegate', 'eliminate'])
export type ProjectPriority = z.infer<typeof Priority>
const defaultPriority = 'eliminate' as const
export const TaskInput = z.strictObject({
  title, description: longText.default(''), status: z.enum(['todo', 'in-progress', 'in-review', 'done', 'cancelled']).default('todo'),
  ownerId: id.nullable().default(null), milestoneId: id.nullable().default(null), blockedBy: ids.default([]),
  dueDate: dueDate.default(null), acceptance: longText.default(''), issueUrl: issue.default(null), ticketId: id.nullable().default(null),
  priority: Priority.default(defaultPriority),
  // Existing API clients and saved tasks may still have the old execution model.
  executionMode: z.enum(['manual', 'agent']).nullable().optional(),
  issueRole: z.enum(['reference', 'resolve']).optional(),
  deliveryMode: z.enum(['report', 'pull-request']).optional(),
  pullRequestUrl: z.string().regex(/^https:\/\/github\.com\/[\w-]+\/[\w.-]+\/pull\/[1-9]\d*$/).nullable().optional(),
  targetBranch: z.string().trim().min(1).max(200).nullable().optional(),
})
const MilestoneInput = z.strictObject({
  title, dueDate: dueDate.default(null), status: z.enum(['open', 'done', 'cancelled']).default('open'),
})
const DecisionInput = z.strictObject({
  question: z.string().trim().min(1).max(500), context: longText.default(''), answer: description.default(''), taskId: id.nullable().default(null),
})
export const ProjectChange = z.strictObject({
  revision: z.number().int().nonnegative(),
  change: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('project'), value: ProjectInput }),
    z.strictObject({ kind: z.literal('add-member'), memberId: id }),
    z.strictObject({ kind: z.literal('add-agent') }),
    z.strictObject({ kind: z.literal('new-member'), value: MemberInput }),
    z.strictObject({ kind: z.literal('remove-member'), memberId: id }),
    z.strictObject({ kind: z.literal('task'), id: id.optional(), value: TaskInput }),
    z.strictObject({ kind: z.literal('task-status'), id, status: TaskInput.shape.status.removeDefault() }),
    z.strictObject({ kind: z.literal('task-cancel'), id, reason: z.string().trim().min(1).max(2000) }),
    z.strictObject({ kind: z.literal('task-priority'), id, priority: Priority }),
    z.strictObject({ kind: z.literal('task-ticket'), id, ticketId: id.nullable() }),
    z.strictObject({ kind: z.literal('milestone'), id: id.optional(), value: MilestoneInput }),
    z.strictObject({ kind: z.literal('decision'), id: id.optional(), value: DecisionInput }),
  ]),
})
export type ProjectChange = z.input<typeof ProjectChange>
export const ProgressInput = z.strictObject({
  summary: z.string().trim().min(1).max(4000),
  blocker: z.string().trim().min(1).max(2000).optional(),
  links: z.array(z.url({ protocol: /^https?$/ }).max(2000)).max(10).default([]),
  corrects: id.optional(),
  workStarted: z.boolean().optional().describe('Use true only for a report of actual work on the task or a result already produced.'),
})
export type ProgressInput = z.input<typeof ProgressInput>
export interface ProgressOrigin { actorId: string | null; source: string; messageId: string; original?: string; files?: ProgressFile[]; teamVisible?: boolean }
export type TaskProgress = z.output<typeof ProgressInput> & ProgressOrigin & { id: string; author: string; at: string; reportedFor?: string }
export function effectiveProgress(entries: readonly TaskProgress[] = []): TaskProgress[] {
  const corrected = new Set(entries.map(entry => entry.corrects))
  return entries.filter(entry => !corrected.has(entry.id))
}
export type ProjectTask = Omit<z.output<typeof TaskInput>, 'executionMode'> & {
  id: string; createdAt: string; updatedAt: string; completedAt: string | null; executionMode?: 'manual' | 'agent' | null
  executionStartedAt?: string
  pendingWorkStart?: string
  cancellation?: { reason: string; at: string }
  deliveryVersion?: number
  reviews?: ProjectReview[]
  reviewOf?: { taskId: string; reviewId: string; version: number }
  progress?: TaskProgress[]
}
export type ProjectMilestone = z.output<typeof MilestoneInput> & { id: string }
export type ProjectEvidence = { triggerId: string; source?: string; messageId?: string; memberId?: string; name: string; at: string }
export type ProjectMeetingReply = ProjectEvidence & { text: string }
export type ProjectDecision = z.output<typeof DecisionInput> & {
  id: string; answeredAt: string | null; meetingSource?: ProjectEvidence; meetingReplies?: ProjectMeetingReply[]; initialMeeting?: true
}
export const TeamRegistration = z.strictObject({
  name: title, sourceId: id, projects: z.array(z.strictObject({ id, revision: z.number().int().nonnegative() })).min(1).max(100),
  mode: z.enum(['preview', 'apply']), groupCreatorIds: ids.optional(),
})
export type TeamRegistration = z.output<typeof TeamRegistration>
export const TeamRestore = z.strictObject({ teamId: id, projects: z.array(TeamRegistration.shape.projects.element).min(1) })
export type TeamRestore = z.output<typeof TeamRestore>
type SharedSettings = Pick<z.output<typeof ProjectInput>, 'dingTalkGroup' | 'dailyProgress' | 'tracking' | 'agentSync'>
export interface ProjectTeam extends SharedSettings {
  id: string; name: string; memberIds: string[]; sourceId: string
  groupCreatorIds: string[]
  initial: Record<string, SharedSettings>
}
export type TeamPreview = { name: string; teamId?: string; memberCount: number; projectNames: string[]; openTasks: number; reminders?: string[] }
const shared = (p: SharedSettings) => ({ dingTalkGroup: p.dingTalkGroup ?? null, dailyProgress: p.dailyProgress ?? null,
  tracking: p.tracking ?? null, agentSync: p.agentSync ?? false })
export type Project = z.output<typeof ProjectInput> & {
  teamId?: string; teamName?: string; participantIds?: string[]
  id: string; revision: number; createdAt: string; updatedAt: string; memberIds: string[]
  repositoryLinkedAt?: string
  /** Historical reference retained for projects created before Issues moved to tasks. */
  issueUrl: string | null
  tasks: ProjectTask[]; milestones: ProjectMilestone[]; decisions: ProjectDecision[]
}
export type ProjectSummary = Omit<Project, 'tasks' | 'milestones' | 'decisions' | 'memberIds'> & {
  taskCount: number; completedCount: number; memberCount: number; pendingCount: number
}
export type ProjectDetail = Project & {
  members: Member[]
  tickets: ProjectTicket[]
}
export type ProjectTicket = TicketStage & { id: string; title: string; updatedAt: string; ended: boolean; issueUrl: string | null;
  taskId: string | null; summary: string; reportState: ReportState | null;
  question: string | null; answerSubmitted?: boolean; pullUrls: string[]; runner?: string }
export type ProjectExecution = {
  state: 'planning' | 'setup' | 'paused' | 'source-off' | 'ready'; repository?: string
  taskCancellationAvailable?: boolean
  agent?: { main: 'idle' | 'running' | 'unavailable'; health?: Health; load: ExecutorLoad & { maxWorkers: number } }
  connections?: { dingtalk?: Health; github?: Health }
  github?: { authenticated: boolean; watchingRepository: boolean; repositories?: GithubWatchStatus[] }
  planner?: string
}
export type GithubWatchStatus = { repository: string; configured: boolean; projects: number; health: Health }

/** A project operation that was invalid, missing, or conflicted with existing state. */
export class ProjectError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, message: string) { super(message) }
}

const isoNow = () => new Date().toISOString()
const MEETING_QUESTION = '确认会议纪要和任务分工'
const isMeeting = (decision: ProjectDecision) => decision.meetingReplies !== undefined
  || decision.question === MEETING_QUESTION && decision.context.startsWith('项目会议纪要')
const active = (task: Pick<ProjectTask, 'status'>) => task.status !== 'done' && task.status !== 'cancelled'
const canBeginWork = (project: Pick<Project, 'status'>) => project.status === 'planning' || project.status === 'active'
const needsStartEvidence = (project: Project, task: ProjectTask) => !task.reviewOf &&
  (task.status === 'todo' || (task.status === 'in-progress' && project.status === 'planning'))
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name)
const accountKey = ({ provider, scope, accountId }: Member['accounts'][number]) => JSON.stringify([provider, scope, accountId])

function requireRecord<T extends { id: string }>(items: T[], key: string, label: string): T {
  const item = items.find(value => value.id === key)
  if (!item) throw new ProjectError(404, `${label} not found`)
  return item
}

/** Reject references outside the project and dependency cycles. */
export function validateDependencies(tasks: ProjectTask[], changed: ProjectTask): void {
  const entries = new Map(tasks.map(task => [task.id, task]))
  const pending = [...changed.blockedBy]
  const seen = new Set<string>()
  while (pending.length) {
    const key = pending.pop()!
    if (key === changed.id) throw new ProjectError(400, 'Task dependencies cannot form a cycle')
    if (seen.has(key)) continue
    seen.add(key)
    const task = entries.get(key)
    if (!task) throw new ProjectError(400, 'Dependencies must be tasks in this project')
    pending.push(...task.blockedBy)
  }
}

/** Owns the planning aggregates and checks every change against the current project revision. */
export class Projects {
  constructor(private readonly store: Store) {}

  private records<T>(family: Family<T, [string]>): T[] {
    return this.store.keys(family).flatMap(key => this.store.get(key) ?? [])
  }

  list(): ProjectSummary[] {
    return this.records(KV.projects.project).map(({ tasks, milestones: _milestones, decisions, memberIds, dingTalkGroup: _group, feishuChatId: _feishu, ...project }) => ({
      ...project, taskCount: tasks.filter(task => task.status !== 'cancelled').length,
      completedCount: tasks.filter(task => task.status === 'done').length,
      memberCount: memberIds.length, pendingCount: decisions.filter(decision => !decision.answeredAt).length,
    })).sort(byName)
  }

  members(): Member[] { return this.records(KV.projects.member).sort(byName) }

  ensureProjectAgent(): Member {
    return this.store.atomic(() => this.members().find(isProjectAgent) ??
      this.saveMember({ name: 'Agent', accounts: [projectAgentAccount] }))
  }

  repositoryBindings(): { repository: string; since: string }[] {
    return this.records(KV.projects.project).flatMap(project => project.repository && project.status !== 'archived'
      ? [{ repository: project.repository, since: project.repositoryLinkedAt ?? project.createdAt }] : [])
  }

  team(id: string) { return this.store.get(KV.projects.team(id)) }

  teamProjects(id: string) {
    return this.records(KV.projects.project).filter(p => p.teamId === id && p.status !== 'archived').sort(byName)
  }

  teamForGroup(group: string) {
    return this.records(KV.projects.team).find(team => team.dingTalkGroup === group)
  }

  /** A local operator explicitly chooses the projects that will share a roster and group. */
  registerTeam(input: TeamRegistration): TeamPreview {
    return this.store.atomic(() => {
      const projects = input.projects.map(row => this.atRevision(row.id, row.revision))
      const source = projects.find(p => p.id === input.sourceId)
      if (!source?.dingTalkGroup || source.status !== 'active') throw new ProjectError(400, '请选择已绑定钉钉群的活跃项目作为团队设置来源。')
      const normalize = (name: string) => name.normalize('NFKC').toLowerCase().trim()
      if (projects.some(p => p.teamId || p.status === 'archived' || p.dingTalkGroup && p.id !== source.id ||
        p.feishuChatId || Object.keys(p.conversationBindings ?? {}).length))
        throw new ProjectError(409, '所选项目已归档、已加入团队或绑定了其他群。')
      if (new Set(projects.map(p => normalize(p.name))).size !== projects.length)
        throw new ProjectError(409, '请勿重复选择项目，团队内的项目名称须唯一。')
      const memberIds = source.memberIds.filter(id => !isProjectAgent(this.store.get(KV.projects.member(id))))
      if (!memberIds.length || projects.some(p => p.memberIds.some(id =>
        !memberIds.includes(id) && !isProjectAgent(this.store.get(KV.projects.member(id))))))
        throw new ProjectError(409, '请先在来源项目中核对完整团队名册。')
      const groupCreatorIds = [...new Set(input.groupCreatorIds)]
      if (groupCreatorIds.some(id => !memberIds.includes(id))) throw new ProjectError(400, '群建项权限只能授予团队成员。')
      const preview: TeamPreview = { name: input.name, memberCount: memberIds.length, projectNames: projects.map(p => p.name),
        openTasks: projects.reduce((n, p) => n + p.tasks.filter(active).length, 0) }
      if (input.mode === 'preview') return preview
      const team: ProjectTeam = { ...shared(source), id: randomUUID(), sourceId: source.id, name: input.name, memberIds,
        agentSync: true, groupCreatorIds, initial: Object.fromEntries(projects.map(p => [p.id, shared(p)])) }
      this.store.set(KV.projects.team(team.id), team)
      for (const project of projects) {
        project.participantIds = project.memberIds.filter(id => memberIds.includes(id))
        this.projectTeam(project, team)
        this.save(project)
      }
      return { ...preview, teamId: team.id }
    })
  }

  setGroupCreator(teamId: string, memberId: string, enabled: boolean) {
    return this.store.atomic(() => {
      const team = this.team(teamId)
      if (!team || !team.memberIds.includes(memberId)) throw new ProjectError(404, '请先核对团队成员。')
      const permissions = new Set(team.groupCreatorIds)
      if (enabled) permissions.add(memberId)
      else permissions.delete(memberId)
      team.groupCreatorIds = [...permissions]
      this.store.set(KV.projects.team(teamId), team)
      return { enabled }
    })
  }

  /** Undo the shared configuration without reverting any work recorded while the team was active. */
  restoreTeam(input: TeamRestore) {
    return this.store.atomic(() => {
      const team = this.team(input.teamId)
      if (!team) throw new ProjectError(404, '团队不存在。')
      const projects = this.records(KV.projects.project).filter(p => p.teamId === team.id)
      const revisions = new Map(input.projects.map(p => [p.id, p.revision]))
      if (projects.length !== revisions.size || projects.some(p => revisions.get(p.id) !== p.revision))
        throw new ProjectError(409, '团队项目发生变化，请刷新后重新确认。')
      for (const p of projects) {
        const settings = team.initial[p.id] ?? shared({})
        this.checkDingTalkGroup(settings.dingTalkGroup, p.id, team.id)
        Object.assign(p, settings)
        if (p.id !== team.sourceId) p.memberIds = p.memberIds.filter(id => p.participantIds?.includes(id) ||
          isProjectAgent(this.store.get(KV.projects.member(id))))
        delete p.teamId
        delete p.teamName
        delete p.participantIds
        this.save(p)
      }
      this.store.delete(KV.projects.team(team.id))
      return { restored: projects.length }
    })
  }

  /** Keep checked projections for existing tools. Membership changes happen in one transaction. */
  private projectTeam(project: Project, team: ProjectTeam) {
    Object.assign(project, shared(team), { teamId: team.id, teamName: team.name })
    const agents = project.memberIds.filter(id => isProjectAgent(this.store.get(KV.projects.member(id))))
    project.memberIds = [...team.memberIds, ...agents]
    project.participantIds = (project.participantIds ?? []).filter(id => team.memberIds.includes(id))
  }

  private updateTeam(project: Project, old: Project) {
    if (!project.teamId) return
    const team = this.team(project.teamId)!
    if (project.feishuChatId || Object.keys(project.conversationBindings ?? {}).length || !project.dingTalkGroup)
      throw new ProjectError(409, '团队项目须保留团队群绑定。')
    const members = project.memberIds.filter(id => !isProjectAgent(this.store.get(KV.projects.member(id))))
    if (JSON.stringify(shared(project)) === JSON.stringify(shared(old)) &&
      JSON.stringify(members) === JSON.stringify(team.memberIds)) return
    const removed = team.memberIds.filter(id => !members.includes(id))
    if (!members.length) throw new ProjectError(409, '请至少保留一名团队成员。')
    const peers = this.records(KV.projects.project).filter(p => p.teamId === team.id && p.id !== project.id)
    if (peers.some(p => p.status !== 'archived' && p.tasks.some(t => t.ownerId && removed.includes(t.ownerId) && active(t))))
      throw new ProjectError(409, '请先移交该成员在团队其他项目中的未完成任务。')
    team.groupCreatorIds = team.groupCreatorIds.filter(id => members.includes(id))
    Object.assign(team, shared(project), { memberIds: members })
    this.store.set(KV.projects.team(team.id), team)
    this.projectTeam(project, team)
    for (const peer of peers) {
      this.projectTeam(peer, team)
      this.save(peer)
    }
  }

  forDingTalkGroup(group: string): { id: string; repository: string | null } | undefined {
    const project = this.records(KV.projects.project).find(project => !project.teamId && project.dingTalkGroup === group && project.status !== 'archived')
    return project && { id: project.id, repository: project.repository ?? null }
  }

  forFeishuChat(chatId: string): Project | undefined {
    return this.records(KV.projects.project).find(project => project.feishuChatId === chatId && project.status !== 'archived')
  }

  private checkFeishuChat(chatId?: string | null, projectId?: string): void {
    if (chatId && this.records(KV.projects.project).some(project => project.id !== projectId && project.feishuChatId === chatId))
      throw new ProjectError(409, 'This Feishu chat is already linked to another project')
  }

  private checkDingTalkGroup(group?: string | null, projectId?: string, teamId?: string): void {
    if (group && this.records(KV.projects.project).some(project => project.id !== projectId && (!teamId || project.teamId !== teamId) && project.dingTalkGroup === group))
      throw new ProjectError(409, 'This DingTalk group is already linked to another project')
  }

  private checkConversationBindings(bindings: Project['conversationBindings'], projectId?: string): void {
    if (!bindings) return
    if ('dingtalk' in bindings || 'feishu' in bindings || 'request' in bindings)
      throw new ProjectError(400, '请使用钉钉或飞书的现有群绑定字段。')
    for (const project of this.records(KV.projects.project)) {
      if (project.id !== projectId && Object.entries(bindings).some(([source, address]) => project.conversationBindings?.[source] === address))
        throw new ProjectError(409, '群会话已经绑定到其他项目。')
    }
  }

  memberForAccount(projectId: string, provider: string, scope: string, accountId: string): Member | undefined {
    const project = this.require(projectId)
    const member = this.directoryMemberForAccount(provider, scope, accountId)
    return member && project.memberIds.includes(member.id) ? member : undefined
  }

  directoryMemberForAccount(provider: string, scope: string, accountId: string): Member | undefined {
    const key = accountKey({ provider, scope, accountId })
    return this.members().find(member => member.accounts.some(account => accountKey(account) === key))
  }

  registerDingTalkSender(corpId: string, staffId: string, name: string): { member: Member; added: boolean } {
    return this.registerAccountSender('dingtalk', corpId, staffId, name)
  }

  registerAccountSender(provider: string, scope: string, accountId: string, name: string): { member: Member; added: boolean } {
    return this.store.atomic(() => {
      const existing = this.directoryMemberForAccount(provider, scope, accountId)
      return existing ? { member: existing, added: false } : { added: true,
        member: this.saveMember(MemberInput.parse({ name, accounts: [{ provider, scope, accountId }] })) }
    })
  }

  addDingTalkSender(projectId: string, corpId: string, staffId: string, name: string): { projectName: string; added: boolean } {
    return this.addAccountSender(projectId, 'dingtalk', corpId, staffId, name)
  }

  /** Enroll a sender observed by the configured project group, using the platform identity across projects. */
  addAccountSender(projectId: string, provider: string, scope: string, accountId: string, name: string): { projectName: string; added: boolean } {
    return this.store.atomic(() => {
      const project = this.require(projectId)
      const { member } = this.registerAccountSender(provider, scope, accountId, name)
      if (project.memberIds.includes(member.id)) return { projectName: project.name, added: false }
      if (project.teamId) throw new ProjectError(403, '请联系管理员加入团队名册。')
      project.memberIds.push(member.id)
      this.save(project)
      return { projectName: project.name, added: true }
    })
  }

  saveMeetingForReview(projectId: string, text: string, source?: ProjectEvidence, initialMeeting?: true): { id: string; name: string } {
    return this.store.atomic(() => {
      const project = this.require(projectId)
      const recorded = source && project.decisions.find(decision => decision.meetingSource?.triggerId === source.triggerId)
      if (recorded) return { id: recorded.id, name: project.name }
      const id = randomUUID()
      project.decisions.push({ id, question: MEETING_QUESTION, context: text,
        answer: '', taskId: null, answeredAt: null, meetingSource: source, meetingReplies: [], initialMeeting })
      this.save(project)
      return { id, name: project.name }
    })
  }

  meetingStatus(projectId: string) {
    const project = this.require(projectId)
    return { name: project.name, status: project.status, meeting: project.decisions.findLast(isMeeting), taskCount: project.tasks.length }
  }

  addMeetingReply(projectId: string, reply: ProjectMeetingReply, meetingId?: string): boolean {
    return this.store.atomic(() => {
      const project = this.require(projectId)
      const meeting = project.decisions.findLast(decision => isMeeting(decision) && (!meetingId || decision.id === meetingId))
      if (!meeting || meeting.meetingReplies?.some(previous => previous.triggerId === reply.triggerId)) return false
      meeting.meetingReplies ??= []
      meeting.meetingReplies.push(reply)
      this.save(project)
      return true
    })
  }

  saveMember(member: z.output<typeof MemberInput>, memberId?: string): Member {
    return this.store.atomic(() => {
      if (memberId && !this.store.get(KV.projects.member(memberId))) throw new ProjectError(404, 'Member not found')
      const keys = new Set(member.accounts.map(accountKey))
      if (keys.size !== member.accounts.length) throw new ProjectError(400, 'Remove duplicate external accounts')
      if (this.members().some(existing => existing.id !== memberId && existing.accounts.some(account => keys.has(accountKey(account)))))
        throw new ProjectError(409, 'An external account already belongs to another member')
      const saved = { ...member, id: memberId ?? randomUUID() }
      this.store.set(KV.projects.member(saved.id), saved)
      return saved
    })
  }

  /** Remove directory membership atomically across projects while retaining task and meeting history. */
  deleteMember(memberId: string): void {
    this.store.atomic(() => {
      const member = KV.projects.member(memberId)
      if (!this.store.get(member)) throw new ProjectError(404, 'Member not found')
      for (const snapshot of this.records(KV.projects.project)) {
        const project = this.require(snapshot.id)
        if (project.memberIds.includes(memberId)) this.change(project.id,
          { revision: project.revision, change: { kind: 'remove-member', memberId } })
      }
      this.store.delete(member)
    })
  }

  create(value: z.output<typeof ProjectRegistration>): ProjectDetail {
    return this.store.atomic(() => {
      const team = value.teamId && this.team(value.teamId)
      if (value.teamId && !team) throw new ProjectError(404, 'Team not found')
      if (team && (value.feishuChatId || value.dingTalkGroup && value.dingTalkGroup !== team.dingTalkGroup ||
        Object.keys(value.conversationBindings ?? {}).length)) throw new ProjectError(409, '新项目使用团队群绑定。')
      if (team && this.teamProjects(team.id).some(p => p.name.normalize('NFKC').toLowerCase() === value.name.normalize('NFKC').toLowerCase()))
        throw new ProjectError(409, '团队中已存在同名项目。')
      this.checkDingTalkGroup(value.dingTalkGroup, undefined, value.teamId)
      this.checkFeishuChat(value.feishuChatId)
      this.checkConversationBindings(value.conversationBindings)
      const at = isoNow()
      const memberIds = [...new Set(value.memberIds)]
      for (const memberId of memberIds) {
        const member = this.store.get(KV.projects.member(memberId))
        if (!member || isProjectAgent(member)) throw new ProjectError(400, 'Select existing team members')
      }
      const project: Project = { ...value, repository: value.repository ?? null, ...(value.repository && { repositoryLinkedAt: at }),
        issueUrl: null, id: randomUUID(), revision: 0, createdAt: at, updatedAt: at,
        memberIds, tasks: [], milestones: [], decisions: [] }
      if (team) {
        if (memberIds.some(id => !team.memberIds.includes(id))) throw new ProjectError(400, '请选择团队成员。')
        project.participantIds = memberIds
        this.projectTeam(project, team)
      }
      this.store.set(KV.projects.project(project.id), project)
      return this.detail(project.id)
    })
  }

  private require(projectId: string): Project {
    const project = this.store.get(KV.projects.project(projectId))
    if (!project) throw new ProjectError(404, 'Project not found')
    const decisions = project.decisions.map(decision => {
      if (!('taskDraft' in decision)) return decision
      const { taskDraft: _pilotDraft, ...meeting } = decision
      return meeting
    })
    return { ...project, repository: project.repository ?? null, decisions,
      tasks: project.tasks.map(task => ({ ...task, priority: task.priority ?? defaultPriority })) }
  }

  private atRevision(projectId: string, revision: number): Project {
    const project = this.require(projectId)
    if (revision !== project.revision) throw new ProjectError(409, 'Project changed. Reload before saving.')
    return project
  }

  private applyReportedStarts(project: Project, at: string): boolean {
    let changed = false
    for (const task of project.tasks) {
      if (!task.pendingWorkStart) continue
      if (project.status === 'paused' && task.status === 'todo') continue
      const report = effectiveProgress(task.progress).find(entry => entry.id === task.pendingWorkStart)
      delete task.pendingWorkStart
      changed = true
      if (canBeginWork(project) && needsStartEvidence(project, task) && report?.workStarted &&
          this.canReportStart(task, report, report.reportedFor)) {
        project.status = 'active'
        if (task.status === 'todo') this.markStarted(task, report.at, at)
      }
    }
    return changed
  }

  /** Apply authorized start evidence deferred by an older version, without replaying corrected or historical reports. */
  recoverReportedStarts(): void {
    this.store.atomic(() => {
      const at = isoNow()
      for (const project of this.records(KV.projects.project)) {
        if (this.applyReportedStarts(project, at)) this.save(project)
      }
    })
  }

  private save(project: Project): ProjectDetail {
    const at = isoNow()
    this.applyReportedStarts(project, at)
    if (project.teamId && project.participantIds) {
      for (const task of project.tasks) if (task.ownerId && project.memberIds.includes(task.ownerId) &&
        !project.participantIds.includes(task.ownerId) && !isProjectAgent(this.store.get(KV.projects.member(task.ownerId))))
        project.participantIds.push(task.ownerId)
    }
    project.revision++
    project.updatedAt = at
    this.store.set(KV.projects.project(project.id), project)
    return this.detail(project.id)
  }

  /** Append facts and apply an authorized report of actual work when the task can advance. */
  recordProgress(projectId: string, taskId: string, input: ProgressInput, origin: ProgressOrigin, reportedFor?: string | null): TaskProgress {
    return this.store.atomic(() => {
      const project = this.require(projectId)
      const task = requireRecord(project.tasks, taskId, 'Task')
      const member = origin.actorId && project.memberIds.includes(origin.actorId) && this.store.get(KV.projects.member(origin.actorId))
      if (!member && !(origin.actorId === null && origin.source === 'request')) throw new ProjectError(403, 'Only a project member can record progress')
      const history = task.progress ??= []
      const id = key('task-progress', projectId, taskId, origin.source, origin.messageId)
      const existing = history.find(item => item.id === id)
      if (existing) {
        if (existing.actorId !== origin.actorId) throw new ProjectError(409, 'This progress message ID already belongs to another author')
        return existing
      }
      const value = ProgressInput.parse(input)
      const prior = value.corrects ? requireRecord(history, value.corrects, 'Progress entry') : undefined
      if (prior) {
        if (prior.actorId !== origin.actorId) throw new ProjectError(403, 'Only the original author can correct this progress')
        if (history.some(item => item.corrects === prior.id)) throw new ProjectError(409, 'Correct the latest version of this progress entry')
      }
      if (reportedFor && (origin.actorId !== null || origin.source !== 'request' ||
        !project.memberIds.includes(reportedFor) || !this.store.get(KV.projects.member(reportedFor))))
        throw new ProjectError(400, '请为代录进展选择当前项目成员。')
      const subject = reportedFor === undefined ? prior?.reportedFor : reportedFor
      const { workStarted, ...facts } = value
      const confirmsStart = workStarted === true && needsStartEvidence(project, task) &&
        (canBeginWork(project) || project.status === 'paused') && this.canReportStart(task, origin, subject)
      const record: TaskProgress = { ...facts, ...origin, id, author: member ? member.name : '本地操作者', at: isoNow(),
        ...(confirmsStart && { workStarted: true }),
        ...(subject && { reportedFor: subject }) }
      history.push(record)
      if (confirmsStart) task.pendingWorkStart = record.id
      else if (prior?.id === task.pendingWorkStart) delete task.pendingWorkStart
      this.save(project)
      return record
    })
  }

  private canReportStart(task: ProjectTask, origin: ProgressOrigin, subject?: string | null): boolean {
    return origin.actorId === null ? origin.source === 'request' && (!subject || task.ownerId === subject) : task.ownerId === origin.actorId
  }

  /** Associate an Issue without changing task progress or replacing a person’s existing link. */
  linkIssue(projectId: string, taskId: string, repository: string, url: string, role: 'reference' | 'resolve' = 'reference'): boolean {
    return this.store.atomic(() => {
      const project = this.require(projectId)
      const task = requireRecord(project.tasks, taskId, 'Task')
      const issue = githubIssueUrl(url)
      if (!issue?.startsWith(`https://github.com/${repository}/issues/`) || project.repository !== repository) return false
      if (task.issueUrl) return task.issueUrl === issue
      if (project.tasks.some(item => item.issueUrl === issue)) return false
      task.issueUrl = issue
      task.issueRole = role
      this.save(project)
      return true
    })
  }

  private ticketView(ticket: Ticket, project?: Project): ProjectTicket {
    const trigger = this.store.triggers.get(ticket.origin.triggerId)
    const url = trigger?.url && githubIssueUrl(trigger.url)
    const local = typeof trigger?.meta.projectId === 'string' && trigger.meta.projectId === project?.id
    const pullUrls = (ticket.follows ?? []).flatMap(follow => {
      const thread = this.store.threads.get(follow.thread)
      const url = thread?.meta.url ?? this.store.read.firstTrigger(follow.thread)?.url
      return typeof url === 'string' && /^https:\/\/github\.com\/[\w-]+\/[\w.-]+\/pull\/\d+\/?$/i.test(url) ? [url] : []
    })
    const report = latestReport(ticket)
    const runner = this.store.get(KV.sessions.external(workerSessionId(ticket.id)))?.runner ?? trigger?.meta.runner
    const answerSubmitted = !!ticket.attention && ticket.inputs.some(input => input.kind === 'trigger' && input.human &&
      this.store.triggers.get(input.triggerId)?.meta.projectAttentionId === ticket.attention?.id)
    return { id: ticket.id, title: ticket.title, updatedAt: ticket.updatedAt, ended: !!ticket.ended, ...ticketStage(ticket), issueUrl: url || null,
      taskId: local && typeof trigger?.meta.projectTaskId === 'string' ? trigger.meta.projectTaskId : null,
      ...(typeof runner === 'string' && { runner }),
      summary: report?.summary ?? '', reportState: report?.state ?? null, question: ticket.attention?.question ?? null,
      ...(answerSubmitted && { answerSubmitted }), pullUrls: [...new Set(pullUrls)] }
  }

  recentTickets(): ProjectTicket[] { return this.store.tickets.list().slice(0, 50).map(ticket => this.ticketView(ticket)) }

  detail(projectId: string): ProjectDetail {
    const project = this.require(projectId)
    const members = project.memberIds.flatMap(memberId => this.store.get(KV.projects.member(memberId)) ?? []).sort(byName)
    const linkedTickets = new Set(project.tasks.flatMap(task => task.ticketId ?? []))
    return { ...project, members, tickets: this.store.tickets.list().flatMap(ticket => {
      const origin = this.store.triggers.get(ticket.origin.triggerId)
      if (!linkedTickets.has(ticket.id) && origin?.meta.projectId !== project.id) return []
      return [this.ticketView(ticket, project)]
    }) }
  }

  beginTask(projectId: string, taskId: string, revision: number, actorId: string | null = null): ProjectDetail {
    return this.store.atomic(() => {
      const project = this.atRevision(projectId, revision)
      const task = requireRecord(project.tasks, taskId, 'Task')
      if (actorId !== null && (!project.memberIds.includes(actorId) || task.ownerId !== actorId || task.executionMode === 'agent'))
        throw new ProjectError(403, '只有任务负责人可以在群里登记开工。')
      if (task.status === 'in-progress') {
        if (project.status !== 'planning') return this.detail(projectId)
        project.status = 'active'
        return this.save(project)
      }
      if (!canBeginWork(project) || task.status !== 'todo')
        throw new ProjectError(409, '只有待开工或推进中的项目可登记待办任务开工。')
      project.status = 'active'
      const at = isoNow()
      this.markStarted(task, at, at)
      return this.save(project)
    })
  }

  private markStarted(task: ProjectTask, startedAt: string, updatedAt: string): void {
    task.status = 'in-progress'
    task.executionStartedAt = startedAt
    task.updatedAt = updatedAt
  }

  /** For tasks queued while still To do, use the start of their own worker assignment as evidence. */
  recordExecutionStart(ticketId: string, assignmentId: string): void {
    this.store.atomic(() => {
      const ticket = this.store.tickets.get(ticketId)
      const assignment = ticket?.assignments.find(item => item.id === assignmentId && item.state === 'running')
      if (!ticket || !assignment?.startedAt) return
      const trigger = this.store.triggers.get(ticket.origin.triggerId)
      const projectId = trigger?.meta.projectId
      const taskId = trigger?.meta.projectTaskId
      if (typeof projectId !== 'string' || typeof taskId !== 'string') return
      const project = this.store.get(KV.projects.project(projectId))
      if (project?.status !== 'active') return
      const task = project.tasks.find(item => item.id === taskId)
      if (task?.status !== 'todo' || !task.executionStartedAt || task.ticketId !== ticketId) return
      this.markStarted(task, assignment.startedAt, isoNow())
      this.save(project)
    })
  }

  private advanceDelivery(project: Project, task: ProjectTask): void {
    const review = currentReview(task)
    const reviewTask = review?.taskId && project.tasks.find(item => item.id === review.taskId)
    if (review?.status === 'pending' && reviewTask && active(reviewTask)) {
      reviewTask.status = 'cancelled'
      reviewTask.updatedAt = isoNow()
    }
    nextDelivery(task)
  }

  /** Create the execution ticket and save its project link in the same transaction. */
  startTask(projectId: string, taskId: string, revision: number,
    start: (task: ProjectTask, repository: string | null, dependencies: ProjectTask[]) => string): ProjectDetail {
    return this.store.atomic(() => {
      const project = this.atRevision(projectId, revision)
      const task = requireRecord(project.tasks, taskId, 'Task')
      if (!canBeginWork(project) || !active(task) || task.status === 'in-review')
        throw new ProjectError(409, 'Only work in a planning or active project outside review can be started')
      const dependencies = task.blockedBy.flatMap(id => project.tasks.find(dependency => dependency.id === id) ?? [])
      if (dependencies.length !== task.blockedBy.length || dependencies.some(dependency => dependency.status !== 'done'))
        throw new ProjectError(409, 'Finish the task dependencies before starting execution')
      if (project.decisions.some(decision => decision.taskId === task.id && !decision.answeredAt))
        throw new ProjectError(409, 'Resolve the pending decision for this task before starting execution')
      if ((task.ticketId && this.store.tickets.get(task.ticketId)?.ended === undefined) || this.detail(projectId).tickets.some(item => item.taskId === taskId && !item.ended))
        throw new ProjectError(409, 'This task already has an open ticket')
      const ticketId = start(task, project.repository ?? null, dependencies)
      project.status = 'active'
      this.advanceDelivery(project, task)
      task.ticketId = ticketId
      if (task.executionMode !== undefined) task.status = 'in-progress'
      task.updatedAt = isoNow()
      task.executionStartedAt = task.updatedAt
      return this.save(project)
    })
  }

  /** Resolve a live ticket originally launched from this exact project task. */
  openTaskTicket(projectId: string, taskId: string, ticketId: string): Ticket {
    requireRecord(this.require(projectId).tasks, taskId, 'Task')
    const ticket = this.store.tickets.get(ticketId)
    const origin = ticket && this.store.triggers.get(ticket.origin.triggerId)
    if (!ticket || origin?.meta.projectId !== projectId || origin.meta.projectTaskId !== taskId)
      throw new ProjectError(404, 'Project task ticket not found')
    if (ticket.ended) throw new ProjectError(409, 'The ticket has already ended')
    return ticket
  }

  /** Captures an immutable review snapshot for the current delivery. Called by the ordered review event handler. */
  requestReview(projectId: string, taskId: string, evidence: DeliveryEvidence, at: string): ProjectDetail {
    return this.store.atomic(() => {
      const project = this.require(projectId)
      const task = requireRecord(project.tasks, taskId, 'Task')
      if (project.status === 'archived' || task.reviewOf || !['todo', 'in-progress', 'in-review'].includes(task.status))
        throw new ProjectError(409, '任务当前不能提交验收。')
      if (task.blockedBy.some(id => project.tasks.find(item => item.id === id)?.status !== 'done'))
        throw new ProjectError(409, '请先完成前置任务的验收。')
      if (this.detail(projectId).tickets.some(item => !item.ended && (item.id === task.ticketId || item.taskId === task.id)))
        throw new ProjectError(409, '当前执行尚未结束，暂不能提交验收。')
      if (currentReview(task)?.status === 'pending') throw new ProjectError(409, '本版交付已经在等待验收。')
      if (!task.deliveryVersion || currentReview(task)) this.advanceDelivery(project, task)
      const review: ProjectReview = { id: randomUUID(), version: task.deliveryVersion!, requestedAt: at, status: 'pending',
        requirements: { title: task.title, description: task.description, acceptance: task.acceptance, ownerId: task.ownerId }, evidence }
      ;(task.reviews ??= []).push(review)
      if (project.status === 'planning' && task.status !== 'in-review') project.status = 'active'
      task.status = 'in-review'; task.updatedAt = at; task.completedAt = null
      return this.save(project)
    })
  }

  /** Checks the recorder's authority and returns the authenticated member's name for the audit entry. */
  checkReviewActor(project: Pick<Project, 'memberIds' | 'tasks'>, task: ProjectTask, review: ProjectReview, actorId: string | null, outcome: ReviewOutcome,
    reviewerName?: string): string | undefined {
    if (actorId === null) return
    const actor = project.memberIds.includes(actorId) ? this.store.get(KV.projects.member(actorId)) : undefined
    if (!actor || isProjectAgent(actor)) throw new ProjectError(403, '请由人工项目成员记录验证。')
    const owner = task.ownerId === actorId
    if (reviewerName && !owner) throw new ProjectError(403, '请由任务负责人代录他人的验证结论或反馈。')
    const legacyReviewer = review.taskId && project.tasks.find(item => item.id === review.taskId)?.ownerId === actorId
    if (owner && outcome !== 'feedback' && task.executionMode !== 'agent' && !legacyReviewer &&
      (!reviewerName || reviewerName.toLowerCase() === actor.name.toLowerCase()))
      throw new ProjectError(403, '请找其他人验证，或填写实际验证人再代录。')
    return actor.name
  }

  /** Records feedback or settles exactly one current review, preserving the human evidence. */
  decideReview(projectId: string, taskId: string, reviewId: string, outcome: ReviewOutcome, decision: ReviewEntry): ProjectDetail {
    return this.store.atomic(() => {
      const project = this.require(projectId)
      const task = requireRecord(project.tasks, taskId, 'Task')
      const review = currentReview(task)
      if (project.status === 'archived' || task.status !== 'in-review' || !review || review.id !== reviewId || review.status !== 'pending')
        throw new ProjectError(409, '这次验收已结束或交付已更新，请查看当前交付。')
      const actorName = this.checkReviewActor(project, task, review, decision.actorId, outcome, decision.reviewerName)
      const entry = { ...decision, ...(actorName && { actorName }) }
      if (outcome === 'feedback') {
        ;(review.feedback ??= []).push(entry)
        task.updatedAt = decision.at
        return this.save(project)
      }
      const reviewTask = review.taskId ? requireRecord(project.tasks, review.taskId, 'Review task') : undefined
      if (reviewTask && !active(reviewTask)) throw new ProjectError(409, '当前验收任务已结束。')
      if (reviewTask?.blockedBy.some(id => project.tasks.find(item => item.id === id)?.status !== 'done'))
        throw new ProjectError(409, '请先完成验收任务的前置工作。')
      if (task.blockedBy.some(id => project.tasks.find(item => item.id === id)?.status !== 'done'))
        throw new ProjectError(409, '前置验收已经变化，请先核对依赖。')
      review.status = outcome; review.decision = entry
      if (reviewTask) {
        reviewTask.status = 'done'
        reviewTask.updatedAt = reviewTask.completedAt = decision.at
      }
      task.status = outcome === 'accepted' ? 'done' : 'in-progress'
      task.completedAt = outcome === 'accepted' ? decision.at : null
      task.updatedAt = decision.at
      if (outcome === 'rejected') task.executionStartedAt = decision.at
      return this.save(project)
    })
  }

  change(projectId: string, request: z.output<typeof ProjectChange>): ProjectDetail {
    return this.store.atomic(() => {
      const project = this.atRevision(projectId, request.revision)
      const before = { ...project }
      const { change } = request
      const at = isoNow()
      switch (change.kind) {
        case 'project':
          this.checkDingTalkGroup(change.value.dingTalkGroup, project.id, project.teamId)
          if (project.teamId && this.teamProjects(project.teamId).some(p => p.id !== project.id &&
            p.name.normalize('NFKC').toLowerCase() === change.value.name.normalize('NFKC').toLowerCase()))
            throw new ProjectError(409, '团队中已存在同名项目。')
          this.checkFeishuChat(change.value.feishuChatId, project.id)
          this.checkConversationBindings(change.value.conversationBindings, project.id)
          if (change.value.repository !== undefined && change.value.repository !== project.repository)
            project.repositoryLinkedAt = change.value.repository ? at : undefined
          for (const [key, value] of Object.entries(change.value)) {
            if (value !== undefined) Object.assign(project, { [key]: value })
          }
          break
        case 'new-member': project.memberIds.push(this.saveMember(change.value).id); break
        case 'add-agent': {
          const member = this.ensureProjectAgent()
          if (project.memberIds.includes(member.id)) return this.detail(projectId)
          project.memberIds.push(member.id)
          break
        }
        case 'add-member': {
          if (!this.store.get(KV.projects.member(change.memberId))) throw new ProjectError(404, 'Member not found')
          if (project.memberIds.includes(change.memberId)) return this.detail(projectId)
          project.memberIds.push(change.memberId)
          break
        }
        case 'remove-member': {
          if (project.tasks.some(task => task.ownerId === change.memberId && active(task)))
            throw new ProjectError(409, 'Reassign the member’s active tasks before removing them')
          project.memberIds = project.memberIds.filter(memberId => memberId !== change.memberId)
          break
        }
        case 'milestone': {
          if (change.id) Object.assign(requireRecord(project.milestones, change.id, 'Milestone'), change.value)
          else project.milestones.push({ ...change.value, id: randomUUID() })
          break
        }
        case 'decision': {
          const current = change.id ? requireRecord(project.decisions, change.id, 'Decision') : undefined
          if (change.value.taskId) requireRecord(project.tasks, change.value.taskId, 'Task')
          const answeredAt = change.value.answer ? current?.answer === change.value.answer ? current.answeredAt : at : null
          if (current) Object.assign(current, change.value, { answeredAt })
          else project.decisions.push({ ...change.value, id: randomUUID(), answeredAt })
          break
        }
        case 'task-cancel': {
          const task = requireRecord(project.tasks, change.id, 'Task')
          if (project.status === 'archived' || task.reviewOf || !active(task))
            throw new ProjectError(409, '该任务当前不能取消。')
          if (this.detail(projectId).tickets.some(ticket => !ticket.ended && (ticket.id === task.ticketId || ticket.taskId === task.id)))
            throw new ProjectError(409, '请先停止此任务的后台执行，再确认取消。')
          if (currentReview(task)?.status === 'pending') this.advanceDelivery(project, task)
          task.status = 'cancelled'
          task.cancellation = { reason: change.reason, at }
          task.updatedAt = at
          break
        }
        case 'task':
        case 'task-priority':
        case 'task-ticket':
        case 'task-status': {
          const current = change.id ? requireRecord(project.tasks, change.id, 'Task') : undefined
          const value = change.kind === 'task-status' ? { ...current!, status: change.status }
            : change.kind === 'task-ticket' ? { ...current!, ticketId: change.ticketId }
              : change.kind === 'task-priority' ? { ...current!, priority: change.priority } : change.value
          if (current?.executionMode !== undefined && value.executionMode === undefined && value.ownerId === current.ownerId)
            value.executionMode = current.executionMode
          if (current?.reviewOf && (value.blockedBy.includes(current.reviewOf.taskId) ||
            ['done', 'in-review', 'cancelled'].includes(value.status) && value.status !== current.status))
            throw new ProjectError(409, '请从验收任务的交付入口登记验收结果。')
          if (value.issueUrl && value.issueUrl !== current?.issueUrl) {
            const linked = project.tasks.find(task => task.id !== current?.id && task.issueUrl === value.issueUrl)
            if (linked) throw new ProjectError(409, `This GitHub Issue is already linked to “${linked.title}”`)
          }
          if ((value.issueRole === 'resolve' && value.issueUrl || value.deliveryMode === 'pull-request' || value.pullRequestUrl) && !project.repository)
            throw new ProjectError(400, 'Link the project repository before configuring repository delivery or Issue resolution')
          for (const url of [value.issueRole === 'resolve' ? value.issueUrl : null, value.pullRequestUrl])
            if (url && !url.toLowerCase().startsWith(`https://github.com/${project.repository}/`))
              throw new ProjectError(400, 'The repository resource must belong to this project repository')
          if (value.ownerId && !project.memberIds.includes(value.ownerId) && (value.ownerId !== current?.ownerId || active(value)))
            throw new ProjectError(400, 'The task owner must be a project member')
          if (value.milestoneId) requireRecord(project.milestones, value.milestoneId, 'Milestone')
          if (value.ticketId && !this.store.tickets.get(value.ticketId)) throw new ProjectError(404, 'Ticket not found')
          const executionStartedAt = value.status !== 'in-progress' ? undefined
            : current?.status === 'in-progress' && value.ticketId === current.ticketId ? current.executionStartedAt : at
          const task: ProjectTask = { ...value, id: current?.id ?? randomUUID(), blockedBy: [...new Set(value.blockedBy)], executionStartedAt,
            createdAt: current?.createdAt ?? at, updatedAt: at, completedAt: value.status === 'done' ? current?.completedAt ?? at : null }
          if (current?.deliveryVersion || current?.reviews?.length) {
            if (task.status === 'done' && current.status !== 'done') throw new ProjectError(409, '请通过当前交付的验收入口完成任务。')
            const changed = deliveryScopeChanged(current, task)
            if (changed && this.detail(projectId).tickets.some(item => !item.ended && (item.id === current.ticketId || item.taskId === current.id)))
              throw new ProjectError(409, '请先停止当前执行，再修改交付范围。')
            if (changed || task.status !== current.status || task.ticketId !== current.ticketId) {
              this.advanceDelivery(project, current)
              task.deliveryVersion = current.deliveryVersion
              task.reviews = current.reviews
              if (changed && task.status === 'in-review') task.status = 'in-progress'
              task.completedAt = task.status === 'done' && !changed ? task.completedAt : null
              if (changed && task.status === 'done') task.status = 'todo'
              task.executionStartedAt = at
            }
          }
          validateDependencies(project.tasks, task)
          const advances = !current || current.status !== task.status || JSON.stringify(current.blockedBy) !== JSON.stringify(task.blockedBy)
          if (advances && (task.status === 'done' || task.status === 'in-review') &&
            task.blockedBy.some(id => project.tasks.find(item => item.id === id)?.status !== 'done'))
            throw new ProjectError(409, 'Finish the task dependencies before advancing this task')
          if (current?.status === 'done' && task.status !== 'done' &&
            project.tasks.some(item => item.status !== 'todo' && item.status !== 'cancelled' && item.blockedBy.includes(task.id)))
            throw new ProjectError(409, 'Move dependent tasks back to To do before reopening this task')
          if (current) {
            if (current.pendingWorkStart && (task.status !== current.status ||
                task.ownerId !== current.ownerId || task.executionMode !== current.executionMode ||
                task.title !== current.title || task.description !== current.description))
              delete current.pendingWorkStart
            // New assignments replace the historical mode and its overloaded owner field.
            if (value.executionMode === undefined) delete current.executionMode
            Object.assign(current, task)
          }
          else project.tasks.push(task)
          break
        }
      }
      this.updateTeam(project, before)
      return this.save(project)
    })
  }
}
