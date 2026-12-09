'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')

const { loadAppConfig } = require('../config/appConfig')
const { createAuthRequestObserver } = require('./authDiagnostics')

const DEFAULT_ACCOUNT_ID = 'default'
const LOCAL_ACCOUNT_USERNAME = 'deliverybot'
const LOCAL_ACCOUNTS_SUBDIR = 'accounts'
const LOCAL_REGISTRY_FILENAME = 'registry.json'

function getRuntimeDefaults () {
  const cfg = loadAppConfig()
  return {
    runtimeRoot: cfg.runtimeRoot,
    externalCacheRoots: cfg.accounts.externalCacheRoots,
    importExternalCaches: cfg.accounts.importExternalCaches,
    server: cfg.server
  }
}

const DEFAULT_RUNTIME_ROOT = getRuntimeDefaults().runtimeRoot

const isFingerprint = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const isGameName = value => typeof value === 'string' && /^[A-Za-z0-9_]{1,16}$/.test(value)
const accountError = (code, status = 409, extra = {}) => {
  const { message, ...rest } = extra || {}
  return Object.assign(new Error(typeof message === 'string' && message ? message : code), { code, status, ...rest })
}

function isValidJavaProfile (profile) {
  const uuid = typeof profile?.id === 'string' ? profile.id.replaceAll('-', '').toLowerCase() : ''
  return /^[a-f0-9]{32}$/.test(uuid) && isGameName(profile?.name)
}

function extractHttpStatusFromError (err) {
  if (!err || typeof err !== 'object') return null
  if (Number.isInteger(err.httpStatus) && err.httpStatus >= 100 && err.httpStatus <= 599) return err.httpStatus
  if (Number.isInteger(err.status) && err.status >= 100 && err.status <= 599) return err.status
  const msg = typeof err.message === 'string' ? err.message : ''
  const match = msg.match(/\b([45]\d{2})\b/)
  return match ? Number(match[1]) : null
}

function sleepAbortable (ms, signal) {
  if (signal?.aborted) return Promise.reject(accountError('login_cancelled', 499))
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(accountError('login_cancelled', 499))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function fetchJavaProfileDirect (accessToken, fetchFn, dispatcher) {
  const init = {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'User-Agent': 'MinecraftLauncher/2.2.10675'
    }
  }
  if (dispatcher) init.dispatcher = dispatcher
  const res = await fetchFn('https://api.minecraftservices.com/minecraft/profile', init)
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '')
    const err = new Error(`${res.status} ${res.statusText || ''} ${bodyText}`.trim())
    err.httpStatus = res.status
    const retryHeader = res.headers?.get?.('retry-after')
    if (retryHeader) err.retryAfter = retryHeader
    throw err
  }
  return await res.json()
}

