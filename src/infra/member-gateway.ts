/** The public listener can submit only fixed member commands to the private socket. */
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import { join } from 'node:path'
import { bearer, checkMemberDirectory, exchange } from '../app/member-grants.ts'

const maxBody = 16 * 1024
const maxUpload = 12 * 1024 * 1024
const base = '/agent/v1/'
type Result = { status: number; body: unknown }
const error = (status: number, code: string): Result => ({ status, body: { error: code } })
const invalid = error(400, 'invalid_request')
const tooLarge = error(413, 'too_large')
const unavailable = error(503, 'service_unavailable')

function route(path: string) {
  switch (path) {
    case 'me': case 'overview': case 'projects': case 'inbox': return { action: path }
    case 'tasks': return { action: 'myTasks' }
    case 'messages': return { action: 'message' }
    case 'activate': return { action: 'activate' }
    case 'devices/revoke': return { action: 'revoke' }
  }
  const file = /^files\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.exec(path)
  if (file) return { action: 'file', fileId: file[1]!.toLowerCase() }
  const operation = /^operations\/([^/]+)$/.exec(path)
  if (operation) return { action: 'operation', operationId: operation[1] }
  const match = /^projects\/([\w-]{1,128})\/(messages|inbox|tasks(?:\/([\w-]{1,128})(\/progress)?)?)$/.exec(path)
  if (!match) return
  const [, projectId, resource, taskId, progress] = match
  if (resource === 'inbox') return { action: 'inbox', projectId }
  if (resource === 'messages') return { action: 'message', projectId }
  return { action: progress ? 'progress' : 'tasks', projectId, taskId }
}

function call(socketPath: string, authorization: string, command: object): Promise<Result> {
  const data = JSON.stringify(command)
  return new Promise(resolve => {
    const client = request({ socketPath, method: 'POST', path: '/', agent: false, timeout: 5000,
      headers: { authorization, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, async response => {
      try {
        const chunks: Buffer[] = []
        for await (const chunk of response) chunks.push(chunk)
        const body = JSON.parse(Buffer.concat(chunks).toString())
        const status = response.statusCode ?? 503
        resolve({ status, body })
      } catch { resolve(unavailable) }
    })
    client.on('timeout', () => client.destroy())
    client.on('error', () => resolve(unavailable))
    client.end(data)
  })
}

async function handle(dir: string, req: IncomingMessage): Promise<Result> {
  const url = req.url ?? ''
  const separator = url.indexOf('?')
  const path = separator < 0 ? url : url.slice(0, separator)
  const command = req.method === 'POST' && path === base + 'projects'
    ? { action: 'createProject' } : path.startsWith(base) && route(path.slice(base.length))
  if (!command) return error(404, 'not_found')
  const { action } = command
  const device = action === 'activate' || action === 'revoke'
  const upload = action === 'message' || action === 'progress'
  const submit = upload || action === 'createProject'
  if (req.method !== (device || submit ? 'POST' : 'GET')) return error(405, 'method_not_allowed')
  const authorization = req.headers.authorization ?? ''
  const secret = bearer(authorization)
  if (!secret || req.headersDistinct.authorization?.length !== 1)
    return error(401, device ? 'invalid_credential' : 'invalid_token')
  const params = new URLSearchParams(separator < 0 ? '' : url.slice(separator + 1))
  const size = Number(req.headers['content-length'] ?? 0)
  if (size > (upload ? maxUpload : maxBody)) return tooLarge
  if (device) {
    try {
      const body = await exchange(dir, secret, action === 'revoke')
      return body ? { status: 200, body } : error(401, 'invalid_credential')
    } catch { return error(503, 'credentials_unavailable') }
  }
  const socket = join(dir, 'member.sock')
  if (action === 'inbox') {
    const cursor = params.get('after') ?? '0'
    if (params.getAll('after').length > 1 || !/^\d{1,16}$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))
      return error(400, 'invalid_cursor')
    return call(socket, authorization, { ...command, after: Number(cursor) })
  }
  if (action === 'tasks' && (params.getAll('assignee').length > 1 || (params.get('assignee') ?? 'me') !== 'me')) return invalid
  if (!submit) return call(socket, authorization, command)
  if (!/^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(req.headers['content-type'] ?? ''))
    return error(415, 'unsupported_media_type')
  // Authenticate before buffering large files. The runtime rechecks the grant on submission.
  if (size > maxBody) {
    const auth = await call(socket, authorization, { action: 'me' })
    if (auth.status !== 200) return auth
  }
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > (size > maxBody ? maxUpload : maxBody)) return tooLarge
    chunks.push(chunk)
  }
  try {
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    if (!body || typeof body !== 'object' || Array.isArray(body)) return invalid
    if (bytes > maxBody) {
      const { files, ...facts } = body
      if (!Array.isArray(files) || !files.length || Buffer.byteLength(JSON.stringify(facts)) > maxBody) return tooLarge
    }
    const requestKey = req.headers['idempotency-key'] ?? ''
    const result = await call(socket, authorization, { ...command, requestKey, body })
    if (action === 'message' && result.status === 200 &&
      (result.body as { business?: { state?: string } })?.business?.state === 'queued') result.status = 202
    return result
  } catch { return invalid }
}

export function createMemberGateway(dir: string, tls?: { cert: Buffer; key: Buffer }) {
  checkMemberDirectory(dir)
  const listener = async (req: IncomingMessage, res: ServerResponse) => {
    const { status, body } = await handle(dir, req).catch(() => unavailable)
    req.resume()
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      ...(status === 429 ? { 'Retry-After': '60' } : {}),
      ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}),
    })
    res.end(JSON.stringify(body))
  }
  const limits = { requestTimeout: 30_000, headersTimeout: 10_000 }
  return tls ? createSecureServer({ ...limits, ...tls }, listener) : createServer(limits, listener)
}
