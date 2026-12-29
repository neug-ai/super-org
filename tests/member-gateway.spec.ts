import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { startMemberApi } from '../src/app/member-api-server.ts'
import { ProjectChange, ProjectInput, Projects } from '../src/app/projects.ts'
import { createMemberGateway } from '../src/infra/member-gateway.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let dir: string, registry: string, origin: string, base: string
let host: Host | undefined
const servers: Server[] = []
const token = () => randomBytes(32).toString('base64url')
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const auth = (secret = token()) => ({ Authorization: 'Bearer ' + secret })
const read = (path: string) => readFileSync(path, 'utf8').trim()

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'members-'))
  registry = join(dir, 'grants.json')
  const gateway = createMemberGateway(dir)
  servers.push(gateway)
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  origin = 'http://127.0.0.1:' + (gateway.address() as AddressInfo).port
  base = origin + '/agent/v1'
})

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  await host?.stop()
  host = undefined
  rmSync(dir, { recursive: true, force: true })
})

async function admin(...args: string[]) {
  const { stdout } = await promisify(execFile)(process.execPath, ['src/member-agent-cli.ts', ...args],
    { env: { ...process.env, SUPERAGENT_MEMBER_API_DIR: dir }, timeout: 5000 })
  return stdout.trim()
}

function post(path: string, value: unknown, secret = token(), extra = {}) {
  return fetch(base + path, { method: 'POST', headers: { ...auth(secret), 'Content-Type': 'application/json',
    'Idempotency-Key': 'request-1', ...extra }, body: JSON.stringify(value) })
}

const activate = (secret: string) => fetch(base + '/activate', { method: 'POST', headers: auth(secret) })
const revoke = (secret: string) => post('/devices/revoke', {}, secret)

async function upstream(status = 200) {
  const calls: { headers: IncomingHttpHeaders; command: unknown; method?: string; url?: string }[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const command = JSON.parse(Buffer.concat(chunks).toString())
    calls.push({ headers: req.headers, command, method: req.method, url: req.url })
    res.writeHead(status)
    res.end(JSON.stringify(status === 200 ? { business: { state: 'queued' } } : { error: 'rate_limited' }))
  })
  servers.push(server)
  server.listen(join(dir, 'member.sock'))
  await once(server, 'listening')
  return calls
}

it('exposes no administrative or fallback routes and fails closed without the runtime', async () => {
  const headers = auth()
  for (const path of ['/', '/orchestrator/projects', '/agent/v1/admin', '/agent/v1/projects/a/tasks/b/reviews',
    '/agent/v1/files/wrong', '/agent/v1/projects/a%2Fb/tasks'])
    expect((await fetch(origin + path, { headers })).status).toBe(404)
  const anonymous = await fetch(base + '/me?key=invalid')
  expect(anonymous.status).toBe(401)
  expect(anonymous.headers.get('www-authenticate')).toBe('Bearer')
  expect((await fetch(base + '/me', { headers })).status).toBe(503)
  expect((await post('/me', {})).status).toBe(405)
  for (const path of ['/inbox?after=-1', '/inbox?after=1&after=2', '/projects/a/tasks?assignee=all'])
    expect((await fetch(base + path, { headers })).status).toBe(400)
})

it('only relays fixed socket commands and never takes identity or project from arbitrary headers', async () => {
  const calls = await upstream()
  const secret = token()
  const body = { text: '报告进展' }
  for (const path of ['/projects/p/messages', '/messages']) {
    const result = await post(path, body, secret, { 'X-User': 'admin', 'X-Project': 'other' })
    expect(result.status).toBe(202)
    expect(result.headers.get('cache-control')).toBe('no-store')
    expect(result.headers.get('x-content-type-options')).toBe('nosniff')
  }
  const command = { action: 'message', requestKey: 'request-1', body }
  expect(calls[0]?.command).toEqual({ ...command, projectId: 'p' })
  expect(calls[1]?.command).toEqual(command)
  await fetch(base + '/tasks', { headers: auth(secret) })
  expect(calls[2]?.command).toEqual({ action: 'myTasks' })
  for (const call of calls) {
    expect(call).toMatchObject({ method: 'POST', url: '/', headers: { authorization: 'Bearer ' + secret } })
    expect(call.headers).not.toHaveProperty('x-user')
    expect(call.headers).not.toHaveProperty('x-project')
  }
})

