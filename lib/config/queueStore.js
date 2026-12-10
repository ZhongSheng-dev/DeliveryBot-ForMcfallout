'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

const { DEFAULT_RUNTIME_ROOT } = require('../auth/accountManager')
const {
  validateTaskConfig,
  normalizeLeftoverConfig,
  normalizeLimitsConfig,
  filtersMayOverlap
} = require('./taskConfig')
const presetStore = require('./presetStore')

const QUEUE_FILENAME = 'queue.json'
const VALID_ON_JOB_ERROR = new Set(['stop', 'skip'])
const ENDLESS_MODES = new Set(['continuous_watch', 'keep_stock'])

const queueError = (code, status = 400, extra = {}) => Object.assign(new Error(code), { code, status, ...extra })

function queueFilePath (runtimeRoot = DEFAULT_RUNTIME_ROOT) {
  return path.join(runtimeRoot, QUEUE_FILENAME)
}

function readJsonSafe (filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(raw)
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null
    throw error
  }
}

function writeJsonAtomic (filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  const payload = JSON.stringify(data, null, 2) + '\n'
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
  try {
    fs.renameSync(tmpPath, filePath)
  } catch (error) {
    fs.rmSync(tmpPath, { force: true })
    throw error
  }
}

function defaultJobStats () {
  return {
    delivered: 0,
    trips: 0,
    startedAt: null,
    finishedAt: null,
    outcome: null,
    warning: null,
    error: null
  }
}

function normalizeQueueData (raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      schemaVersion: '1.0.0',
      loop: false,
      onJobError: 'stop',
      jobs: [],
      updatedAt: null
    }
  }
  const onJobError = VALID_ON_JOB_ERROR.has(raw.onJobError) ? raw.onJobError : 'stop'
  const jobs = Array.isArray(raw.jobs)
    ? raw.jobs.filter(j => j && typeof j === 'object' && typeof j.id === 'string' && j.config)
    : []
  return {
    schemaVersion: '1.0.0',
    loop: raw.loop === true,
    onJobError,
    jobs,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null
  }
}

