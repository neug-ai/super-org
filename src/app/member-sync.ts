import { randomUUID } from 'node:crypto'
import { KV } from '../kv.ts'
import { mentions } from './member-routing.ts'
import type { Grant } from './member-grants.ts'
import { isProjectAgent } from './project-member.ts'
import { ProjectError, type Project, type ProjectDetail, type ProjectTask, type TaskProgress } from './projects.ts'
import type { Store } from './store.ts'

export function canSync(grant: Grant, project: Project) {
  return !!project.agentSync && project.status !== 'archived' && grant.projects.includes(project.id) &&
    project.memberIds.includes(grant.memberId) && grant.scopes.includes('tasks:manage') && grant.scopes.includes('tasks:read')
}

// Use the existing sequence for both device receipts and member deliveries. A delivery has its own
// opaque ID. It never joins to the sender's operation, chat, files or group notification.
const mailbox = (memberId: string) => 'member:' + memberId
type Payload = { type: 'project.joined' } | {
  type: 'project.progress' | 'project.suggestion'
  from: { memberId: string; name: string }
  summary: string
  taskId?: string
  taskTitle?: string
  status?: string
  blocker?: string
}

function deliver(store: Store, projectId: string, recipient: string, payload: Payload) {
  const id = randomUUID()
  store.db.prepare('INSERT INTO member_delivery (id, project, recipient, payload) VALUES (?,?,?,?)')
    .run(id, projectId, recipient, JSON.stringify({ ...payload, at: new Date().toISOString() }))
  store.db.prepare('INSERT INTO member_inbox(agent, operation, kind) VALUES (?,?,?)')
    .run(mailbox(recipient), id, payload.type)
}