it('rejects malformed bodies and checks authorization before passing on large uploads', async () => {
  const calls = await upstream()
  const url = base + '/messages'
  expect((await post('/messages', ['no'])).status).toBe(400)
  expect((await fetch(url, { method: 'POST', body: 'bad', headers: auth() })).status).toBe(415)
  expect((await fetch(url, { method: 'POST', body: '{', headers: { ...auth(), 'Content-Type': 'application/json' } })).status).toBe(400)
  const body = { text: 'a'.repeat(20000) }
  expect((await fetch(url, { method: 'POST', body: JSON.stringify(body) })).status).toBe(401)
  expect(calls).toHaveLength(0)
  expect((await post('/messages', body)).status).toBe(413)
  expect((await post('/messages', { ...body, files: [{}] })).status).toBe(413)
  expect(calls.map(c => c.command)).toEqual([{ action: 'me' }, { action: 'me' }])
})

it('propagates rate limiting from the preflight without submitting the file', async () => {
  const calls = await upstream(429)
  const result = await post('/messages', { files: [{ base64: 'a'.repeat(50000) }] })
  expect(result.status).toBe(429)
  expect(result.headers.get('retry-after')).toBe('60')
  expect(calls.map(c => c.command)).toEqual([{ action: 'me' }])
})

it('redeems a legacy invitation once across concurrent requests and revokes only that device', async () => {
  const code = token(), other = token(), expired = token()
  const grant = { memberId: 'm', name: 'laptop', projects: ['p'], scopes: ['tasks:read'], expiresAt: '2099-01-01T00:00:00Z' }
  const second = { ...grant, agentId: randomUUID(), digest: hash(other) }
  writeFileSync(registry, JSON.stringify([second,
    { ...grant, agentId: randomUUID(), activateBy: '2099-01-01T00:00:00Z', digest: hash('invite:' + code) },
    { ...grant, agentId: randomUUID(), activateBy: '2020-01-01T00:00:00Z', digest: hash('invite:' + expired) },
  ]), { mode: 0o600 })
  expect((await activate(expired)).status).toBe(401)
  expect((await revoke(code)).status).toBe(401)
  const results = await Promise.all(Array.from({ length: 4 }, () => activate(code)))
  expect(results.map(r => r.status).sort()).toEqual([200, 401, 401, 401])
  const active = results.find(r => r.ok)!
  expect(active.headers.get('cache-control')).toBe('no-store')
  const { token: secret } = await active.json()
  expect(read(registry)).not.toContain(secret)
  expect(read(registry)).not.toContain(code)
  expect((await activate(secret)).status).toBe(401)
  expect((await revoke(secret)).status).toBe(200)
  expect((await revoke(secret)).status).toBe(401)
  expect(JSON.parse(read(registry))[0]).toEqual(second)
  expect((await revoke(other)).status).toBe(200)
})

it('serializes CLI writers, protects credentials and supports issue, list, rotate and revoke', async () => {
  const paths = ['one', 'two'].map(n => join(dir, n))
  const ids = await Promise.all(paths.map(path => admin('issue', '--member', 'm', '--project', 'p', '--project', 'q',
    '--name', 'device', '--out', path)))
  const secret = read(paths[0]!)
  const listing = await admin('list')
  expect(listing.split('\n')).toHaveLength(2)
  expect(listing).not.toContain(hash(secret))
  expect(listing).not.toContain(secret)
  expect(read(registry)).not.toContain(secret)
  expect(read(registry)).toContain(hash(secret))
  for (const path of [...paths, registry]) expect(statSync(path).mode & 0o777).toBe(0o600)
  const agent = ids[0]!
  await expect(admin('rotate', '--agent', agent, '--out', paths[0]!)).rejects.toThrow()
  expect(read(registry)).toContain(hash(secret))
  expect(await admin('rotate', '--agent', agent, '--out', join(dir, 'rotated'))).toBe(agent)
  expect(read(registry)).not.toContain(hash(secret))
  expect(await admin('revoke', '--agent', agent)).toBe(agent)
  expect(JSON.parse(await admin('list'))).toMatchObject({ agentId: ids[1], projects: ['p', 'q'] })
})

it('refuses a non-loopback plaintext listener before binding', async () => {
  await expect(admin('serve', '--bind', '192.0.2.1:3191')).rejects.toThrow('require TLS')
})

it('rejects excessive privileges, insecure directories and symlinked registries', async () => {
  for (const flag of ['--assign', '--manage', '--notify'])
    await expect(admin('invite', '--member', 'm', '--project', 'p', '--name', 'test', flag, '--out', join(dir, 'key'))).rejects.toThrow()
  chmodSync(dir, 0o755)
  expect(() => createMemberGateway(dir)).toThrow('private')
  chmodSync(dir, 0o700)
  const file = join(dir, 'other')
  writeFileSync(file, '[]', { mode: 0o600 })
  symlinkSync(file, registry)
  expect((await activate(token())).status).toBe(503)
  await expect(admin('list')).rejects.toThrow()
})

