import { z } from 'zod'
import { KV } from '../kv.ts'
import { memberApiId, type Grant } from './member-grants.ts'
import { isProjectAgent } from './project-member.ts'
import { ProjectRegistration, Projects, type Project } from './projects.ts'
import type { Store } from './store.ts'

// A team project supplies a bounded directory only. Registration cannot set IM routes, execution
// settings, repositories, owner identities or project grants through the public API.
export const newMemberProject = ProjectRegistration.pick({ name: true, description: true, objective: true }).extend({
  teamProjectId: memberApiId.optional(),
  memberNames: z.array(z.string().trim().min(1).max(200)).max(99).default([]),
  memberIds: z.array(memberApiId).max(99).default([]),
})

export function initMemberProjects(store: Store, lifetime: AbortSignal) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS member_project_invitation (
      member TEXT NOT NULL, project TEXT NOT NULL, team TEXT NOT NULL, PRIMARY KEY(member, project)
    );
  `)
  // A later re-add to either project must not silently restore a removed invitation.
  const stop = store.observe(KV.projects.project, (current, previous) => {
    if (!previous) return
    const retained = new Set(current?.memberIds)
    for (const id of previous.memberIds) if (!retained.has(id))
      store.db.prepare('DELETE FROM member_project_invitation WHERE member=? AND (team=? OR project=?)')
        .run(id, previous.id, previous.id)
  })
  lifetime.addEventListener('abort', stop, { once: true })
}

export function memberProjectAccess(store: Store, device: Grant) {
  const projects = new Map<string, Project>()
  function include(id: string) {
    const p = store.get(KV.projects.project(id))
    if (p && p.status !== 'archived' && p.memberIds.includes(device.memberId)) projects.set(id, p)
  }
  for (const id of device.projects) include(id)
  // Only a directly authorized team may sponsor access. Never follow a chain of invitations.
  const teams = new Map([...projects].filter(([id, p]) => !p.teamId ||
    store.get(KV.projects.team(p.teamId))?.sourceId === id))
  const managed = device.scopes.includes('tasks:manage') && device.scopes.includes('tasks:read')
  const create = managed && device.scopes.includes('projects:create')
  if (create || managed && device.scopes.includes('projects:join')) {
    // A grant to the team's roster project, plus the join/create role, follows shared projects.
    // A device scoped to an individual child project cannot expand its grant sideways.
    const shared = new Set([...teams.values()].filter(p => p.teamId &&
      store.get(KV.projects.team(p.teamId))?.sourceId === p.id).map(p => p.teamId!))
    if (shared.size) for (const key of store.keys(KV.projects.project)) {
      const candidate = store.get(key)!
      if (candidate.teamId && shared.has(candidate.teamId)) include(candidate.id)
    }
    const rows = store.db.prepare('SELECT project, team FROM member_project_invitation WHERE member=?').all(device.memberId)
    for (const row of rows) if (teams.has(String(row.team))) include(String(row.project))
  }
  return { projects, teams, create, grant: { ...device, projects: [...projects.keys()] } }
}

const normalized = (value: string) => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ')

export function registerMemberProject(store: Store, projects: Projects, access: ReturnType<typeof memberProjectAccess>,
  body: z.output<typeof newMemberProject>) {
  const team = body.teamProjectId ? access.teams.get(body.teamProjectId)
    : access.teams.size === 1 ? [...access.teams.values()][0] : undefined
  if (!team) return { error: body.teamProjectId ? 'not_found' : 'team_project_required', status: body.teamProjectId ? 404 : 400 }
  const directory = team.memberIds.flatMap(id => {
    const member = store.get(KV.projects.member(id))
    return member && !isProjectAgent(member) ? [member] : []
  })
  const ids = new Set([access.grant.memberId])
  for (const name of body.memberNames) {
    const matches = directory.filter(m => normalized(m.name) === normalized(name))
    if (matches.length !== 1) return { error: 'member_not_unique_or_unknown', status: 400 }
    ids.add(matches[0]!.id)
  }
  for (const id of body.memberIds) {
    if (!directory.some(m => m.id === id)) return { error: 'member_not_unique_or_unknown', status: 400 }
    ids.add(id)
  }
  if (ids.size > 100) return { error: 'too_many_members', status: 400 }
  if ([...access.projects.values(), ...(team.teamId ? projects.teamProjects(team.teamId) : [])]
    .some(p => normalized(p.name) === normalized(body.name)))
    return { error: 'project_name_conflict', status: 409 }
  const project = projects.create(ProjectRegistration.parse({
    name: body.name, description: body.description, objective: body.objective,
    agentSync: true, autoAdvance: false, memberIds: [...ids], ...(team.teamId && { teamId: team.teamId }),
  }))
  const insert = store.db.prepare('INSERT INTO member_project_invitation(member, project, team) VALUES (?,?,?)')
  for (const id of ids) insert.run(id, project.id, team.id)
  return { project }
}
