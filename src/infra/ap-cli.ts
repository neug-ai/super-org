import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { ApIdentifier, type ApPrincipal, type ApQuery, type ApReader } from '../app/project-ap.ts'
import { ProjectError } from '../app/projects.ts'
import { apBadcases, apComparison, apSummary, count, label, record } from './ap-analytics.ts'

const exec = promisify(execFile)
const path = z.string().refine(isAbsolute)
const identity = z.string().trim().min(1).max(128)
const Configuration = z.strictObject({
  binary: path,
  baseUrl: z.url({ protocol: /^https$/ }).refine(value => {
    const url = new URL(value)
    return !url.username && !url.password && !url.search && !url.hash
  }),
  projects: z.record(z.uuid(), z.strictObject({
    clusters: z.array(ApIdentifier).min(1).max(20),
    members: z.array(z.strictObject({ corpId: identity, staffId: identity, keyFile: path })).min(1).max(500)
      .refine(members => new Set(members.map(({ corpId, staffId }) => JSON.stringify([corpId, staffId]))).size === members.length),
  })),
})

const pageSize = 10
const groupTitle = (cluster: string, groupId: string) => `${cluster} / ${groupId}`
const groupLabel = (value: unknown) => {
  const row = record(value)
  const id = ApIdentifier.safeParse(row.group_id ?? row.id).data
  return id ? [id, label(row.name), label(row.dataset), label(row.model), label(row.scaffold)].filter(Boolean).join(' · ').slice(0, 330) : ''
}

async function readKey(path: string): Promise<string> {
  let token = ''
  try {
    const file = await open(path, 'r')
    try {
      const info = await file.stat()
      if (info.isFile() && info.size <= 4096 && (info.mode & 0o077) === 0 && info.uid === process.getuid?.())
        token = (await file.readFile('utf8')).trim()
    } finally { await file.close() }
  } catch { /* credential paths and contents do not appear in replies */ }
  if (!token || /[\s\0]/.test(token)) throw new ProjectError(403, 'AP 授权文件不可用，请让部署管理员核对。')
  return token
}

