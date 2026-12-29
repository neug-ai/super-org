import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { checkMemberDirectory, digest, newSecret, readGrants, updateGrants, type Grant } from './app/member-grants.ts'
import { createMemberGateway } from './infra/member-gateway.ts'

/** A CLI validation message safe to display without exposing credentials or file contents. */
class UsageError extends Error {}

const usage = `Set SUPERAGENT_MEMBER_API_DIR to an absolute, private directory.
node lib/member-agent.js serve [--bind 127.0.0.1:3191] [--certfile CERT --keyfile KEY]
node lib/member-agent.js invite|issue --member ID --project ID [--project ID] --name NAME --out FILE
    [--days 30] [--hours 24] [--write] [--messages] [--manage] [--assign] [--notify] [--project-role create|join]
node lib/member-agent.js list
node lib/member-agent.js project-role --agent ID [--agent ID] --role create|join|off
node lib/member-agent.js link-project|unlink-project --project ID --agent ID [--agent ID]
node lib/member-agent.js rotate --agent ID --out FILE [--days 30]
node lib/member-agent.js revoke --agent ID`

function serve(dir: string, args: string[]) {
  const { values } = parseArgs({ args, options: {
    bind: { type: 'string', default: '127.0.0.1:3191' }, certfile: { type: 'string' }, keyfile: { type: 'string' },
  } })
  const match = /^(?:\[([a-fA-F\d:]+)\]|([\d.]+)):(\d+)$/.exec(values.bind)
  const host = match?.[1] ?? match?.[2] ?? ''
  const port = Number(match?.[3])
  if (!isIP(host) || !port || port > 65535) throw new UsageError('Expected --bind IP:PORT')
  if (!!values.certfile !== !!values.keyfile) throw new UsageError('Supply both --certfile and --keyfile')
  const tls = values.certfile && values.keyfile ?
    { cert: readFileSync(values.certfile), key: readFileSync(values.keyfile) } : undefined
  if (!tls && host !== '127.0.0.1' && host !== '::1') throw new UsageError('Non-loopback listeners require TLS')
  const server = createMemberGateway(dir, tls)
  server.on('error', () => { console.error('Member gateway listener failed. Check the bind address and port.'); process.exitCode = 1 })
  server.listen(port, host, () => console.log('Member gateway ready (%s)', tls ? 'HTTPS' : 'HTTP'))
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => server.close())
}

function setProjectRole(scopes: Grant['scopes'], role: string) {
  if (!['create', 'join', 'off'].includes(role)) throw new UsageError('Expected create, join or off')
  if (role !== 'off' && !scopes.includes('tasks:manage')) throw new UsageError('Project roles require --manage')
  const result = scopes.filter(s => s !== 'projects:create' && s !== 'projects:join') as Grant['scopes']
  if (role !== 'off') result.push('projects:join')
  if (role === 'create') result.push('projects:create')
  return result
}

async function changeAccess(dir: string, action: string, args: string[]) {
  const roleChange = action === 'project-role'
  const { values } = parseArgs({ args, options: {
    project: { type: 'string' }, role: { type: 'string' }, agent: { type: 'string', multiple: true },
  } })
  const project = values.project
  const ids = new Set(values.agent)
  if (!ids.size || (roleChange ? !values.role || project : !project || values.role))
    throw new UsageError('Supply one or more --agent IDs and the expected --role or --project')
  await updateGrants(dir, entries => {
    const devices = entries.filter(g => ids.has(g.agentId))
    if (devices.length !== ids.size) throw new UsageError('Unknown --agent')
    for (const device of devices) {
      if (roleChange) {
        device.scopes = setProjectRole(device.scopes, values.role!)
        continue
      }
      const projects = new Set(device.projects)
      if (action === 'link-project') projects.add(project!)
      else projects.delete(project!)
      if (!projects.size) throw new UsageError('Cannot remove the last project. Use revoke to disable a device.')
      device.projects = [...projects]
    }
    return devices.length
  })
  console.log([...ids].join('\n'))
}

