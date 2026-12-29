import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { KV } from '../kv.ts'
import { readAttachmentText, supportedAttachment } from './attachment-text.ts'
import type { Store } from './store.ts'

const maxBytes = 8 * 1024 * 1024
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

export const progressUploads = z.array(z.strictObject({
  name: z.string().min(1).max(180).refine(name => name === name.trim() && !name.startsWith('.') &&
    !/[\\/:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(name) && supportedAttachment(name)),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  base64: z.string().min(4).max(4 * Math.ceil(maxBytes / 3)),
})).min(1).max(3).optional()

export interface ProgressFile {
  fileId: string
  name: string
  size: number
  sha256: string
}

export function initProgressFiles(store: Store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS progress_file (
      id TEXT PRIMARY KEY, operation TEXT NOT NULL REFERENCES member_operation(id) ON DELETE CASCADE,
      name TEXT NOT NULL, sha256 TEXT NOT NULL, bytes BLOB NOT NULL,
      UNIQUE(operation, name)
    );
  `)
}

// Stage in the submission transaction. Only committed progress references make bytes readable.
export function stageProgressFiles(store: Store, operationId: string, agentId: string, uploads: z.output<typeof progressUploads>) {
  if (!uploads) return
  const names = new Set<string>()
  let remaining = maxBytes
  const files = []
  for (const { name, sha256, base64 } of uploads) {
    const bytes = Buffer.from(base64, 'base64')
    remaining -= bytes.length
    const key = name.normalize().toLowerCase()
    if (remaining < 0 || !bytes.length || names.has(key) || bytes.toString('base64') !== base64 || digest(bytes) !== sha256)
      return 'invalid_attachment'
    names.add(key)
    files.push({ name, sha256, bytes })
  }
  const used = store.db.prepare(`SELECT coalesce(sum(length(f.bytes)), 0) AS n
    FROM progress_file f JOIN member_operation o ON f.operation = o.id WHERE o.agent = ?`).get(agentId)!
  if (Number(used.n) + maxBytes - remaining > 512 * 1024 * 1024) return 'attachment_quota'
  const insert = store.db.prepare('INSERT INTO progress_file(id, operation, name, sha256, bytes) VALUES (?,?,?,?,?)')
  for (const file of files) insert.run(randomUUID(), operationId, file.name, file.sha256, file.bytes)
}

export function progressFiles(store: Store, operationId: string): ProgressFile[] {
  return store.db.prepare('SELECT id, name, sha256, length(bytes) AS size FROM progress_file WHERE operation = ? ORDER BY rowid')
    .all(operationId).map(row => ({ fileId: String(row.id), name: String(row.name), size: Number(row.size), sha256: String(row.sha256) }))
}

interface FileLocation { projectId: string; taskId: string; progressId: string; fileId: string }

/** Trusted project consumers must supply the complete progress reference, never just a filename. */
export function readProgressFile(store: Store, location: FileLocation) {
  const project = store.get(KV.projects.project(location.projectId))
  const task = project?.tasks.find(t => t.id === location.taskId)
  const progress = task?.progress?.find(p => p.id === location.progressId)
  const file = progress?.files?.find(f => f.fileId === location.fileId)
  if (!file || !progress || progress.source !== 'member-api') return
  return verifiedOriginal(store, progress.messageId, file)
}

function verifiedOriginal(store: Store, operationId: string, file: ProgressFile) {
  const row = store.db.prepare('SELECT bytes FROM progress_file WHERE id = ? AND operation = ?').get(file.fileId, operationId)
  if (!row || !(row.bytes instanceof Uint8Array)) return
  const bytes = Buffer.from(row.bytes)
  if (bytes.length !== file.size || digest(bytes) !== file.sha256) throw new Error('attachment_integrity')
  return { file, bytes }
}

export async function readProgressFileText(store: Store, location: FileLocation, signal: AbortSignal) {
  const original = readProgressFile(store, location)
  if (original) return readAttachmentText(original.file.name, original.bytes, signal)
}

/** For an authenticated, still-pending turn. Never exposed by the public file route. */
export async function previewStagedFile(store: Store, operationId: string, file: ProgressFile, signal: AbortSignal) {
  const original = verifiedOriginal(store, operationId, file)
  if (original) return readAttachmentText(file.name, original.bytes, signal)
}
