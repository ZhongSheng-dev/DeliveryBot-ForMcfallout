'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const {
  MODE_LABELS,
  TOPOLOGY_LABELS,
  normalizeMode,
  validateTaskConfig
} = require('./taskConfig')

const DEFAULT_RUNTIME_ROOT = path.resolve(__dirname, '../../.runtime')
const PRESETS_FILENAME = 'presets.json'
const ACTIVE_CONFIG_FILENAME = 'active-config.json'

const presetError = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra })

function normalizeSearchText (value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replaceAll('界符盒', '界伏盒')
}

function presetsFilePath (runtimeRoot = DEFAULT_RUNTIME_ROOT) {
  return path.join(runtimeRoot, PRESETS_FILENAME)
}

function activeConfigFilePath (runtimeRoot = DEFAULT_RUNTIME_ROOT) {
  return path.join(runtimeRoot, ACTIVE_CONFIG_FILENAME)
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

function readPresetStore (runtimeRoot = DEFAULT_RUNTIME_ROOT) {
  const parsed = readJsonSafe(presetsFilePath(runtimeRoot))
  const list = Array.isArray(parsed?.presets) ? parsed.presets : []
  return list.filter(p => p && typeof p === 'object' && typeof p.id === 'string' && typeof p.name === 'string')
}

function listPresets ({ runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  const presets = readPresetStore(runtimeRoot)
  return [...presets].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
}

function getPreset (idOrName, { runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  if (typeof idOrName !== 'string' || !idOrName.trim()) return null
  const needle = idOrName.trim()
  const needleLower = needle.toLowerCase()
  const presets = readPresetStore(runtimeRoot)
  return presets.find(p => p.id === needle) ||
    presets.find(p => p.name.trim().toLowerCase() === needleLower) ||
    null
}

function buildSearchableText (preset) {
  const cfg = preset.config || {}
  const parts = [
    preset.id,
    preset.name,
    preset.description,
    ...(Array.isArray(preset.tags) ? preset.tags : []),
    cfg.topology,
    TOPOLOGY_LABELS[cfg.topology],
    cfg.mode,
    MODE_LABELS[cfg.mode],
    cfg.account,
    ...(cfg.itemFilter?.customItemIds || []),
    ...(cfg.sources || []).flatMap(s => [s.shard, `分流${s.shard}`, s.travelTarget, s.label, s.dimension]),
    ...(cfg.targets || []).flatMap(t => [t.shard, `分流${t.shard}`, t.travelTarget, t.label, t.dimension])
  ]
  return normalizeSearchText(parts.filter(Boolean).join(' '))
}

function findPresets (query, { runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  const all = listPresets({ runtimeRoot })
  const normalizedQuery = normalizeSearchText(query)
  if (!normalizedQuery) return all
  const terms = normalizedQuery.split(/\s+/).filter(Boolean)
  return all.filter(preset => {
    const haystack = buildSearchableText(preset)
    return terms.every(term => haystack.includes(term))
  })
}

function normalizeTags (tags) {
  if (!Array.isArray(tags)) return []
  return [...new Set(tags.map(t => String(t || '').trim()).filter(Boolean))].slice(0, 16)
}

function savePreset ({ name, description = '', tags = [], config, overwrite = false } = {}, { runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 64) {
    throw presetError('invalid_preset_name', { name })
  }
  const cleanName = name.trim()
  const cleanDescription = typeof description === 'string' ? description.trim().slice(0, 240) : ''
  const cleanTags = normalizeTags(tags)
  const validatedConfig = validateTaskConfig(config)

  const presets = readPresetStore(runtimeRoot)
  const existingIdx = presets.findIndex(p => p.name.trim().toLowerCase() === cleanName.toLowerCase())
  if (existingIdx !== -1 && !overwrite) {
    throw presetError('preset_already_exists', { name: cleanName, existingId: presets[existingIdx].id })
  }

  const nowIso = new Date().toISOString()
  let saved
  if (existingIdx !== -1) {
    saved = {
      ...presets[existingIdx],
      name: cleanName,
      description: cleanDescription,
      tags: cleanTags,
      config: validatedConfig,
      updatedAt: nowIso
    }
    presets[existingIdx] = saved
  } else {
    saved = {
      id: `preset-${randomUUID().slice(0, 8)}`,
      name: cleanName,
      description: cleanDescription,
      tags: cleanTags,
      config: validatedConfig,
      createdAt: nowIso,
      updatedAt: nowIso
    }
    presets.push(saved)
  }

  writeJsonAtomic(presetsFilePath(runtimeRoot), {
    schemaVersion: '1.0.0',
    presets
  })
  return saved
}

function setActiveConfig (config, { runtimeRoot = DEFAULT_RUNTIME_ROOT, appliedPresetId = null, appliedPresetName = null } = {}) {
  const validatedConfig = validateTaskConfig(config)
  const activeState = {
    schemaVersion: '1.0.0',
    appliedPresetId,
    appliedPresetName,
    appliedAt: new Date().toISOString(),
    config: validatedConfig
  }
  writeJsonAtomic(activeConfigFilePath(runtimeRoot), activeState)
  return activeState
}

function applyPreset (idOrName, { runtimeRoot = DEFAULT_RUNTIME_ROOT, persistActive = true, modeOverride = null } = {}) {
  const preset = getPreset(idOrName, { runtimeRoot })
  if (!preset) throw presetError('preset_not_found', { idOrName })

  const nextRaw = modeOverride ? { ...preset.config, mode: normalizeMode(modeOverride) } : preset.config
  const validatedConfig = validateTaskConfig(nextRaw)
  const activeState = {
    schemaVersion: '1.0.0',
    appliedPresetId: preset.id,
    appliedPresetName: preset.name,
    appliedAt: new Date().toISOString(),
    config: validatedConfig
  }
  if (persistActive !== false) {
    writeJsonAtomic(activeConfigFilePath(runtimeRoot), activeState)
  }
  return { preset, activeState }
}

function getActiveConfig ({ runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  const parsed = readJsonSafe(activeConfigFilePath(runtimeRoot))
  if (!parsed || typeof parsed !== 'object' || !parsed.config) return null
  return parsed
}

function deletePreset (idOrName, { runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  if (typeof idOrName !== 'string' || !idOrName.trim()) {
    throw presetError('preset_not_found', { idOrName })
  }
  const needle = idOrName.trim()
  const needleLower = needle.toLowerCase()
  const presets = readPresetStore(runtimeRoot)
  const idx = presets.findIndex(p => p.id === needle || p.name.trim().toLowerCase() === needleLower)
  if (idx === -1) throw presetError('preset_not_found', { idOrName })

  const [removed] = presets.splice(idx, 1)
  writeJsonAtomic(presetsFilePath(runtimeRoot), {
    schemaVersion: '1.0.0',
    presets
  })

  const active = getActiveConfig({ runtimeRoot })
  if (active && active.appliedPresetId === removed.id) {
    writeJsonAtomic(activeConfigFilePath(runtimeRoot), {
      ...active,
      appliedPresetId: null
    })
  }

  return { deleted: true, preset: removed }
}

module.exports = {
  DEFAULT_RUNTIME_ROOT,
  presetError,
  normalizeSearchText,
  listPresets,
  getPreset,
  findPresets,
  savePreset,
  setActiveConfig,
  applyPreset,
  getActiveConfig,
  deletePreset
}