function buildProfileUnavailableError ({ authSnapshot, lastError }) {
  const requests = Array.isArray(authSnapshot?.requests) ? authSnapshot.requests : []
  const lastProfileReq = [...requests].reverse().find(r => r.stage === 'java_profile') || null
  const httpStatus = extractHttpStatusFromError(lastError) ?? lastProfileReq?.status ?? null
  const networkCode = lastProfileReq?.safeCode || lastError?.code || lastError?.cause?.code || null

  let reason = authSnapshot?.lastFailureCategory || 'java_profile_unavailable'
  let message = '無法取得 Minecraft Java 版個人檔案。'
  let errStatus = 400

  if (httpStatus === 404) {
    reason = 'java_profile_not_found'
    message = '此 Microsoft 帳號查無 Minecraft Java 版個人檔案 (HTTP 404)。請確認瀏覽器登入的是擁有 Minecraft Java 版的帳號，建議使用無痕視窗避免自動登入其他 Windows 帳號。'
  } else if (httpStatus === 429) {
    reason = 'java_profile_rate_limited'
    errStatus = 429
    message = 'Minecraft 驗證伺服器暫時限流 (HTTP 429)，自動重試後仍失敗，請稍候 1 至 2 分鐘後再試。'
  } else if (httpStatus === 401 || httpStatus === 403) {
    reason = httpStatus === 401 ? 'minecraft_java_token_rejected' : 'java_profile_forbidden'
    message = `Minecraft Java 登入權杖遭到拒絕 (HTTP ${httpStatus})，請重新點擊登入並完成授權。`
  } else if (httpStatus && httpStatus >= 500) {
    reason = 'minecraft_profile_http_error'
    errStatus = 502
    message = `Minecraft 官方驗證伺服器暫時異常 (HTTP ${httpStatus})，自動重試後仍失敗，請稍後再試。`
  } else if (networkCode) {
    reason = 'network_error'
    errStatus = 502
    message = `連線至 Minecraft 個人檔案伺服器失敗 (${networkCode})，請檢查網路連線後重試。`
  } else if (lastError?.message) {
    message = `無法取得 Minecraft Java 版個人檔案 (${lastError.message})。`
  }

  return accountError('minecraft_java_profile_unavailable', errStatus, {
    message,
    httpStatus,
    networkCode,
    reason,
    authSnapshot
  })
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

function isDirectory (dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return false
  try {
    return Boolean(fs.lstatSync(dirPath, { throwIfNoEntry: false })?.isDirectory())
  } catch {
    return false
  }
}

function folderHasAuthCache (dirPath) {
  if (!isDirectory(dirPath)) return false
  try {
    const files = fs.readdirSync(dirPath)
    return files.some(f => f.endsWith('_mca-cache.json') || f.endsWith('_live-cache.json'))
  } catch {
    return false
  }
}

function normalizeUuidToFingerprint (rawUuid) {
  const normalized = typeof rawUuid === 'string' ? rawUuid.replaceAll('-', '').toLowerCase() : ''
  if (!/^[a-f0-9]{32}$/.test(normalized)) return null
  return createHash('sha256').update(normalized).digest('hex')
}

function authCacheUsernameHash (username) {
  return createHash('sha1').update(username ?? '', 'binary').digest('hex').slice(0, 6)
}

function inferCacheUsername (fileName, profileName) {
  const prefix = String(fileName || '').split('_')[0]
  for (const candidate of [LOCAL_ACCOUNT_USERNAME, profileName, 'user', 'minecraft']) {
    if (candidate && authCacheUsernameHash(candidate) === prefix) return candidate
  }
  return LOCAL_ACCOUNT_USERNAME
}

function localAccountsDir (runtimeRoot = DEFAULT_RUNTIME_ROOT) {
  return path.join(runtimeRoot, LOCAL_ACCOUNTS_SUBDIR)
}

function localRegistryPath (runtimeRoot = DEFAULT_RUNTIME_ROOT) {
  return path.join(localAccountsDir(runtimeRoot), LOCAL_REGISTRY_FILENAME)
}

function readLocalAccounts (runtimeRoot = DEFAULT_RUNTIME_ROOT) {
  const registry = readJsonSafe(localRegistryPath(runtimeRoot))
  const list = Array.isArray(registry?.accounts) ? registry.accounts : []
  const dir = localAccountsDir(runtimeRoot)
  const out = []

  for (const rec of list) {
    if (!rec || typeof rec !== 'object') continue
    if (!isFingerprint(rec.id) || !isGameName(rec.name)) continue
    if (typeof rec.cacheKey !== 'string' || !/^[a-f0-9]{32}$/.test(rec.cacheKey)) continue
    const profilesFolder = path.join(dir, `cache-${rec.cacheKey}`)
    if (!isDirectory(profilesFolder)) continue
    out.push({
      id: rec.id,
      name: rec.name,
      fingerprint: rec.id,
      username: typeof rec.username === 'string' && rec.username.trim() ? rec.username.trim() : LOCAL_ACCOUNT_USERNAME,
      profilesFolder,
      cacheKey: rec.cacheKey,
      isDefault: false,
      cacheAvailable: folderHasAuthCache(profilesFolder),
      source: 'local',
      createdAt: rec.createdAt || null,
      updatedAt: rec.updatedAt || null
    })
  }

  return out.sort((a, b) => a.name.localeCompare(b.name))
}

function removeLocalAccount (idOrName, { runtimeRoot = DEFAULT_RUNTIME_ROOT, externalCacheRoots } = {}) {
  if (typeof idOrName !== 'string' || !idOrName.trim()) {
    throw accountError('minecraft_account_unavailable', 404)
  }
  const needle = idOrName.trim()
  const needleLower = needle.toLowerCase()
  const registry = readJsonSafe(localRegistryPath(runtimeRoot))
  const list = Array.isArray(registry?.accounts) ? registry.accounts : []
  const idx = list.findIndex(rec => rec.id === needle || String(rec.name || '').toLowerCase() === needleLower)

  if (idx === -1) {
    const extAccounts = collectExternalAccounts({ externalCacheRoots })
    const isExt = extAccounts.some(acc => acc.id === needle || String(acc.name || '').toLowerCase() === needleLower)
    if (isExt) throw accountError('cannot_delete_external_account', 400)
    return { deleted: false, account: null }
  }

  const [removed] = list.splice(idx, 1)
  writeJsonAtomic(localRegistryPath(runtimeRoot), {
    schemaVersion: '1.0.0',
    accounts: list
  })

  if (typeof removed.cacheKey === 'string' && /^[a-f0-9]{32}$/.test(removed.cacheKey)) {
    const folder = path.join(localAccountsDir(runtimeRoot), `cache-${removed.cacheKey}`)
    try {
      fs.rmSync(folder, { recursive: true, force: true })
    } catch {}
  }

  return { deleted: true, account: removed }
}

function readDirectExternalCacheFolder (folderPath) {
  if (!isDirectory(folderPath)) return []
  const files = fs.readdirSync(folderPath)
  const found = []
  for (const file of files) {
    if (!file.endsWith('_mca-cache.json')) continue
    const parsed = readJsonSafe(path.join(folderPath, file))
    const profile = parsed?.mcaProfile || parsed?.profile
    if (!isGameName(profile?.name)) continue
    const fingerprint = normalizeUuidToFingerprint(profile?.id)
    if (!fingerprint) continue
    found.push({
      id: fingerprint,
      name: profile.name,
      fingerprint,
      username: inferCacheUsername(file, profile.name),
      profilesFolder: folderPath,
      isDefault: false,
      cacheAvailable: true,
      source: 'external'
    })
  }
  return found
}

function collectExternalAccounts (options = {}) {
  const defaults = getRuntimeDefaults()
  const externalRoots = Array.isArray(options.externalCacheRoots)
    ? options.externalCacheRoots
    : (defaults.importExternalCaches !== false ? defaults.externalCacheRoots : [])

  const seenDirs = new Set()
  const accounts = []

  for (const rootDir of externalRoots) {
    if (!rootDir || typeof rootDir !== 'string') continue
    const resolved = path.resolve(rootDir)
    if (seenDirs.has(resolved) || !isDirectory(resolved)) continue
    seenDirs.add(resolved)
    if (folderHasAuthCache(resolved)) {
      accounts.push(...readDirectExternalCacheFolder(resolved))
    }
  }
  return accounts
}

function mergeAccountsUnique (localAccounts, externalAccounts) {
  const byFingerprint = new Map()
  const result = []

  const tryAdd = acc => {
    if (isFingerprint(acc.fingerprint)) {
      if (byFingerprint.has(acc.fingerprint)) return
      byFingerprint.set(acc.fingerprint, acc)
    }
    result.push(acc)
  }

  for (const acc of localAccounts) tryAdd(acc)
  for (const acc of externalAccounts) tryAdd(acc)
  return result
}

function isProcessAlive (pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function locksDirectory (runtimeRoot = DEFAULT_RUNTIME_ROOT) {
  return path.join(runtimeRoot, 'locks')
}

function readActiveDeliveryLocks (runtimeRoot = DEFAULT_RUNTIME_ROOT, { isProcessAliveFn = isProcessAlive, pruneStale = true } = {}) {
  const dir = locksDirectory(runtimeRoot)
  if (!isDirectory(dir)) return []
  const active = []
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.lock.json')) continue
    const lockPath = path.join(dir, file)
    const parsed = readJsonSafe(lockPath)
    if (!parsed || typeof parsed !== 'object') {
      if (pruneStale) fs.rmSync(lockPath, { force: true })
      continue
    }
    if (!isProcessAliveFn(parsed.pid)) {
      if (pruneStale) fs.rmSync(lockPath, { force: true })
      continue
    }
    active.push({ ...parsed, lockPath })
  }
  return active
}

function accountMatches (left, right) {
  if (!left || !right) return false
  const leftId = left.id || left.accountId || null
  const rightId = right.id || right.accountId || null
  if (leftId && rightId && leftId === rightId) return true
  if (isFingerprint(left.fingerprint) && isFingerprint(right.fingerprint) && left.fingerprint === right.fingerprint) return true
  return false
}

async function checkAccountConflict (account, options = {}) {
  const defaults = getRuntimeDefaults()
  const runtimeRoot = options.runtimeRoot || defaults.runtimeRoot
  const isProcessAliveFn = options.isProcessAliveFn || isProcessAlive
  const currentOwner = options.currentOwner || null

  const activeLocks = readActiveDeliveryLocks(runtimeRoot, { isProcessAliveFn, pruneStale: true })
  for (const lock of activeLocks) {
    if (currentOwner) {
      if (currentOwner.lockId && lock.lockId === currentOwner.lockId) continue
      if (currentOwner.pid && lock.pid === currentOwner.pid && lock.accountId === account.id) continue
    }
    if (accountMatches(account, { id: lock.accountId, fingerprint: lock.fingerprint })) {
      return {
        ok: false,
        reason: 'account_in_use_by_deliverybot',
        occupiedByDeliveryBot: true,
        conflictDetail: lock
      }
    }
  }

  return {
    ok: true,
    reason: null,
    occupiedByDeliveryBot: false,
    conflictDetail: null
  }
}

function releaseAccountLock (lockPath, expectedLockId = null) {
  if (!lockPath) return false
  try {
    if (expectedLockId) {
      const current = readJsonSafe(lockPath)
      if (current && current.lockId !== expectedLockId) return false
    }
    fs.rmSync(lockPath, { force: true })
    return true
  } catch {
    return false
  }
}

async function acquireAccountLock (account, options = {}) {
  if (!account || !account.id) throw accountError('minecraft_account_unavailable', 404)
  const runtimeRoot = options.runtimeRoot || getRuntimeDefaults().runtimeRoot
  const conflict = await checkAccountConflict(account, options)
  if (!conflict.ok && !options.force) {
    throw accountError(conflict.reason, 409, { conflict })
  }

  const dir = locksDirectory(runtimeRoot)
  fs.mkdirSync(dir, { recursive: true })
  const rawKey = isFingerprint(account.fingerprint) ? account.fingerprint : account.id
  const lockKey = String(rawKey).replace(/[^a-zA-Z0-9_-]/g, '_')
  const lockPath = path.join(dir, `${lockKey}.lock.json`)
  const lock = {
    lockId: randomUUID(),
    pid: options.pid || process.pid,
    accountId: account.id,
    fingerprint: account.fingerprint || null,
    name: account.name || null,
    purpose: options.purpose || 'deliverybot',
    createdAt: new Date().toISOString()
  }

  const writeLock = () => fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  try {
    writeLock()
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    if (options.force) {
      fs.rmSync(lockPath, { force: true })
      writeLock()
    } else {
      const existing = readJsonSafe(lockPath)
      const aliveFn = options.isProcessAliveFn || isProcessAlive
      if (!existing || !aliveFn(existing.pid)) {
        fs.rmSync(lockPath, { force: true })
        writeLock()
      } else {
        throw accountError('account_in_use_by_deliverybot', 409, { conflict: { ok: false, reason: 'account_in_use_by_deliverybot', conflictDetail: existing } })
      }
    }
  }

  return {
    lockPath,
    lock,
    release: () => releaseAccountLock(lockPath, lock.lockId)
  }
}

async function listAccounts (options = {}) {
  const defaults = getRuntimeDefaults()
  const runtimeRoot = options.runtimeRoot || defaults.runtimeRoot
  const includeStatus = options.includeStatus !== false

  const localAccounts = readLocalAccounts(runtimeRoot)
  const externalAccounts = collectExternalAccounts(options)
  const all = mergeAccountsUnique(localAccounts, externalAccounts)

  if (!includeStatus) return all

  const enriched = []
  for (const acc of all) {
    const status = await checkAccountConflict(acc, {
      runtimeRoot,
      isProcessAliveFn: options.isProcessAliveFn
    })
    enriched.push({
      ...acc,
      occupiedByDeliveryBot: status.occupiedByDeliveryBot,
      conflictReason: status.reason
    })
  }
  return enriched
}

function resolveAccountConnection (selector = DEFAULT_ACCOUNT_ID, options = {}) {
  const defaults = getRuntimeDefaults()
  const runtimeRoot = options.runtimeRoot || defaults.runtimeRoot
  const rawSelector = typeof selector === 'string' && selector.trim() ? selector.trim() : DEFAULT_ACCOUNT_ID

  const localAccounts = readLocalAccounts(runtimeRoot)
  const externalAccounts = collectExternalAccounts(options)
  const all = mergeAccountsUnique(localAccounts, externalAccounts)

  let chosen = null
  if (rawSelector === DEFAULT_ACCOUNT_ID) {
    chosen = all[0] || null
  } else if (isFingerprint(rawSelector)) {
    chosen = all.find(acc => acc.id === rawSelector || acc.fingerprint === rawSelector) || null
  } else {
    const targetLower = rawSelector.toLowerCase()
    chosen = all.find(acc => acc.name.toLowerCase() === targetLower) || null
  }

  if (!chosen) throw accountError('minecraft_account_unavailable', 404, { selector: rawSelector })
  if (!chosen.cacheAvailable) throw accountError('minecraft_account_cache_missing', 409, { selector: rawSelector, account: chosen })

  const port = Number.isSafeInteger(options.port) && options.port >= 1 && options.port <= 65535
    ? options.port
    : defaults.server.port

  return {
    account: chosen,
    connection: {
      host: typeof options.host === 'string' && options.host.trim() ? options.host.trim() : defaults.server.host,
      port,
      username: chosen.username,
      auth: 'microsoft',
      version: typeof options.version === 'string' && options.version.trim() ? options.version.trim() : defaults.server.version,
      profilesFolder: chosen.profilesFolder,
      forceRefresh: options.forceRefresh === true,
      requireCacheReuse: options.requireCacheReuse !== false
    }
  }
}

function sanitizeDevicePrompt (response) {
  try {
    const own = key => Object.getOwnPropertyDescriptor(response, key)?.value
    const rawUri = own('verification_uri')
    const url = new URL(rawUri)
    const code = own('user_code')
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      !['microsoft.com', 'www.microsoft.com', 'login.microsoftonline.com', 'login.live.com'].includes(url.hostname) ||
      !['/link', '/devicelogin', '/common/oauth2/deviceauth', '/oauth20_remoteconnect.srf'].includes(url.pathname) ||
      typeof code !== 'string' ||
      !/^[A-Z0-9-]{4,32}$/i.test(code)
    ) {
      return null
    }
    const rawExpiresIn = Number(own('expires_in'))
    return {
      verificationUrl: `${url.origin}${url.pathname}`,
      userCode: code,
      directUrl: url.hostname.includes('microsoft.com') && url.pathname === '/link'
        ? `https://www.microsoft.com/link?otc=${encodeURIComponent(code)}`
        : `${url.origin}${url.pathname}`,
      expiresIn: Number.isFinite(rawExpiresIn) && rawExpiresIn > 0 ? Math.floor(rawExpiresIn) : null,
      hint: '請在瀏覽器開啟驗證網址並輸入此一次性代碼完成 Microsoft 帳號登入。'
    }
  } catch {
    return null
  }
}