async function admin(dir: string, action: string, args: string[]) {
  const { values } = parseArgs({ args, options: {
    member: { type: 'string' }, project: { type: 'string', multiple: true }, name: { type: 'string' },
    'project-role': { type: 'string' }, write: { type: 'boolean' }, messages: { type: 'boolean' }, manage: { type: 'boolean' },
    assign: { type: 'boolean' }, notify: { type: 'boolean' }, agent: { type: 'string' },
    days: { type: 'string', default: '30' }, hours: { type: 'string', default: '24' }, out: { type: 'string' },
  } })
  mkdirSync(dir, { mode: 0o700, recursive: true })
  if (action === 'list') {
    checkMemberDirectory(dir)
    for (const { digest: _, ...grant } of readGrants(join(dir, 'grants.json'), true)) console.log(JSON.stringify(grant))
    return
  }
  if (values.assign && !values.manage || values.manage && !(values.write && values.messages) || values.notify && !values.write)
    throw new UsageError('--assign requires --manage, --manage requires --write and --messages, --notify requires --write')
  const days = Number(values.days)
  const hours = Number(values.hours)
  if (!Number.isInteger(days) || days < 1 || days > 365 || !Number.isInteger(hours) || hours < 1 || hours > 168)
    throw new UsageError('Expected --days 1-365 and --hours 1-168')
  if (action !== 'revoke' && !values.out) throw new UsageError('Supply an unused --out file')
  const secret = newSecret()
  const output = action !== 'revoke' && values.out ? { path: values.out, secret } : undefined
  const id = await updateGrants(dir, entries => {
    const now = Date.now()
    const expiresAt = new Date(now + days * 86_400_000).toISOString()
    if (action === 'invite' || action === 'issue') {
      if (!values.member || !values.project || !values.name) throw new UsageError('Supply --member, --project and --name')
      const scopes: Grant['scopes'] = ['tasks:read']
      if (values.write) scopes.push('progress:write')
      if (values.notify) scopes.push('group:notify')
      if (values.messages) scopes.push('messages:send')
      if (values.manage) scopes.push('tasks:manage')
      if (values.assign) scopes.push('tasks:assign')
      const agentId = randomUUID()
      const invite = action === 'invite'
      const activateBy = invite ? new Date(now + Math.min(hours, days * 24) * 3_600_000).toISOString() : undefined
      entries.push({ agentId, name: values.name, memberId: values.member, projects: values.project,
        scopes: setProjectRole(scopes, values['project-role'] ?? 'off'), activateBy, expiresAt, digest: digest(secret, invite) })
      return agentId
    }
    const grant = entries.find(g => g.agentId === values.agent)
    if (!grant) throw new UsageError('Unknown --agent')
    if (action === 'revoke') entries.splice(entries.indexOf(grant), 1)
    else {
      delete grant.activateBy
      grant.digest = digest(secret)
      grant.expiresAt = expiresAt
    }
    return grant.agentId
  }, output)
  console.log(id)
}

async function main() {
  const [action, ...args] = process.argv.slice(2)
  if (action === '--help') return console.log(usage)
  const dir = process.env.SUPERAGENT_MEMBER_API_DIR?.trim()
  if (!dir || !isAbsolute(dir) || !action || !['serve', 'project-role', 'link-project', 'unlink-project', 'invite', 'issue', 'list', 'rotate', 'revoke'].includes(action))
    throw new UsageError(usage)
  if (action === 'serve') return serve(dir, args)
  if (action === 'project-role' || action === 'link-project' || action === 'unlink-project') return changeAccess(dir, action, args)
  await admin(dir, action, args)
}

void main().catch(error => {
  // Never print registry contents, parsed credentials or certificate data.
  console.error(error?.code === 'EEXIST' ? 'Output file already exists.' :
    error instanceof UsageError ? error.message : 'Member command failed. Check options, files and permissions.')
  process.exitCode = 1
})
