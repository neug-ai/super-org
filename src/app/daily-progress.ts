import { z } from 'zod'
import { key, type OutboundMessage } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { ProjectEvent, ProjectEventDefinition } from '../sources/project-events.ts'
import { ProjectClock } from './project-clock.ts'
import type { ProjectChannels } from './project-channels.ts'
import type { ProjectEvents } from './project-events.ts'
import { isProjectAgent } from './project-member.ts'
import { taskReference } from './project-task-context.ts'
import { effectiveProgress, Projects, type Project, type ProjectDetail, type TaskProgress } from './projects.ts'
import type { Store } from './store.ts'
import { teamDigest, teamMissing, teamReminder } from './team-progress.ts'
import { previousWorkday, projectDate, trackingSlots } from './tracking-schedule.ts'

const source = 'tracking'
const Due = z.strictObject({ date: z.iso.date(), teamId: z.string().optional() })
const definitions = {
  morning: dailyEvent('tracking.daily.digest.due', '按成员汇总上一工作日已记录的进展与卡点。'),
  evening: dailyEvent('tracking.daily.update.due', '提醒尚未更新当天完成情况的任务负责人。'),
} as const
type Slot = keyof typeof definitions

function dailyEvent(type: string, description: string): ProjectEventDefinition {
  return { type, category: 'follow-up', description, schema: Due, defaults: { enabled: true },
    documentation: 'docs/events/task-tracking.zh-CN.md' }
}

const cursors = { morning: KV.projects.morningProgressClock, evening: KV.projects.eveningProgressClock }
const schedule = (project: Project, slot: Slot) => {
  const daily = project.dailyProgress
  const at = daily?.[slot]
  if (project.status === 'active' && daily && at) return { timeZone: daily.timeZone, times: [at] }
}
const subject = (entry: TaskProgress) => entry.reportedFor ?? entry.actorId
const workdayTasks = (project: ProjectDetail, date: string) => {
  const { timeZone } = project.dailyProgress!
  return project.tasks.filter(task => task.status !== 'cancelled' && projectDate(timeZone, Date.parse(task.createdAt)) <= date &&
    (task.status !== 'done' || !!task.completedAt && projectDate(timeZone, Date.parse(task.completedAt)) >= date))
}
const dailyReports = (project: ProjectDetail, date: string) => {
  const { timeZone } = project.dailyProgress!
  return project.tasks.flatMap(task => {
    const originalDates = new Map<string, string>()
    for (const entry of task.progress ?? []) {
      const original = entry.corrects && originalDates.get(entry.corrects)
      originalDates.set(entry.id, original || entry.at)
    }
    return effectiveProgress(task.progress)
      .filter(entry => (entry.summary || entry.blocker) && projectDate(timeZone, Date.parse(originalDates.get(entry.id)!)) === date)
      .map(entry => ({ task, entry }))
  })
}
const brief = (text: string) => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > 150 ? line.slice(0, 147) + '…' : line
}

interface Host {
  store: Store
  events: ProjectEvents
  channels: Pick<ProjectChannels, 'forNotice' | 'target'>
  notify(message: OutboundMessage): void
  lifetime: AbortSignal
  now: () => number
}

/** Sends project digests and end-of-day reminders from the same records as progress tracking. */
export class DailyProgress {
  private readonly projects: Projects
  private readonly clocks: ProjectClock[]

  constructor(private readonly host: Host) {
    this.projects = new Projects(host.store)
    const slots = ['morning', 'evening'] as const
    this.clocks = slots.map(slot => new ProjectClock(host.store, cursors[slot], project => schedule(project, slot),
      (project, at, now) => this.publish(project, slot, at, now), host.lifetime, host.now))
    for (const slot of slots) host.events.handle(definitions[slot].type, event => this.send(slot, event))
  }

  static definitions = Object.values(definitions)

  recover(): void { for (const clock of this.clocks) clock.recover() }

  private publish(project: Project, slot: Slot, at: number, now: number): void {
    const { timeZone } = project.dailyProgress!
    const date = projectDate(timeZone, at)
    if (date !== projectDate(timeZone, now)) return
    const type = definitions[slot].type
    const id = key(type, project.teamId ?? project.id, date)
    if (!this.host.events.get(source, id)) this.host.events.publisher(source).publish({ id, type,
      projectId: project.id, occurredAt: new Date(at).toISOString(), data: { date, ...(project.teamId && { teamId: project.teamId }) } })
  }