async function signInMicrosoftAccount (options = {}) {
  const runtimeRoot = options.runtimeRoot || getRuntimeDefaults().runtimeRoot
  const signal = options.signal || null
  if (signal?.aborted) throw accountError('login_cancelled', 499)

  const cacheKey = randomUUID().replaceAll('-', '')
  const accountsRoot = localAccountsDir(runtimeRoot)
  const tempFolder = path.join(accountsRoot, `cache-${cacheKey}`)
  fs.mkdirSync(tempFolder, { recursive: true, mode: 0o700 })

  const createDispatcher = options.createAuthDispatcher || (opts => new (require('undici').Agent)(opts))
  const authDispatcher = createDispatcher({ connect: { family: 4, timeout: 20000 } })
  const baseFetch = options.authFetch || require('undici').fetch
  const signalFetch = signal
    ? (input, init = {}) => {
        const mergedSignal = init.signal
          ? AbortSignal.any([init.signal, signal])
          : signal
        return baseFetch(input, { ...init, signal: mergedSignal })
      }
    : baseFetch

  const authObserver = createAuthRequestObserver({
    dispatcher: authDispatcher,
    fetch: signalFetch,
    onProgress: value => {
      if (!signal?.aborted) {
        try { options.onProgress?.(value) } catch {}
      }
    }
  })

  let flow = null
  let saved = false
  let onAbort = null

  const codeCallback = response => {
    if (signal?.aborted) return
    const prompt = sanitizeDevicePrompt(response) || {
      verificationUrl: 'https://www.microsoft.com/link',
      userCode: typeof response?.user_code === 'string' ? response.user_code : '',
      directUrl: typeof response?.user_code === 'string'
        ? `https://www.microsoft.com/link?otc=${encodeURIComponent(response.user_code)}`
        : 'https://www.microsoft.com/link',
      hint: '請在瀏覽器開啟驗證網址並輸入驗證碼。'
    }
    try { options.onDevicePrompt?.(prompt, response) } catch {}
  }

  try {
    const authFlowFactory = options.authFlowFactory || (({ username, cacheDir, codeCb }) => {
      const { Authflow, Titles } = require('prismarine-auth')
      return new Authflow(
        username,
        cacheDir,
        {
          flow: 'live',
          authTitle: Titles.MinecraftNintendoSwitch,
          deviceType: 'Nintendo',
          forceRefresh: false
        },
        codeCb
      )
    })

    flow = authFlowFactory({
      username: LOCAL_ACCOUNT_USERNAME,
      cacheDir: tempFolder,
      codeCb: codeCallback
    })

    const abortPromise = signal
      ? new Promise((_resolve, reject) => {
          onAbort = () => {
            if (flow?.msa && typeof flow.msa.polling === 'boolean') {
              flow.msa.polling = false
            }
            reject(accountError('login_cancelled', 499))
          }
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
        })
      : null

    const tokenOp = () => authObserver.run(() => flow.getMinecraftJavaToken({ fetchProfile: true }))
    const result = abortPromise
      ? await Promise.race([tokenOp(), abortPromise])
      : await tokenOp()

    if (signal?.aborted) throw accountError('login_cancelled', 499)

    let profile = result?.profile
    let lastProfileError = null

    if (!isValidJavaProfile(profile) && typeof result?.token === 'string' && result.token.trim()) {
      const accessToken = result.token.trim()
      const canUseMcaFetch = typeof flow?.mca?.fetchProfile === 'function'
      const canUseDirectFetch = typeof options.authFetch === 'function' || !options.authFlowFactory
      const retryDelaysMs = Array.isArray(options.profileRetryDelaysMs) ? options.profileRetryDelaysMs : [1000, 2500, 5000]
      let entitlementsChecked = false

      const checkEntitlementsOnce = async () => {
        if (entitlementsChecked) return
        entitlementsChecked = true
        if (typeof flow?.mca?.fetchEntitlements === 'function') {
          try { options.onProgress?.({ phase: 'auth_minecraft_entitlements', status: 'started' }) } catch {}
          await authObserver.run(() => flow.mca.fetchEntitlements(accessToken)).catch(() => {})
        }
      }

      if (canUseMcaFetch || canUseDirectFetch) {
        const initialSnap = authObserver.snapshot()
        const initialProfileReq = [...initialSnap.requests].reverse().find(r => r.stage === 'java_profile') || null
        let prevStatus = initialProfileReq?.status ?? null
        let prevRetryAfterMs = initialProfileReq?.retryAfterMs ?? null

        for (let attempt = 0; attempt < retryDelaysMs.length; attempt++) {
          if (signal?.aborted) throw accountError('login_cancelled', 499)
          if (prevStatus === 401 || prevStatus === 403) break
          if (prevStatus === 404 && !entitlementsChecked) {
            await checkEntitlementsOnce()
          }
          const baseDelay = retryDelaysMs[attempt]
          const waitMs = prevStatus === 429 && Number.isFinite(prevRetryAfterMs)
            ? Math.min(15000, Math.max(baseDelay, prevRetryAfterMs))
            : baseDelay
          await sleepAbortable(waitMs, signal)

          try {
            options.onProgress?.({
              phase: 'auth_java_profile_retry',
              status: 'started',
              attempt: attempt + 1,
              maxAttempts: retryDelaysMs.length
            })
          } catch {}

          try {
            const retried = canUseMcaFetch
              ? await authObserver.run(() => flow.mca.fetchProfile(accessToken))
              : await authObserver.run(() => fetchJavaProfileDirect(accessToken, signalFetch, authDispatcher))
            if (isValidJavaProfile(retried)) {
              profile = retried
              if (!canUseMcaFetch && typeof flow?.mca?.cache?.setCachedPartial === 'function') {
                await flow.mca.cache.setCachedPartial({ mcaProfile: { ...retried, obtainedOn: Date.now() } }).catch(() => {})
              }
              break
            }
            lastProfileError = new Error('empty_java_profile_response')
            prevStatus = null
            prevRetryAfterMs = null
          } catch (err) {
            if (signal?.aborted || err?.code === 'login_cancelled') throw accountError('login_cancelled', 499)
            lastProfileError = err
            const snap = authObserver.snapshot()
            const latestProfileReq = [...snap.requests].reverse().find(r => r.stage === 'java_profile') || null
            prevStatus = extractHttpStatusFromError(err) ?? latestProfileReq?.status ?? null
            prevRetryAfterMs = latestProfileReq?.retryAfterMs ?? null

            if (prevStatus === 404) {
              if (!entitlementsChecked) {
                await checkEntitlementsOnce()
                continue
              }
              break
            }
            if (prevStatus === 401 || prevStatus === 403) break
          }
        }
      }
    }

    if (signal?.aborted) throw accountError('login_cancelled', 499)

    if (!isValidJavaProfile(profile)) {
      throw buildProfileUnavailableError({
        authSnapshot: authObserver.snapshot(),
        lastError: lastProfileError
      })
    }

    const uuid = profile.id.replaceAll('-', '').toLowerCase()

    const fingerprint = createHash('sha256').update(uuid).digest('hex')
    const nowIso = new Date().toISOString()
    const registry = readJsonSafe(localRegistryPath(runtimeRoot))
    const list = Array.isArray(registry?.accounts) ? [...registry.accounts] : []
    const existingIdx = list.findIndex(item => item.id === fingerprint)
    const oldCacheKey = existingIdx >= 0 ? list[existingIdx].cacheKey : null

    const nextRecord = {
      id: fingerprint,
      name: profile.name,
      fingerprint,
      username: LOCAL_ACCOUNT_USERNAME,
      cacheKey,
      createdAt: existingIdx >= 0 && list[existingIdx].createdAt ? list[existingIdx].createdAt : nowIso,
      updatedAt: nowIso
    }

    if (existingIdx >= 0) list[existingIdx] = nextRecord
    else list.push(nextRecord)

    writeJsonAtomic(localRegistryPath(runtimeRoot), {
      schemaVersion: '1.0.0',
      accounts: list
    })
    saved = true

    if (oldCacheKey && oldCacheKey !== cacheKey && /^[a-f0-9]{32}$/.test(oldCacheKey)) {
      try {
        fs.rmSync(path.join(accountsRoot, `cache-${oldCacheKey}`), { recursive: true, force: true })
      } catch {}
    }

    return {
      id: nextRecord.id,
      name: nextRecord.name,
      fingerprint: nextRecord.fingerprint,
      username: nextRecord.username,
      profilesFolder: tempFolder,
      isDefault: false,
      cacheAvailable: true,
      source: 'local',
      createdAt: nextRecord.createdAt,
      updatedAt: nextRecord.updatedAt
    }
  } finally {
    if (flow?.msa && typeof flow.msa.polling === 'boolean') {
      flow.msa.polling = false
    }
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort)
    }
    authObserver?.close?.()
    try { await authDispatcher?.destroy?.() } catch {}
    if (!saved) {
      try { fs.rmSync(tempFolder, { recursive: true, force: true }) } catch {}
    }
  }
}

module.exports = {
  DEFAULT_RUNTIME_ROOT,
  DEFAULT_ACCOUNT_ID,
  LOCAL_ACCOUNT_USERNAME,
  isFingerprint,
  isGameName,
  accountError,
  readJsonSafe,
  localAccountsDir,
  localRegistryPath,
  readLocalAccounts,
  removeLocalAccount,
  isProcessAlive,
  readActiveDeliveryLocks,
  accountMatches,
  checkAccountConflict,
  acquireAccountLock,
  releaseAccountLock,
  listAccounts,
  resolveAccountConnection,
  sanitizeDevicePrompt,
  signInMicrosoftAccount
}
