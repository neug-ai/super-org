import { ProjectError } from '../app/projects.ts'

export const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
export const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
const score = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const shown = (value: unknown) => value ?? 'N/A'
const decimal = (value: number) => value.toFixed(2)

export function label(value: unknown): string {
  if (typeof value !== 'string' || /(?:https?:\/\/|oss:\/\/|\b(?:key|secret|token)\s*[:=]|(?:^|\s)\/|\b(?:sk|ap)-[\da-f]{24,}\b)/i.test(value)) return ''
  return value.trim().replace(/[^\p{L}\p{N}\p{M} ._/+:@()-]/gu, '').slice(0, 100)
}

interface ScoredTask {
  id: string
  trials?: number
  scored?: number
  mean?: number
  exception?: number
  jobs: string[]
}

function tasks(evaluation: Record<string, unknown>): ScoredTask[] {
  if (!Array.isArray(evaluation.per_task) || evaluation.per_task.length > 10000)
    throw new ProjectError(409, 'AP 没有提供可分析的逐题结果，或结果超过单次查询上限。')
  const seen = new Set<string>()
  return evaluation.per_task.flatMap(value => {
    const row = record(value)
    const id = row.task_id ?? row.instance_id
    if (typeof id !== 'string' || !id.trim()) return []
    if (seen.has(id)) throw new ProjectError(409, 'AP 返回了重复题目，无法确认评分口径。')
    seen.add(id)
    const trials = count(row.trials)
    const scored = count(row.scored) ?? (row.scored === true ? trials ?? 1 : row.scored === false ? 0 : undefined)
    const exception = typeof row.has_exception === 'boolean' ? Number(row.has_exception) : score(row.has_exception)
    return [{ id, trials, scored, mean: scored ? score(row.avg_score ?? row.score) : undefined,
      exception: exception !== undefined && exception >= 0 && exception <= 1 ? exception : undefined,
      jobs: Array.isArray(row.job_ids) ? row.job_ids.map(label).filter(Boolean).slice(0, 2) : [] }]
  })
}

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length

function confidenceInterval(differences: number[]): [string, string] | undefined {
  if (differences.length < 2) return
  let seed = 281873
  const samples = Array.from({ length: 4000 }, () => {
    let sum = 0
    for (let i = 0; i < differences.length; i++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      sum += differences[Math.floor(seed / 2 ** 32 * differences.length)]!
    }
    return sum / differences.length
  }).sort((a, b) => a - b)
  return [decimal(samples[100]!), decimal(samples[3899]!)]
}

export function apSummary(stats: Record<string, unknown>, evaluation: Record<string, unknown> | undefined): string[] {
  const jobs = record(stats.stats)
  const summary = record(evaluation?.summary)
  const scored = count(summary.scored_tasks)
  const average = scored ? score(summary.avg_score) : undefined
  return [
    `运行状态 ${label(stats.scheduling_status) || '未知'} · 共 ${shown(count(jobs.total))} 个 Job · 成功 ${shown(count(jobs.succeeded))} · 失败 ${shown(count(jobs.failed))} · 运行中 ${shown(count(jobs.running))}`,
    evaluation
      ? `评分覆盖 ${shown(scored)}/${shown(count(summary.total_tasks))} 题 · 已评分 trial ${shown(count(summary.scored_trials))}/${shown(count(summary.total_trials))} · 均分 ${average === undefined ? 'N/A' : average}`
      : '评分数据不可用。',
  ]
}

export function apComparison(left: Record<string, unknown>, right: Record<string, unknown>,
  leftEval: Record<string, unknown>, rightEval: Record<string, unknown>): string[] {
  if (typeof left.dataset !== 'string' || !left.dataset || left.dataset !== right.dataset)
    throw new ProjectError(409, '两组的数据集不一致或缺少数据集标识，无法按题号配对。')
  const a = tasks(leftEval), b = tasks(rightEval)
  const scoredA = a.filter(row => row.mean !== undefined), scoredB = b.filter(row => row.mean !== undefined)
  const rightById = new Map(scoredB.map(row => [row.id, row]))
  const matched = scoredA.flatMap(row => {
    const other = rightById.get(row.id)
    return other ? [{ diff: (row.mean! - other.mean!) * 100, clean: row.exception === 0 && other.exception === 0 }] : []
  })
  const range = confidenceInterval(matched.map(row => row.diff))
  const clean = matched.filter(row => row.clean)
  const conditions = ['scaffold', 'model', 'template_commit'].map(field =>
    typeof left[field] === 'string' && typeof right[field] === 'string'
      ? (left[field] === right[field] ? '一致' : '不同') : '未知')
  const trialCoverage = (rows: ScoredTask[]) => {
    const total = rows.every(row => row.trials !== undefined) ? rows.reduce((sum, row) => sum + row.trials!, 0) : undefined
    const scored = rows.every(row => row.scored !== undefined) ? rows.reduce((sum, row) => sum + row.scored!, 0) : undefined
    return `${shown(scored)}/${shown(total)}`
  }
  return [
    `左组 ${scoredA.length}/${a.length} 题，trial ${trialCoverage(a)} · 右组 ${scoredB.length}/${b.length} 题，trial ${trialCoverage(b)}（逐题结果覆盖）`,
    matched.length ? `同题交集 n=${matched.length} · 左减右 ${decimal(mean(matched.map(row => row.diff)))} 个百分点 · 95% 配对 Bootstrap 区间 ${range ? range.join(' 至 ') : 'N/A'}` : '同题交集 n=0 · 无法比较均分差。',
    `明确无异常的同题 n=${clean.length} · 差值 ${clean.length ? decimal(mean(clean.map(row => row.diff))) + ' 个百分点' : 'N/A'}`,
    `脚手架 ${conditions[0]} · 模型 ${conditions[1]} · 模板版本 ${conditions[2]}。本结果仅描述已匹配样本。`,
  ]
}

export function apBadcases(evaluation: Record<string, unknown>): string[] {
  const rows = tasks(evaluation)
  const unscored = rows.filter(row => row.mean === undefined)
  const exceptions = rows.filter(row => row.mean !== undefined && (row.exception ?? 0) > 0)
  const zero = rows.filter(row => row.mean === 0 && row.exception === 0)
  const render = (kind: string, group: ScoredTask[]) => `${kind} ${group.length} 题` +
    (group.length ? ` · 示例 ${group.slice(0, 3).map(row => [label(row.id) || '题目', ...row.jobs].join(' / ')).join('；')}` : '')
  return [render('未产分或评分缺口', unscored), render('已产分且有运行或评测异常', exceptions), render('明确无异常的零分', zero)]
}
