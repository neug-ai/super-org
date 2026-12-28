import { createServer } from 'node:http'
import { lstatSync, unlinkSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { createConnection } from 'node:net'
import { MemberApi, MemberApiError } from './member-api.ts'

async function removeStaleSocket(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return
  if (!info.isSocket() || info.uid !== process.getuid?.()) throw new Error('Setup: Invalid member API socket')
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(path)
    socket.on('connect', () => { socket.destroy(); reject(new Error('Setup: Member API already running')) })
    socket.on('error', error => (error as NodeJS.ErrnoException).code === 'ECONNREFUSED' ? resolve() : reject(error))
  })
  unlinkSync(path)
}

/** The only listener for this protocol is inside the owner's private directory. No management routes. */
export async function startMemberApi(host: ConstructorParameters<typeof MemberApi>[0], dir: string, concurrency?: number) {
  const info = lstatSync(dir)
  if (!isAbsolute(dir) || !info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid?.())
    throw new Error('Setup: SUPERAGENT_MEMBER_API_DIR must be a private, absolute directory (0700)')
  const path = join(dir, 'member.sock')
  if (Buffer.byteLength(path) > 100) throw new Error('Setup: Member API socket path too long')
  await removeStaleSocket(path)
  const api = new MemberApi(host, join(dir, 'grants.json'), concurrency)
  const server = createServer({ requestTimeout: 10_000 }, async (req, res) => {
    const respond = (status: number, value: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(value))
    }
    if (req.method !== 'POST' || req.url !== '/') return respond(404, { error: 'not_found' })
    try {
      let size = 0
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        size += chunk.length
        if (size > 12 * 1024 * 1024 + 32_768) return respond(413, { error: 'too_large' })
        chunks.push(chunk)
      }
      let input: unknown
      try { input = JSON.parse(Buffer.concat(chunks).toString()) }
      catch { return respond(400, { error: 'invalid_request' }) }
      respond(200, api.handle(req.headers.authorization ?? '', input))
    } catch (error) {
      if (error instanceof MemberApiError) return respond(error.status, { error: error.message })
      respond(503, { error: 'service_unavailable' })
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => { server.off('error', reject); resolve() })
  })
  host.lifetime.addEventListener('abort', () => { server.close(); server.closeAllConnections() }, { once: true })
  return server
}