/** Only typed read operations can reach the CLI. Its environment never inherits service or Worker credentials. */
export function apCli(configFile?: string): ApReader | undefined {
  if (!configFile) return
  let config: z.output<typeof Configuration>
  try {
    if (!isAbsolute(configFile)) throw new Error()
    config = Configuration.parse(JSON.parse(readFileSync(configFile, 'utf8')))
  } catch {
    throw new Error('Setup: Invalid SUPERAGENT_PROJECT_AP_CONFIG. Check the AP configuration file.')
  }
  const member = ({ projectId, corpId, staffId }: ApPrincipal) =>
    config.projects[projectId]?.members.find(entry => entry.corpId === corpId && entry.staffId === staffId)
  return {
    allows: principal => !!member(principal),
    async query(principal, input, lifetime) {
      const grant = member(principal)
      const project = config.projects[principal.projectId]
      if (!grant || !project) throw new ProjectError(403, '当前成员未获 AP 查询授权。')
      const clusters = input.action === 'catalog' ? [project.clusters[0]!] : input.action === 'compare'
        ? [input.left.cluster, input.right.cluster] : [input.cluster]
      if (clusters.some(cluster => !project.clusters.includes(cluster)))
        throw new ProjectError(403, '本项目未授权查询指定 AP 集群。可先查看可用集群。')
      const token = await readKey(grant.keyFile)
      const home = await mkdtemp(join(tmpdir(), 'superorg-ap-'))
      const signal = AbortSignal.any([lifetime, AbortSignal.timeout(35_000)])
      const run = async (cluster: string, args: string[]) => {
        try {
          const { stdout } = await exec(config.binary, ['--cluster', cluster, ...args, '--format', 'json'], {
            cwd: home, signal, timeout: 15_000, maxBuffer: 4 * 1024 * 1024,
            env: { HOME: home, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', AP_API_KEY: token,
              AP_BASE_URL: config.baseUrl, AP_VERBOSE: 'false', AP_CONNECT_TIMEOUT: '5', AP_HTTP_MAX_ATTEMPTS: '1' },
          })
          const value: unknown = JSON.parse(stdout)
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
          return record(value)
        } catch {
          lifetime.throwIfAborted()
          throw new ProjectError(409, 'AP 查询未完成。请核对目标、读取权限和服务连接后重试。')
        }
      }
      const group = (kind: 'stats' | 'eval', target: { cluster: string; groupId: string }, summaryOnly = false) =>
        run(target.cluster, ['group', kind, target.groupId, ...(summaryOnly ? ['--summary-only'] : [])])
      const groupData = async (target: { cluster: string; groupId: string }, summary: boolean) => {
        const [stats, evaluation] = await Promise.allSettled([group('stats', target), group('eval', target, summary)])
        if (stats.status === 'rejected') throw stats.reason
        if (evaluation.status === 'rejected' && !summary) throw evaluation.reason
        return { stats: stats.value, evaluation: evaluation.status === 'fulfilled' ? evaluation.value : undefined }
      }
      let result: string[]
      try {
        switch (input.action) {
          case 'catalog': {
            const page = input.page ?? 1
            const value = await run(clusters[0]!, ['benchmark', 'list', '--page', String(page), '--page-size', String(pageSize)])
            if (!Array.isArray(value.items)) throw new ProjectError(409, 'AP 基准目录暂不可用。')
            const names = value.items.slice(0, pageSize).map(item => {
              const entry = record(item)
              return [label(entry.source_id), label(entry.name)].filter(Boolean).join(' · ')
            }).filter(Boolean)
            result = [`可查询集群 ${project.clusters.join('、')}`, `评测基准第 ${page} 页`, ...names,
              ...(names.length ? [] : ['本页无记录。'])]
            break
          }
          case 'discover': {
            const offset = input.offset ?? 0
            const filters: [string, string | undefined][] = [
              ['group-id', input.groupId], ['name', input.name], ['dataset', input.dataset], ['model', input.model],
              ['scaffold', input.scaffold], ['created-after', input.createdAfter], ['created-before', input.createdBefore],
            ]
            const value = await run(input.cluster, ['group', 'list', '--skip', String(offset), '--limit', String(pageSize),
              ...filters.flatMap(([flag, value]) => value ? [`--${flag}=${value}`] : []),
              ...(input.name || input.dataset ? ['--prefix-match'] : [])])
            if (!Array.isArray(value.groups)) throw new ProjectError(409, 'AP 实验组列表暂不可用。')
            const rows = value.groups.slice(0, pageSize).map(groupLabel).filter(Boolean)
            result = [`AP 实验组 · ${input.cluster}`, ...rows, ...(rows.length ? [] : ['未找到匹配的实验组。'])]
            const total = count(value.total)
            if (value.groups.length >= pageSize && (total === undefined || offset + pageSize < total))
              result.push(`下一页从 ${offset + pageSize} 开始。`)
            break
          }
          case 'summary': {
            const { stats, evaluation } = await groupData(input, true)
            result = [groupTitle(input.cluster, input.groupId), ...apSummary(stats, evaluation)]
            break
          }
          case 'compare': {
            // Process groups sequentially so at most two CLI processes are active for any query.
            const left = await groupData(input.left, false), right = await groupData(input.right, false)
            result = [`左组 ${groupTitle(input.left.cluster, input.left.groupId)}`,
              `右组 ${groupTitle(input.right.cluster, input.right.groupId)}`, ...apComparison(left.stats, right.stats, left.evaluation!, right.evaluation!)]
            break
          }
          case 'badcases':
            result = [groupTitle(input.cluster, input.groupId), ...apBadcases(await group('eval', input))]
            break
        }
        lifetime.throwIfAborted()
        return result.join('\n').replaceAll(token, '[已隐藏]')
      } finally {
        await rm(home, { recursive: true, force: true })
      }
    },
  }
}
