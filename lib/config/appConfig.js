'use strict'

const fs = require('node:fs')
const path = require('node:path')

const PROJECT_ROOT = path.resolve(__dirname, '../..')
const DEFAULT_CONFIG_DIR = path.join(PROJECT_ROOT, 'config')
const DEFAULT_EXAMPLE_CONFIG_PATH = path.join(DEFAULT_CONFIG_DIR, 'app.example.json')
const DEFAULT_LOCAL_CONFIG_PATH = path.join(DEFAULT_CONFIG_DIR, 'app.json')

function readJsonSafe (filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null
    throw error
  }
}

function normalizeHost (value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

function normalizePort (value, fallback) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n >= 1 && n <= 65535 ? n : fallback
}

function splitPathList (raw) {
  if (Array.isArray(raw)) return raw.map(v => String(v || '').trim()).filter(Boolean)
  if (typeof raw !== 'string') return []
  return raw
    .split(/[;,]/)
    .map(v => v.trim())
    .filter(Boolean)
}

function loadAppConfig (options = {}) {
  const projectRoot = options.projectRoot || PROJECT_ROOT
  const examplePath = options.exampleConfigPath || path.join(projectRoot, 'config', 'app.example.json')
  const localPath = options.localConfigPath || path.join(projectRoot, 'config', 'app.json')
  const env = options.env || process.env

  const exampleCfg = readJsonSafe(examplePath) || {}
  const localCfg = readJsonSafe(localPath) || {}

  const serverRaw = { ...(exampleCfg.server || {}), ...(localCfg.server || {}) }
  const webuiRaw = { ...(exampleCfg.webui || {}), ...(localCfg.webui || {}) }
  const accountsRaw = { ...(exampleCfg.accounts || {}), ...(localCfg.accounts || {}) }
  const defaultsRaw = { ...(exampleCfg.defaults || {}), ...(localCfg.defaults || {}) }
  const reconnectRaw = { ...(exampleCfg.reconnect || {}), ...(localCfg.reconnect || {}) }
  const notificationsRaw = { ...(exampleCfg.notifications || {}), ...(localCfg.notifications || {}) }

  const server = {
    host: normalizeHost(env.DELIVERYBOT_MC_HOST, normalizeHost(serverRaw.host, 'mcfallout.net')),
    port: normalizePort(env.DELIVERYBOT_MC_PORT, normalizePort(serverRaw.port, 25565)),
    version: normalizeHost(env.DELIVERYBOT_MC_VERSION, normalizeHost(serverRaw.version, '1.21.11'))
  }

  const webui = {
    host: normalizeHost(env.DELIVERYBOT_HOST, normalizeHost(webuiRaw.host, '127.0.0.1')),
    port: normalizePort(env.DELIVERYBOT_PORT, normalizePort(webuiRaw.port, 3738))
  }

  const runtimeRoot = normalizeHost(
    env.DELIVERYBOT_RUNTIME_ROOT,
    normalizeHost(localCfg.runtimeRoot, path.join(projectRoot, '.runtime'))
  )
  const resolvedRuntimeRoot = path.isAbsolute(runtimeRoot) ? runtimeRoot : path.resolve(projectRoot, runtimeRoot)

  const importExternalCaches = accountsRaw.importExternalCaches !== false
  const candidateRoots = []
  const addCandidate = raw => {
    if (!raw || typeof raw !== 'string' || !raw.trim()) return
    const resolved = path.isAbsolute(raw.trim()) ? raw.trim() : path.resolve(projectRoot, raw.trim())
    if (!candidateRoots.includes(resolved)) candidateRoots.push(resolved)
  }

  if (importExternalCaches) {
    for (const p of splitPathList(accountsRaw.externalCacheRoots)) addCandidate(p)
    for (const p of splitPathList(env.DELIVERYBOT_EXTERNAL_CACHE_ROOTS)) addCandidate(p)
  }

  const storageDirRaw = normalizeHost(accountsRaw.storageDir, '.runtime/accounts')
  const storageDir = path.isAbsolute(storageDirRaw) ? storageDirRaw : path.resolve(projectRoot, storageDirRaw)

  return {
    projectRoot,
    runtimeRoot: resolvedRuntimeRoot,
    server,
    webui,
    accounts: {
      storageDir,
      importExternalCaches,
      externalCacheRoots: candidateRoots
    },
    defaults: {
      shard: normalizeHost(defaultsRaw.shard, '1'),
      travelType: normalizeHost(defaultsRaw.travelType, 'homes'),
      sourceTravelTarget: normalizeHost(defaultsRaw.sourceTravelTarget, 'start'),
      targetTravelTarget: normalizeHost(defaultsRaw.targetTravelTarget, 'end'),
      dimension: normalizeHost(defaultsRaw.dimension, 'overworld')
    },
    reconnect: {
      enabled: reconnectRaw.enabled === true,
      maxRetries: Number.isSafeInteger(Number(reconnectRaw.maxRetries)) ? Number(reconnectRaw.maxRetries) : 3,
      delaysMs: Array.isArray(reconnectRaw.delaysMs) && reconnectRaw.delaysMs.length > 0
        ? reconnectRaw.delaysMs.map(Number).filter(n => Number.isSafeInteger(n) && n >= 100)
        : [10000, 30000, 60000]
    },
    notifications: {
      discordWebhookUrl: normalizeHost(env.DELIVERYBOT_DISCORD_WEBHOOK_URL, normalizeHost(notificationsRaw.discordWebhookUrl, '')) || null
    }
  }
}

module.exports = {
  PROJECT_ROOT,
  DEFAULT_CONFIG_DIR,
  DEFAULT_EXAMPLE_CONFIG_PATH,
  DEFAULT_LOCAL_CONFIG_PATH,
  loadAppConfig
}
