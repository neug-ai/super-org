import { useState, type FormEvent } from 'react'
import type { Member, ProjectSummary, TeamPreview, TeamRegistration } from '../app/projects.ts'
import { usePoll, type Call } from './api.ts'
import { Button, Input, Tag } from './controls.tsx'
import { errorText, type T } from './text.ts'

export function TeamWorkspace({ call, t, projects, directory, canManage, reload, open }: {
  call: Call; t: T; projects: ProjectSummary[]; directory: Member[]; canManage: boolean
  reload: () => Promise<void>; open: (id: string) => void
}) {
  const teams = usePoll(() => call('GET projects/teams'), [call])
  const [preview, setPreview] = useState<{ request: TeamRegistration; info: TeamPreview }>()
  const [filter, setFilter] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const candidates = projects.filter(p => !p.teamId && p.status !== 'archived')
  const setCreator = async (teamId: string, memberId: string, enabled: boolean) => {
    setBusy(true)
    setError('')
    try {
      await call('PUT projects/team/creator', { body: { teamId, memberId, enabled } })
      await teams.reload()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }
  const restore = async (teamId: string, name: string) => {
    if (busy || !window.confirm(t('team.confirmRestore', { name }))) return
    setBusy(true)
    setError('')
    try {
      const selected = projects.filter(p => p.teamId === teamId).map(({ id, revision }) => ({ id, revision }))
      await call('POST projects/team/restore', { body: { teamId, projects: selected } })
      setPreview(undefined)
      setFilter('')
      await Promise.all([teams.reload(), reload()])
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (busy) return
    const form = e.currentTarget
    const data = new FormData(form)
    const sourceId = String(data.get('sourceId'))
    const selected = new Set([...data.getAll('projectIds'), sourceId])
    const request: TeamRegistration = preview ? { ...preview.request, mode: 'apply' } :
      { name: String(data.get('name')), sourceId, mode: 'preview',
        projects: candidates.filter(p => selected.has(p.id)).map(({ id, revision }) => ({ id, revision })) }
    setBusy(true)
    setError('')
    try {
      const info = await call('POST projects/team', { body: request })
      if (request.mode === 'preview') setPreview({ request, info })
      else {
        setPreview(undefined)
        form.reset()
        await Promise.all([teams.reload(), reload()])
      }
    } catch (failure) { setError(errorText(failure)); setPreview(undefined) }
    finally { setBusy(false) }
  }
  return <section className="dt-card dt-project-panel">
    <div className="dt-project-heading"><h2>{t('team.heading')}</h2>
      {!!teams.data?.length && <select className="dt-select" aria-label={t('team.owner')} value={filter}
        onChange={e => setFilter(e.target.value)}>
        <option value="">{t('team.everyone')}</option>
        {directory.filter(m => teams.data?.some(team => team.memberIds.includes(m.id))).map(m =>
          <option key={m.id} value={m.id}>{m.name}</option>)}
      </select>}
    </div>
    {error && <p className="dt-error" role="alert">{error}</p>}
    {teams.data?.length === 0 && (!canManage || !candidates.length) && <p className="dt-hint">{t('team.scope')}</p>}
    {teams.error && <p role="alert" className="dt-error">{teams.error.message}</p>}
    {teams.data?.map(team => <div key={team.id}>
      <h3>{team.name} · {t('team.size', { members: team.memberIds.length, projects: team.projects.length })}</h3>
      <ul className="dt-project-records">{team.projects.map(p => {
        const tasks = p.tasks.filter(task => !filter || task.ownerId === filter)
        return <li key={p.projectId} className="dt-project-record">
          <div className="dt-project-heading">
            <Button size="sm" variant="outline" onClick={() => open(p.projectId)}>{p.name}</Button>
            <Tag tone="outline">{t('team.open', { count: tasks.length })}</Tag>
          </div>
          {tasks.map(task => <div key={task.taskId}>
            <strong>{task.title}</strong> · {task.ownerName ?? t('team.unassigned')} · {t(`project.state.${task.status}`)}
            {task.dueDate && ' · ' + task.dueDate}
            {task.latest && <p className="dt-hint">{task.latest.summary}
              {task.latest.blocker && ' · ' + t('team.blocker') + ' ' + task.latest.blocker}</p>}
          </div>)}
        </li>
      })}</ul>
      {canManage && <details>
        <summary>{t('team.creators')}</summary>
        <div className="dt-project-roster">{directory.filter(m => team.memberIds.includes(m.id)).map(m =>
          <label key={m.id}><input type="checkbox" checked={team.groupCreatorIds.includes(m.id)} disabled={busy}
            onChange={e => setCreator(team.id, m.id, e.target.checked)} /> {m.name} · {m.id.slice(0, 8)}</label>)}</div>
      </details>}
      {canManage && <Button disabled={busy} size="sm" variant="outline"
        onClick={() => restore(team.id, team.name)}>{t('team.restore')}</Button>}
    </div>)}
    {canManage && !!candidates.length && <form className="dt-project-form" onSubmit={submit} onChange={() => setPreview(undefined)}>
      <fieldset className="dt-project-settings-group" disabled={busy}>
        <legend>{t('team.setup')}</legend>
        <p className="dt-hint">{t('team.scope')}</p>
        <div className="dt-project-grid">
          <label>{t('team.name')}<Input required name="name" maxLength={200} /></label>
          <label>{t('team.source')}<select className="dt-select" required name="sourceId">
            {candidates.filter(p => p.status === 'active').map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select></label>
        </div>
        <div className="dt-project-roster">{candidates.map(p => <label key={p.id}>
          <input name="projectIds" type="checkbox" value={p.id} /> {p.name}
        </label>)}</div>
        {preview && <p role="status">{preview.info.name} · {preview.info.projectNames.join(' / ')} · {t('team.size',
          { members: preview.info.memberCount, projects: preview.info.projectNames.length })} · {t('team.open', { count: preview.info.openTasks })}</p>}
        {!!preview?.info.reminders?.length && <details>
          <summary>{t('team.samples')}</summary>
          {preview.info.reminders.map((text, index) => <p className="dt-hint" key={index} style={{ whiteSpace: 'pre-wrap' }}>{text}</p>)}
        </details>}
        <div className="dt-project-actions"><Button type="submit" variant="primary">{t(preview ? 'team.apply' : 'team.preview')}</Button></div>
      </fieldset>
    </form>}
  </section>
}