function getQueue ({ runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  return normalizeQueueData(readJsonSafe(queueFilePath(runtimeRoot)))
}

function saveQueue (queue, { runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  const next = {
    schemaVersion: '1.0.0',
    loop: queue.loop === true,
    onJobError: VALID_ON_JOB_ERROR.has(queue.onJobError) ? queue.onJobError : 'stop',
    jobs: Array.isArray(queue.jobs) ? queue.jobs : [],
    updatedAt: new Date().toISOString()
  }
  writeJsonAtomic(queueFilePath(runtimeRoot), next)
  return next
}

function saveQueueSettings ({ loop, onJobError } = {}, { runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  const queue = getQueue({ runtimeRoot })
  if (typeof loop === 'boolean') queue.loop = loop
  if (onJobError !== undefined) {
    if (!VALID_ON_JOB_ERROR.has(onJobError)) {
      throw queueError('invalid_queue_on_job_error', 400, { onJobError })
    }
    queue.onJobError = onJobError
  }
  return saveQueue(queue, { runtimeRoot })
}

function buildJobRecord (input, existing = null) {
  const name = typeof input.name === 'string' && input.name.trim()
    ? input.name.trim()
    : (existing?.name || '未命名工作')

  const rawCfg = input.config || existing?.config
  const mergedRawCfg = {
    ...rawCfg,
    ...(input.leftover !== undefined ? { leftover: input.leftover } : {}),
    ...(input.limits !== undefined ? { limits: input.limits } : {})
  }
  const validatedConfig = validateTaskConfig(mergedRawCfg)
  const leftover = input.leftover !== undefined
    ? normalizeLeftoverConfig(input.leftover)
    : validatedConfig.leftover
  const limits = input.limits !== undefined
    ? normalizeLimitsConfig(input.limits)
    : validatedConfig.limits

  validatedConfig.leftover = leftover
  validatedConfig.limits = limits

  const nowIso = new Date().toISOString()
  return {
    id: existing?.id || `job-${randomUUID().slice(0, 8)}`,
    name,
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing ? existing.enabled !== false : true),
    sourcePresetId: input.sourcePresetId !== undefined ? (input.sourcePresetId || null) : (existing?.sourcePresetId || null),
    config: validatedConfig,
    leftover,
    limits,
    status: existing?.status || 'pending',
    stats: existing?.stats ? { ...defaultJobStats(), ...existing.stats } : defaultJobStats(),
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso
  }
}

function addJob (input, { runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  const queue = getQueue({ runtimeRoot })
  const job = buildJobRecord(input)
  queue.jobs.push(job)
  const saved = saveQueue(queue, { runtimeRoot })
  return { job, queue: saved }
}

function addJobFromPreset (presetIdOrName, overrides = {}, { runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  const preset = presetStore.getPreset(presetIdOrName, { runtimeRoot })
  if (!preset) throw queueError('preset_not_found', 404, { presetId: presetIdOrName })

  const mergedConfig = {
    ...structuredClone(preset.config),
    ...(overrides.modeOverride ? { mode: overrides.modeOverride } : {}),
    ...(overrides.config || {})
  }
  return addJob(
    {
      name: typeof overrides.name === 'string' && overrides.name.trim() ? overrides.name.trim() : preset.name,
      enabled: overrides.enabled !== false,
      sourcePresetId: preset.id,
      config: mergedConfig,
      leftover: overrides.leftover,
      limits: overrides.limits
    },
    { runtimeRoot }
  )
}

function updateJob (jobId, patch, { runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  const queue = getQueue({ runtimeRoot })
  const idx = queue.jobs.findIndex(j => j.id === jobId)
  if (idx === -1) throw queueError('job_not_found', 404, { jobId })
  const current = queue.jobs[idx]
  const updated = buildJobRecord(patch, current)
  if (typeof patch.status === 'string') updated.status = patch.status
  if (patch.stats && typeof patch.stats === 'object') {
    updated.stats = { ...updated.stats, ...patch.stats }
  }
  queue.jobs[idx] = updated
  const saved = saveQueue(queue, { runtimeRoot })
  return { job: updated, queue: saved }
}

function removeJob (jobId, { runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  const queue = getQueue({ runtimeRoot })
  const idx = queue.jobs.findIndex(j => j.id === jobId)
  if (idx === -1) return { deleted: false, queue }
  const [removed] = queue.jobs.splice(idx, 1)
  const saved = saveQueue(queue, { runtimeRoot })
  return { deleted: true, removed, queue: saved }
}

function duplicateJob (jobId, { runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  const queue = getQueue({ runtimeRoot })
  const idx = queue.jobs.findIndex(j => j.id === jobId)
  if (idx === -1) throw queueError('job_not_found', 404, { jobId })
  const src = queue.jobs[idx]
  const copy = buildJobRecord({
    name: `${src.name} (複製)`,
    enabled: src.enabled,
    sourcePresetId: src.sourcePresetId,
    config: structuredClone(src.config),
    leftover: structuredClone(src.leftover),
    limits: structuredClone(src.limits)
  })
  queue.jobs.splice(idx + 1, 0, copy)
  const saved = saveQueue(queue, { runtimeRoot })
  return { job: copy, queue: saved }
}

function reorderJobs (orderedIds, { runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  if (!Array.isArray(orderedIds)) throw queueError('invalid_reorder_payload', 400)
  const queue = getQueue({ runtimeRoot })
  const byId = new Map(queue.jobs.map(j => [j.id, j]))
  const next = []
  const seen = new Set()
  for (const id of orderedIds) {
    if (byId.has(id) && !seen.has(id)) {
      next.push(byId.get(id))
      seen.add(id)
    }
  }
  for (const job of queue.jobs) {
    if (!seen.has(job.id)) next.push(job)
  }
  queue.jobs = next
  return saveQueue(queue, { runtimeRoot })
}

function resetQueueStatuses ({ runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  const queue = getQueue({ runtimeRoot })
  for (const job of queue.jobs) {
    job.status = 'pending'
    job.stats = defaultJobStats()
  }
  return saveQueue(queue, { runtimeRoot })
}

function analyzeQueueWarnings (queue) {
  const warnings = []
  const enabledJobs = (queue?.jobs || []).filter(j => j.enabled !== false)

  for (let i = 0; i < enabledJobs.length; i++) {
    const job = enabledJobs[i]
    const mode = job.config?.mode
    const hasLimit = Boolean(job.limits?.maxTrips || job.limits?.maxDurationMinutes || job.config?.limits?.maxTrips || job.config?.limits?.maxDurationMinutes)
    const isLast = i === enabledJobs.length - 1
    if (ENDLESS_MODES.has(mode) && !isLast && !hasLimit) {
      warnings.push({
        code: 'endless_mode_blocks_next_job',
        severity: 'error',
        jobId: job.id,
        jobName: job.name,
        message: `工作「${job.name}」為長期掛機模式且非最後一個，請設定時間或趟數上限，或將其移至佇列最後。`
      })
    }

    if (i + 1 < enabledJobs.length) {
      const next = enabledJobs[i + 1]
      if (filtersMayOverlap(job.config?.itemFilter, next.config?.itemFilter)) {
        warnings.push({
          code: 'adjacent_filter_overlap',
          severity: 'warn',
          jobId: job.id,
          nextJobId: next.id,
          message: `相鄰工作「${job.name}」與「${next.name}」物品篩選重疊，交接時將強制依殘留規則清空背包與終界箱。`
        })
      }
    }
  }

  return warnings
}

module.exports = {
  ENDLESS_MODES,
  queueError,
  queueFilePath,
  getQueue,
  saveQueue,
  saveQueueSettings,
  addJob,
  addJobFromPreset,
  updateJob,
  removeJob,
  duplicateJob,
  reorderJobs,
  resetQueueStatuses,
  analyzeQueueWarnings
}