export function initMemberSync(store: Store, lifetime: AbortSignal) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS member_delivery (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, recipient TEXT NOT NULL, payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS member_delivery_recipient ON member_delivery(project, recipient);
    CREATE TRIGGER IF NOT EXISTS member_delivery_removed AFTER DELETE ON member_delivery
    BEGIN
      DELETE FROM member_inbox WHERE agent = 'member:' || OLD.recipient AND operation = OLD.id AND kind = (OLD.payload ->> '$.type');
    END;
  `)
  const unobserve = store.observe(KV.projects.project, (current, previous) => {
    if (!current?.agentSync && !previous?.agentSync) return
    // API reports are distributed by the authenticated request handler. Board and IM
    // writes arrive here too. Only append new events, never replay old work on migration.
    if (current?.teamId && current.agentSync && previous?.teamId === current.teamId && current.status !== 'archived') {
      const offsets = new Map(previous.tasks.map(task => [task.id, task.progress?.length ?? 0]))
      for (const task of current.tasks) for (const entry of task.progress?.slice(offsets.get(task.id) ?? 0) ?? []) {
        const author = entry.reportedFor ?? entry.actorId
        if (!author || !current.memberIds.includes(author) || entry.source === 'member-api' || !teamVisible(entry)) continue
        const member = store.get(KV.projects.member(author))
        if (member && !isProjectAgent(member)) distribute(store, author, current, task, { ...entry, author: member.name })
      }
    }
    const before = new Set(previous?.agentSync ? previous.memberIds : [])
    const after = new Set(current?.agentSync ? current.memberIds : [])
    for (const id of before) {
      if (!after.has(id)) store.db.prepare('DELETE FROM member_delivery WHERE project = ? AND recipient = ?').run(previous!.id, id)
    }
    for (const id of after) {
      if (!before.has(id) && !isProjectAgent(store.get(KV.projects.member(id))))
        deliver(store, current!.id, id, { type: 'project.joined' })
    }
  })
  // A pending, failed or private decision must never be visible through the next
  // digest or an inbox before the group assessor has finished.
  const stopNotices = store.observe(KV.communication.notice, (current, previous) => {
    const team = current?.progress?.team
    const origin = current?.message.origin
    if (!team || !origin?.taskId || previous?.status !== 'pending' || current.status === 'pending' ||
      current.status !== 'rendered' && current.reason !== 'routine' && current.reason !== 'plan') return
    const project = store.get(KV.projects.project(origin.projectId))
    if (!project || project.teamId !== team.id || project.status === 'archived' ||
      JSON.stringify(project.memberIds) !== JSON.stringify(team.memberIds)) return
    const task = project.tasks.find(item => item.id === origin.taskId)
    const entry = task?.progress?.find(item => item.id === current.progress!.progressId)
    if (!task || !entry?.actorId || task.ownerId !== entry.actorId || entry.source !== 'member-api' ||
      entry.teamVisible !== false || !teamVisible({ ...entry, teamVisible: true })) return
    entry.teamVisible = true
    project.revision++
    project.updatedAt = new Date().toISOString()
    store.set(KV.projects.project(project.id), project)
    if (team.sync && project.agentSync) distribute(store, entry.actorId, project, task, entry)
  })
  lifetime.addEventListener('abort', () => { unobserve(); stopNotices() }, { once: true })
}

export function readInbox(store: Store, grant: Grant, projects: Map<string, Project>, after: number,
  result: (value: string) => object, projectId?: string) {
  const scope = [...projects.values()].filter(p => !projectId || p.id === projectId)
  const receipts = scope.map(p => p.id)
  if (!projectId) receipts.push('')
  const shared = scope.filter(p => canSync(grant, p)).map(p => p.id)
  const rows = store.db.prepare(`SELECT i.seq, i.kind, o.result, NULL AS payload, o.project FROM member_inbox i
    JOIN member_operation o ON o.id = i.operation WHERE i.agent = ? AND o.agent = ? AND o.member = ? AND i.seq > ?
    AND o.project IN (SELECT value FROM json_each(?))
    UNION ALL
    SELECT i.seq, i.kind, NULL, d.payload, d.project FROM member_inbox i
    JOIN member_delivery d ON d.id = i.operation WHERE i.agent = ? AND d.recipient = ? AND i.seq > ?
    AND d.project IN (SELECT value FROM json_each(?))
    ORDER BY seq LIMIT 50`)
    .all(grant.agentId, grant.agentId, grant.memberId, after, JSON.stringify(receipts),
      mailbox(grant.memberId), grant.memberId, after, JSON.stringify(shared))
  const events = rows.map(row => ({ eventId: String(row.seq), type: row.kind,
    ...(row.payload ? { projectId: row.project, projectName: projects.get(String(row.project))!.name,
      ...JSON.parse(String(row.payload)) } : result(String(row.result))) }))
  return { events, nextCursor: events.at(-1)?.eventId ?? String(after) }
}

const unsafe = /@|:\/\/|(?:^|\s)[/~\\]|[A-Za-z]:\\|(?:bearer\s+|-----begin )|(?:token|password|secret|api[_-]?key|口令|密钥|密码)\s*[:=：]|[\w-]{32,}|```/iu

export function teamVisible(entry: TaskProgress) {
  return (entry.source === 'member-api' ? entry.teamVisible === true : entry.teamVisible !== false) &&
    !unsafe.test(entry.summary) && !unsafe.test(entry.blocker ?? '')
}

export function shareProgress(store: Store, grant: Grant, project: Project, task: ProjectTask, entry: TaskProgress) {
  if (!canSync(grant, project) || unsafe.test(entry.summary) || entry.blocker && unsafe.test(entry.blocker)) return 0
  return distribute(store, grant.memberId, project, task, entry)
}

function distribute(store: Store, author: string, project: Project, task: ProjectTask, entry: TaskProgress) {
  let recipients = 0
  for (const id of project.memberIds) {
    if (id === author || isProjectAgent(store.get(KV.projects.member(id)))) continue
    recipients++
    deliver(store, project.id, id, { type: 'project.progress', from: { memberId: author, name: entry.author },
      taskId: task.id, taskTitle: task.title, status: task.status, summary: entry.summary, blocker: entry.blocker })
  }
  return recipients
}

export interface Suggestion { recipientId: string; summary: string; taskId?: string }

/** Validate the planner's selection against fresh membership and evidence in this turn alone. */
export function shareSuggestion(store: Store, grant: Grant, project: ProjectDetail,
  input: { text: string; taskId?: string }, suggestion: Suggestion) {
  const { recipientId, summary, taskId } = suggestion
  const humans = project.members.filter(m => !isProjectAgent(m))
  const recipient = humans.find(m => m.id === recipientId)
  const sender = humans.find(m => m.id === grant.memberId)
  if (!canSync(grant, project) || !sender || !recipient || sender.id === recipientId || project.status === 'completed')
    throw new ProjectError(403, '请指定当前项目内的其他成员。')
  if (!input.text.includes(summary) || unsafe.test(summary))
    throw new ProjectError(400, '请提供一段可直接分享的建议，去掉敏感信息、链接和本地路径。')
  const named = humans.filter(m => m.id !== sender.id && mentions(input.text, m.name))
  const task = project.tasks.find(t => t.id === taskId)
  if (input.taskId && input.taskId !== taskId || taskId && (!task || task.ownerId !== recipient.id))
    throw new ProjectError(400, '请核对任务与接收人。')
  const titled = project.tasks.filter(t => mentions(input.text, t.title))
  const byOwner = task && (input.taskId === task.id || titled.length === 1 && titled[0]!.id === task.id)
  if (named.length ? named.length !== 1 || named[0]!.id !== recipient.id : !byOwner)
    throw new ProjectError(400, '请明确要同步给哪一位成员，或给出唯一的任务名称。')
  deliver(store, project.id, recipient.id, { type: 'project.suggestion',
    from: { memberId: sender.id, name: sender.name }, summary, taskId, taskTitle: task?.title })
  return recipient.name
}