  private valid(project: Project, slot: Slot, event: ProjectEvent): boolean {
    const timing = schedule(project, slot)
    const cursor = this.host.store.get(cursors[slot](project.id))
    const now = this.host.now()
    const at = Date.parse(event.occurredAt!)
    if (Due.parse(event.data).teamId !== project.teamId || !timing || !cursor || at < cursor.since || at > now ||
      !this.host.events.settings(source, event.type).enabled || projectDate(timing.timeZone, now) !== Due.parse(event.data).date) return false
    const evening = schedule(project, 'evening')
    return slot === 'evening' || !evening || trackingSlots(evening, now).latest < at
  }

  private waiting(project: ProjectDetail, date: string) {
    const reported = new Set(dailyReports(project, date).filter(({ entry }) => entry.source !== 'agent').map(({ entry }) => subject(entry)))
    const owners = new Set(workdayTasks(project, date).map(task => task.ownerId))
    return project.members.filter(member => !isProjectAgent(member) && owners.has(member.id) && !reported.has(member.id))
  }

  coversScheduledFollowUp(project: ProjectDetail, memberId: string, now: number): boolean {
    const evening = schedule(project, 'evening')
    const cursor = this.host.store.get(cursors.evening(project.id))
    if (!evening || !cursor || !this.host.events.settings(source, definitions.evening.type).enabled || !this.host.channels.target(project)) return false
    const date = projectDate(evening.timeZone, now)
    const { latest, next } = trackingSlots(evening, now)
    const overlap = 30 * 60_000
    const slot = now - latest <= overlap ? latest : next - now <= overlap ? next : undefined
    return slot !== undefined && slot >= cursor.since && projectDate(evening.timeZone, slot) === date
      && (project.teamId ? teamMissing(this.active(project.teamId), date, evening.timeZone, this.host.store, now).has(memberId)
        : this.waiting(project, date).some(member => member.id === memberId))
  }

  private digest(project: ProjectDetail, date: string): string[] {
    const updates = dailyReports(project, date).filter(({ entry }) => entry.teamVisible !== false)
    const owners = new Set(workdayTasks(project, date).map(task => task.ownerId))
    const members = project.members.flatMap(member => {
      const lines = updates.filter(({ entry }) => subject(entry) === member.id)
      if (!lines.length && !owners.has(member.id)) return []
      if (!lines.length) return [`${brief(member.name)} · 未记录进展`]
      return [`${brief(member.name)} · ${lines.length} 条`, ...lines.map(({ task, entry }) =>
        `  - ${brief(task.title)} ${taskReference(task.id)} · ${brief(entry.summary)}${entry.blocker ? ` · 卡点 ${brief(entry.blocker)}` : ''}`)]
    })
    const other = updates.filter(({ entry }) => !project.members.some(member => member.id === subject(entry)))
      .map(({ task, entry }) => `${brief(entry.author)} · ${brief(task.title)} ${taskReference(task.id)} · ${brief(entry.summary)}${entry.blocker ? ` · 卡点 ${brief(entry.blocker)}` : ''}`)
    const heading = `「${project.name}」${date} 进展汇总`
    const messages = [heading]
    for (const line of [...members, ...other]) {
      const last = messages.length - 1
      if (messages[last]!.length + line.length + 1 > 3400) messages.push(`${heading}（续）\n${line}`)
      else messages[last] += '\n' + line
    }
    if (messages[0] === heading) messages[0] += '\n没有已登记的进展。'
    return messages
  }

  private active(teamId: string) {
    return this.projects.teamProjects(teamId).filter(p => p.status === 'active')
  }

  private sendTeam(project: ProjectDetail, date: string, slot: Slot, event: ProjectEvent) {
    const teamId = project.teamId!
    const members = this.active(teamId)
    const zone = project.dailyProgress!.timeZone
    const origin = { projectId: project.id, eventId: event.id }
    if (slot === 'morning') {
      const channel = this.host.channels.forNotice(project)
      if (!channel) return { status: 'ignored' as const, reason: '团队群不可用。' }
      const pages = teamDigest(members, previousWorkday(date), zone, project.teamName!, date)
      pages.forEach((text, page) => this.host.notify({ id: key(event.id, String(page)), kind: 'notice', text, origin,
        channel: { ...channel, address: { ...channel.address, dailyProgressSlot: slot, teamId, teamPage: String(page) } } }))
    } else {
      for (const [id, items] of teamMissing(members, date, zone, this.host.store, this.host.now())) {
        const member = project.members.find(m => m.id === id)
        if (!member || isProjectAgent(member)) continue
        const channel = this.host.channels.target(project, member, 'dingtalk')
        if (!channel?.address.mentionUserId) continue
        const address = { ...channel.address, teamId, dailyProgressSlot: slot, dailyUpdateMemberId: id, projectRecipientId: id,
          projectNotice: 'true', mentionUserName: member.name, teamTasks: JSON.stringify(items.map(t => t.taskId)) }
        this.host.notify({ id: key(event.id, id), kind: 'notice', channel: { ...channel, address }, origin,
          mentions: [{ memberId: id, userId: channel.address.mentionUserId, name: member.name }],
          text: teamReminder(member.name, date, items) })
      }
    }
    return { status: 'applied' as const, reason: '团队统一汇总和提醒已检查。' }
  }

