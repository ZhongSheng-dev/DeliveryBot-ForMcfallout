'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { DEFAULT_RUNTIME_ROOT } = require('../auth/accountManager')
const { loadAppConfig } = require('./appConfig')

const SETTINGS_FILENAME = 'settings.json'

function getSettingsFilePath (runtimeRoot = DEFAULT_RUNTIME_ROOT) {
  return path.join(runtimeRoot, SETTINGS_FILENAME)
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

function normalizeAutoReconnect (raw, fallback) {
  const base = fallback || { enabled: false, maxRetries: 3, delaysMs: [10000, 30000, 60000] }
  if (!raw || typeof raw !== 'object') return { ...base, delaysMs: [...base.delaysMs] }
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled
  const maxRetries = Number.isSafeInteger(Number(raw.maxRetries)) && Number(raw.maxRetries) >= 0 && Number(raw.maxRetries) <= 20
    ? Number(raw.maxRetries)
    : base.maxRetries
  const delaysMs = Array.isArray(raw.delaysMs) && raw.delaysMs.length > 0
    ? raw.delaysMs.map(n => Number(n)).filter(n => Number.isSafeInteger(n) && n >= 100 && n <= 600000)
    : base.delaysMs
  return {
    enabled,
    maxRetries,
    delaysMs: delaysMs.length > 0 ? delaysMs : [...base.delaysMs]
  }
}

function normalizeWebhookUrl (raw) {
  if (raw === null || raw === undefined || raw === '') return null
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('invalid_webhook_url'), { code: 'invalid_webhook_url', status: 400 })
  }
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('bad_protocol')
    }
    return parsed.href
  } catch {
    throw Object.assign(new Error('invalid_webhook_url'), { code: 'invalid_webhook_url', status: 400 })
  }
}

function getSettings ({ runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  const appCfg = loadAppConfig()
  const fallbackReconnect = appCfg.reconnect || { enabled: false, maxRetries: 3, delaysMs: [10000, 30000, 60000] }
  const fallbackWebhook = appCfg.notifications?.discordWebhookUrl || null
  const parsed = readJsonSafe(getSettingsFilePath(runtimeRoot))

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      schemaVersion: '1.0.0',
      defaultAccount: null,
      discordWebhookUrl: fallbackWebhook,
      autoReconnect: normalizeAutoReconnect(null, fallbackReconnect),
      skipTravelWithinBlocks: 12,
      updatedAt: null
    }
  }

  const defaultAccount = typeof parsed.defaultAccount === 'string' && parsed.defaultAccount.trim()
    ? parsed.defaultAccount.trim()
    : null
  const discordWebhookUrl = typeof parsed.discordWebhookUrl === 'string' && parsed.discordWebhookUrl.trim()
    ? parsed.discordWebhookUrl.trim()
    : (parsed.discordWebhookUrl === null ? null : fallbackWebhook)
  const skipDist = Number(parsed.skipTravelWithinBlocks)
  const skipTravelWithinBlocks = Number.isFinite(skipDist) && skipDist >= 0 && skipDist <= 64 ? skipDist : 12

  return {
    schemaVersion: '1.0.0',
    defaultAccount,
    discordWebhookUrl,
    autoReconnect: normalizeAutoReconnect(parsed.autoReconnect, fallbackReconnect),
    skipTravelWithinBlocks,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null
  }
}

function updateSettings (patch = {}, { runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  const current = getSettings({ runtimeRoot })
  const next = {
    ...current,
    updatedAt: new Date().toISOString()
  }

  if (Object.prototype.hasOwnProperty.call(patch, 'defaultAccount')) {
    const account = patch.defaultAccount
    if (account === null || account === undefined || account === '') {
      next.defaultAccount = null
    } else if (typeof account === 'string' && account.trim()) {
      next.defaultAccount = account.trim()
    } else {
      throw Object.assign(new Error('invalid_default_account'), { code: 'invalid_default_account', status: 400 })
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, 'discordWebhookUrl')) {
    next.discordWebhookUrl = normalizeWebhookUrl(patch.discordWebhookUrl)
  }

  if (Object.prototype.hasOwnProperty.call(patch, 'autoReconnect')) {
    next.autoReconnect = normalizeAutoReconnect(patch.autoReconnect, current.autoReconnect)
  }

  if (Object.prototype.hasOwnProperty.call(patch, 'skipTravelWithinBlocks')) {
    const val = Number(patch.skipTravelWithinBlocks)
    if (!Number.isFinite(val) || val < 0 || val > 64) {
      throw Object.assign(new Error('invalid_skip_travel_distance'), { code: 'invalid_skip_travel_distance', status: 400 })
    }
    next.skipTravelWithinBlocks = val
  }

  writeJsonAtomic(getSettingsFilePath(runtimeRoot), next)
  return next
}

function setDefaultAccount (account, { runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  return updateSettings({ defaultAccount: account }, { runtimeRoot })
}

function resolveEffectiveAccount (selector, { runtimeRoot = DEFAULT_RUNTIME_ROOT } = {}) {
  if (!selector || selector === 'default') {
    const saved = getSettings({ runtimeRoot }).defaultAccount
    return saved || 'default'
  }
  return selector
}

module.exports = {
  getSettingsFilePath,
  getSettings,
  updateSettings,
  setDefaultAccount,
  resolveEffectiveAccount
}