it('runs activation, task discovery, progress with original file, receipts and revocation through the real socket', async () => {
  host = await startRuntime()
  const projects = new Projects(host.runtime.store)
  let project = projects.create(ProjectInput.parse({ name: 'Pilot' }))
  project = projects.change(project.id, ProjectChange.parse({ revision: project.revision,
    change: { kind: 'new-member', value: { name: 'Alice' } } }))
  const memberId = project.members.find(m => m.name === 'Alice')!.id
  project = projects.change(project.id, ProjectChange.parse({ revision: project.revision,
    change: { kind: 'task', value: { title: 'Experiment', ownerId: memberId } } }))
  const taskId = project.tasks[0]!.id
  const path = join(dir, 'invite')
  const agentId = await admin('invite', '--name', 'device', '--member', memberId, '--project', project.id,
    '--messages', '--write', '--manage', '--assign', '--notify', '--out', path)
  await startMemberApi(host.runtime, dir)
  const code = read(path)
  expect((await fetch(base + '/me', { headers: auth(code) })).status).toBe(401)
  const activation = await activate(code)
  expect(activation.status).toBe(200)
  const { token: secret } = await activation.json()
  const get = (path: string) => fetch(base + path, { headers: auth(secret) })
  expect(await (await get('/me')).json()).toMatchObject({ agentId, memberId, memberName: 'Alice' })
  expect(await (await get('/projects')).json()).toMatchObject({ projects: [{ id: project.id }] })
  const tasks = '/projects/' + project.id + '/tasks'
  expect(await (await get(tasks + '?assignee=me')).json()).toMatchObject({ tasks: [{ id: taskId }] })
  const task = tasks + '/' + taskId
  expect((await get(task)).status).toBe(200)
  const html = '<p>' + '结果'.repeat(5000) + '</p>'
  const file = { name: 'report.html', sha256: hash(html), base64: Buffer.from(html).toString('base64') }
  const progress = { summary: 'First batch complete', workStarted: true, notify: 'private', files: [file] }
  const result = await post(task + '/progress', progress, secret)
  expect(result.status).toBe(200)
  const receipt = await result.json()
  expect(receipt.business).toMatchObject({ state: 'applied', currentStatus: 'in-progress' })
  expect(await (await post(task + '/progress', progress, secret)).json()).toEqual(receipt)
  expect(projects.detail(project.id).tasks[0]!.progress).toHaveLength(1)
  expect(await (await get('/operations/' + receipt.operationId)).json()).toEqual(receipt)
  expect(await (await get('/inbox?after=0')).json()).toMatchObject({ events: [{ type: 'progress.applied' }] })
  const filePath = '/files/' + receipt.business.files[0].fileId
  expect(await (await get(filePath)).json()).toMatchObject(file)
  expect((await revoke(secret)).status).toBe(200)
  expect((await get(filePath)).status).toBe(401)
})

it('links existing device credentials to a project by ID without rotating tokens or changing scopes', async () => {
  const ids = await Promise.all(['a', 'b'].map(member => admin('issue', '--member', member, '--project', 'first',
    '--name', 'laptop', '--out', join(dir, member))))
  const before = JSON.parse(read(registry))
  const args = ['--project', 'new', ...ids.flatMap(id => ['--agent', id])]
  await expect(admin('link-project', ...args, '--agent', randomUUID())).rejects.toThrow('Unknown')
  expect(JSON.parse(read(registry))).toEqual(before)
  for (let i = 0; i < 2; i++) await admin('link-project', ...args)
  expect(JSON.parse(read(registry))).toEqual(before.map((entry: object) => ({ ...entry, projects: ['first', 'new'] })))
  await admin('unlink-project', ...args)
  expect(JSON.parse(read(registry))).toEqual(before)
})

it('adds and removes team project roles without changing existing credentials or task assignment', async () => {
  const issue = (name: string, ...role: string[]) => admin('issue', '--member', name, '--project', 'team', '--name', name,
    '--write', '--messages', '--manage', '--assign', '--out', join(dir, name), ...role)
  const a = await issue('a')
  const b = await issue('b', '--project-role', 'join')
  const before = JSON.parse(read(registry))
  expect(before[1].scopes).toContain('projects:join')
  expect(before[1].scopes).not.toContain('projects:create')
  const first = ['project-role', '--agent', a]
  await expect(admin(...first, '--agent', randomUUID(), '--role', 'create')).rejects.toThrow()
  expect(JSON.parse(read(registry))).toEqual(before)
  await admin(...first, '--role', 'create')
  expect(JSON.parse(read(registry))[0].scopes).toEqual([...before[0].scopes, 'projects:join', 'projects:create'])
  await admin(...first, '--role', 'off')
  expect(JSON.parse(read(registry))).toEqual(before)
  expect(b).not.toBe(a)
})