  /** Recheck the exact queued slots before sending. Persist revised text so quoted ordinals stay stable. */
  refreshText(message: OutboundMessage): string | undefined {
    const { dailyProgressSlot: slot, teamId, dailyUpdateMemberId, teamPage, teamTasks } = message.channel.address
    if (!slot || !teamId) return message.text
    const event = message.origin?.eventId && this.host.events.get(source, message.origin.eventId)
    const team = this.projects.team(teamId)
    if (!event || !team?.dailyProgress || team.dingTalkGroup !== message.channel.address.conversationId) return
    const { date } = Due.parse(event.data)
    const projects = this.active(teamId)
    const zone = team.dailyProgress.timeZone
    if (slot === 'morning') return teamDigest(projects, previousWorkday(date), zone, team.name, date)[Number(teamPage)]
    const member = dailyUpdateMemberId && this.host.store.get(KV.projects.member(dailyUpdateMemberId))
    if (!member || !team.memberIds.includes(member.id) || !teamTasks) return
    const ids: string[] = JSON.parse(teamTasks)
    const items = teamMissing(projects, date, zone, this.host.store, this.host.now()).get(member.id)?.filter(i => ids.includes(i.taskId))
    return items?.length ? teamReminder(member.name, date, items) : undefined
  }

  private send(slot: Slot, event: ProjectEvent): { status: 'applied' | 'ignored'; reason: string } {
    const saved = event.projectId && this.host.store.get(KV.projects.project(event.projectId))
    if (!saved || !this.valid(saved, slot, event)) return { status: 'ignored', reason: '项目或本次提醒时段已变更。' }
    const project = this.projects.detail(saved.id)
    const { date } = Due.parse(event.data)
    if (project.teamId) return this.sendTeam(project, date, slot, event)
    const notice = (message: OutboundMessage) => this.host.notify({ ...message,
      channel: { ...message.channel, address: { ...message.channel.address, dailyProgressSlot: slot } }, origin: { projectId: project.id, eventId: event.id } })
    if (slot === 'morning') {
      const channel = this.host.channels.forNotice(project)
      if (!channel) return { status: 'ignored', reason: '项目尚未绑定可用群聊。' }
      this.digest(project, previousWorkday(date)).forEach((text, index) =>
        notice({ id: key(event.id, String(index)), kind: 'notice', text, channel }))
      return { status: 'applied', reason: '已登记上一工作日进展汇总。' }
    }
    let count = 0
    for (const member of this.waiting(project, date)) {
      const channel = this.host.channels.forNotice(project, member)
      if (!channel) continue
      const addressed = { ...channel, address: { ...channel.address, dailyUpdateMemberId: member.id } }
      const tasks = workdayTasks(project, date).filter(task => task.ownerId === member.id)
      const refs = tasks.slice(0, 8).map(task => `${brief(task.title)} ${taskReference(task.id)}`).join('、')
      const extra = tasks.length > 8 ? ` 等 ${tasks.length} 项` : ''
      notice({ id: key(event.id, member.id), kind: 'notice', channel: addressed,
        text: `「${project.name}」当日完成情况 · ${date}\n请 ${brief(member.name)} 更新今天做了什么、还剩什么或卡在哪里。\n关联任务：${refs}${extra}\n可回复机器人，也可在任务详情里记录进展。` })
      count++
    }
    return { status: 'applied', reason: count ? `已登记 ${count} 条当日进展提醒。` : '没有需要提醒且可投递的成员。' }
  }

  obsolete(message: OutboundMessage): boolean {
    const { eventId, projectId } = message.origin ?? {}
    if (!eventId || !projectId) return false
    // Only daily notices carry this marker, so unrelated Outbox attempts need no event lookup.
    const slot = message.channel.address.dailyProgressSlot
    if (slot !== 'morning' && slot !== 'evening') return false
    const event = this.host.events.get(source, eventId)
    const saved = this.host.store.get(KV.projects.project(projectId))
    if (event?.type !== definitions[slot].type || !saved || !this.valid(saved, slot, event)) return true
    if (saved.teamId) return message.channel.address.teamId !== saved.teamId || !this.refreshText(message)
    const memberId = message.channel.address.dailyUpdateMemberId
    if (!memberId) return slot === 'evening'
    return !this.waiting(this.projects.detail(projectId), Due.parse(event.data).date).some(member => member.id === memberId)
  }
}
