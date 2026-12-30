import { key } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'
import { teamVisible } from './member-sync.ts'
import { effectiveProgress, type Project, type ProjectTask } from './projects.ts'
import { projectDate } from './tracking-schedule.ts'
import { taskReference } from './project-task-context.ts'

const short = (s: string, n = 100) => {
  const line = s.replace(/\s+/gu, ' ').trim()
  return line.length <= n ? line : line.slice(0, n - 1) + '…'
}
const labels = { todo: '待开始', 'in-progress': '进行中', 'in-review': '待验证', done: '完成', cancelled: '取消' }

export function reportsOn(task: ProjectTask, date: string, zone: string) {
  const dates = new Map<string, string>()
  for (const p of task.progress ?? []) dates.set(p.id, p.corrects && dates.get(p.corrects) || p.at)
  return effectiveProgress(task.progress).filter(p => projectDate(zone, Date.parse(dates.get(p.id)!)) === date)
}

export function teamSnapshot(projects: Project[], memberId?: string, names?: Map<string, string>) {
  return projects.map(p => ({
    projectId: p.id, name: p.name, status: p.status, revision: p.revision,
    tasks: p.tasks.filter(t => (!memberId || t.ownerId === memberId) && !['cancelled', 'done'].includes(t.status)).map(t => {
      const latest = effectiveProgress(t.progress).filter(teamVisible).at(-1)
      return { taskId: t.id, title: t.title, status: t.status, ownerId: t.ownerId, ownerName: t.ownerId && names?.get(t.ownerId), dueDate: t.dueDate,
        ...(latest && { latest: { at: latest.at, summary: short(latest.summary, 350), blocker: latest.blocker && short(latest.blocker) } }) }
    }),
  }))
}

export function teamOverview(projects: Project[], owners: Map<string, string>, memberId?: string) {
  const lines = teamSnapshot(projects, memberId).flatMap(p => {
    if (memberId && !p.tasks.length) return []
    const result = [`【${short(p.name)}】${p.tasks.length ? p.tasks.length + ' 项未完成' : '暂无开放任务'}`]
    for (const t of p.tasks) result.push(`- ${short(t.title, 70)} · ${labels[t.status]} · ${owners.get(t.ownerId ?? '') ?? '未指派'}` +
      (t.dueDate ? ' · ' + t.dueDate : '') + ' ' + taskReference(t.taskId) +
      (t.latest ? '\n  ' + short(t.latest.summary) + (t.latest.blocker ? ' · 阻塞 ' + t.latest.blocker : '') : ''))
    return result
  })
  return lines.length ? shortLines(lines, 3200) : '目前没有对应的未完成任务。'
}

const shortLines = (lines: string[], max: number) => {
  let count = 0
  const index = lines.findIndex(line => (count += line.length + 1) > max - 30)
  return index < 0 ? lines.join('\n') : [...lines.slice(0, index), '其余内容可按项目查看。'].join('\n')
}

/** Build one team digest. A long section cannot crowd out a smaller project's headline. */
export function teamDigest(projects: Project[], date: string, zone: string, name: string, today = projectDate(zone, Date.now())) {
  const onDay = (at?: string | null) => at && projectDate(zone, Date.parse(at)) === date
  const section = (p: Project) => {
    const changed: string[] = []
    const open = p.tasks.filter(t => !['done', 'cancelled'].includes(t.status))
    for (const t of p.tasks) {
      const latest = reportsOn(t, date, zone).filter(teamVisible).at(-1)
      const event = onDay(t.completedAt) && t.status === 'done' ? '已完成'
        : onDay(t.cancellation?.at) ? '已取消'
        : t.reviews?.some(r => r.status === 'rejected' && onDay(r.decision?.at)) ? '已退回'
        : t.reviews?.some(r => onDay(r.requestedAt)) ? '提交验收'
        : onDay(t.executionStartedAt) ? '已开工' : onDay(t.createdAt) ? '新建' : ''
      if (latest || event) changed.push('· ' + short(t.title, 50) + (event ? '（' + event + '）' : '') +
        (latest ? ' · ' + short(latest.author, 26) + ' · ' + short(latest.summary) +
          (latest.blocker ? ' · 阻塞 ' + short(latest.blocker) : '') : ''))
    }
    const label = open.length ? `${open.length} 项未完成` : '暂无开放任务'
    const heading = `【${short(p.name, 60)}】${label}` + (!changed.length && open.length ? ' · 无新增公开进展' : '')
    const focus = open.filter(t => t.status !== 'in-review' && (t.dueDate && t.dueDate <= today ||
      t.blockedBy.some(id => p.tasks.some(other => other.id === id && other.status !== 'done')) ||
      effectiveProgress(t.progress).filter(teamVisible).at(-1)?.blocker))
    return [heading, ...(focus.length ? ['今日关注 · ' + focus.slice(0, 2).map(t => short(t.title, 50)).join('、')] : []),
      ...changed.slice(0, 3), ...(changed.length > 3 ? [`另有 ${changed.length - 3} 项变更，详见看板。`] : [])].join('\n')
  }
  const sections = projects.map(p => {
    try { return section(p) }
    catch { return '【' + short(p.name, 60) + '】暂未获取进展，请查看看板。' }
  })
  const title = `「${short(name, 50)}」团队晨报 · ${date} 进展汇总 · ${projects.length} 个项目`
  const pages = [title]
  for (const section of sections) {
    if (pages.at(-1)!.length + section.length > 3300) pages.push(title + '（续）')
    pages[pages.length - 1] += '\n\n' + section
  }
  return pages
}

export function waitingForCheck(store: Store, projectId: string, t: ProjectTask, now: number) {
  if (!effectiveProgress(t.progress).at(-1)?.blocker) return false
  const next = store.get(KV.projects.check(key(projectId, t.id)))
  return next && !next.fired && Date.parse(next.at) > now
}

export function teamMissing(projects: Project[], date: string, zone: string, store: Store, now = Date.now()) {
  const pending = new Map<string, {projectId: string; taskId: string; line: string}[]>()
  for (const p of projects) for (const t of p.tasks) {
    if (!t.ownerId || (t.status !== 'in-progress' && !(t.status === 'todo' && t.dueDate && t.dueDate <= date))) continue
    if (waitingForCheck(store, p.id, t, now) || projectDate(zone, Date.parse(t.createdAt)) > date || reportsOn(t, date, zone)
      .some(e => e.source !== 'agent' && (e.reportedFor ?? e.actorId) === t.ownerId)) continue
    const list = pending.get(t.ownerId) ?? []
    list.push({ projectId: p.id, taskId: t.id, line: '【' + short(p.name, 48) + '】' + short(t.title, 72) + ' ' + taskReference(t.id) })
    pending.set(t.ownerId, list)
  }
  return pending
}

export function teamReminder(name: string, date: string, items: {line: string}[]) {
  const lines = items.map((item, i) => (i + 1) + '. ' + item.line)
  return `团队当日完成情况 · ${date}\n请 ${short(name, 50)} 补充今天的结果或卡点。\n` +
    shortLines(lines, 3000) + '\n可引用本条按序号回复。'
}
