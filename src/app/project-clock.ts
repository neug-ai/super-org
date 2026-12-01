import { KV, type Family } from '../kv.ts'
import type { Project } from './projects.ts'
import type { Store } from './store.ts'
import { trackingSlots, type WeekdaySchedule } from './tracking-schedule.ts'

export interface ProjectClockCursor { schedule: string; since: number; nextAt: number }

/** Persists one weekday schedule per project and resumes from the latest missed slot. */
export class ProjectClock {
  private timer?: ReturnType<typeof setTimeout>

  constructor(private readonly store: Store, private readonly cursors: Family<ProjectClockCursor, [string]>,
    private readonly schedule: (project: Project) => WeekdaySchedule | undefined,
    private readonly due: (project: Project, at: number, now: number) => void,
    private readonly lifetime: AbortSignal, private readonly now: () => number) {
    const unobserve = store.observe(KV.projects.project, (project, previous) => {
      if (project) this.sync(project)
      else if (previous && store.get(cursors(previous.id))) {
        store.delete(cursors(previous.id))
        store.afterCommit(() => this.arm())
      }
    })
    lifetime.addEventListener('abort', () => { clearTimeout(this.timer); unobserve() }, { once: true })
  }

  recover(): void {
    this.store.atomic(() => {
      for (const entry of this.store.keys(KV.projects.project)) this.sync(this.store.get(entry)!)
    })
    this.fire()
  }

  private sync(project: Project): void {
    const entry = this.cursors(project.id)
    const previous = this.store.get(entry)
    const schedule = this.schedule(project)
    if (!schedule) {
      if (!previous) return
      this.store.delete(entry)
    } else {
      const signature = JSON.stringify(schedule)
      if (previous?.schedule === signature) return
      const since = this.now()
      this.store.set(entry, { schedule: signature, since, nextAt: trackingSlots(schedule, since - 1).next })
    }
    this.store.afterCommit(() => this.arm())
  }

  private arm(): void {
    clearTimeout(this.timer)
    if (this.lifetime.aborted) return
    const times = this.store.keys(this.cursors).map(entry => this.store.get(entry)!.nextAt)
    if (!times.length) return
    this.timer = setTimeout(() => this.fire(), Math.max(1, Math.min(2 ** 31 - 1, Math.min(...times) - this.now())))
    this.timer.unref()
  }

  private fire(): void {
    if (this.lifetime.aborted) return
    const now = this.now()
    this.store.atomic(() => {
      for (const entry of this.store.keys(this.cursors)) {
        const clock = this.store.get(entry)!
        if (clock.nextAt > now) continue
        const project = this.store.get(KV.projects.project(entry.slice(this.cursors.prefix.length)))
        const schedule = project && this.schedule(project)
        if (!project || !schedule) { this.store.delete(entry); continue }
        const { latest, next } = trackingSlots(schedule, now)
        if (latest >= clock.nextAt) this.due(project, latest, now)
        this.store.set(entry, { ...clock, nextAt: next })
      }
      this.store.afterCommit(() => this.arm())
    })
  }
}
