import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { lock } from 'proper-lockfile'
import { z } from 'zod'

export const memberApiId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const credential = z.strictObject({
  agentId: z.uuid(), memberId: memberApiId, name: z.string().min(1).max(80), expiresAt: z.iso.datetime(),
  activateBy: z.iso.datetime().optional(), digest: z.string().regex(/^[a-f0-9]{64}$/), projects: z.array(memberApiId).min(1).max(50),
  scopes: z.array(z.enum(['tasks:read', 'progress:write', 'group:notify', 'messages:send', 'tasks:manage', 'tasks:assign', 'projects:create', 'projects:join'])),
})
const credentials = z.array(credential).max(1000)
export type Grant = z.output<typeof credential>
const maxBytes = 2_000_000

export function checkMemberDirectory(dir: string) {
  const info = lstatSync(dir)
  if (!isAbsolute(dir) || !info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid?.())
    throw new Error('Setup: SUPERAGENT_MEMBER_API_DIR must be a private, absolute directory (0700)')
}

export function readGrants(path: string, allowMissing = false): Grant[] {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info && allowMissing) return []
  if (!info?.isFile() || info.mode & 0o077 || info.uid !== process.getuid?.() || info.size > maxBytes)
    throw new Error('Expected a private member registry')
  return credentials.parse(JSON.parse(readFileSync(path, 'utf8')))
}

export const bearer = (header: string) => /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header)?.[1]
export const newSecret = () => randomBytes(32).toString('base64url')
export const digest = (secret: string, invite = false) =>
  createHash('sha256').update(invite ? 'invite:' + secret : secret).digest('hex')

export function matchingGrant(entries: Grant[], secret: string, invite = false) {
  const hash = Buffer.from(digest(secret, invite), 'hex')
  const matches = entries.filter(g => !!g.activateBy === invite && timingSafeEqual(hash, Buffer.from(g.digest, 'hex')))
  const grant = matches[0]
  if (matches.length === 1 && grant && Date.parse(grant.expiresAt) > Date.now() &&
    (!grant.activateBy || Date.parse(grant.activateBy) > Date.now())) return grant
}

// CLI and gateway processes serialize changes. Readers always see a complete old or new registry.
export async function updateGrants<T>(dir: string, change: (entries: Grant[]) => T, output?: { path: string; secret: string }) {
  checkMemberDirectory(dir)
  const path = join(dir, 'grants.json')
  const release = await lock(path, { realpath: false, retries: { retries: 30, minTimeout: 10, maxTimeout: 100 } })
  try {
    const entries = readGrants(path, true)
    const result = change(entries)
    if (result === undefined) return
    const data = JSON.stringify(credentials.parse(entries))
    if (Buffer.byteLength(data) > maxBytes) throw new Error('Member registry too large')
    const temp = join(dir, randomUUID() + '.tmp')
    const options = { mode: 0o600, flag: 'wx', flush: true }
    try {
      writeFileSync(temp, data, options)
      if (output) {
        if (resolve(output.path) === resolve(path)) throw new Error('Invalid output path')
        writeFileSync(output.path, output.secret + '\n', options)
      }
      try { renameSync(temp, path) }
      catch (error) {
        if (output) rmSync(output.path, { force: true })
        throw error
      }
    } finally { rmSync(temp, { force: true }) }
    return result
  } finally { await release() }
}

export function exchange(dir: string, secret: string, revoke: boolean) {
  return updateGrants(dir, entries => {
    const grant = matchingGrant(entries, secret, !revoke)
    if (!grant) return
    if (revoke) {
      entries.splice(entries.indexOf(grant), 1)
      return { revoked: true }
    }
    const token = newSecret()
    delete grant.activateBy
    grant.digest = digest(token)
    return { token, agentId: grant.agentId, expiresAt: grant.expiresAt }
  })
}
