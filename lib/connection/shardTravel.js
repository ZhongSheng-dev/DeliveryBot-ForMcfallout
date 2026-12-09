'use strict'

const { createAuthRequestObserver } = require('../auth/authDiagnostics')
const { ensureFlightCapability, isBotAirborne } = require('./flightNavigator')

const SHARD_RE = /^(?:[1-9]|[1-9][0-9]|10[0-9])$/
const TRAVEL_TARGET_RE = /^[a-zA-Z0-9_-]{1,40}$/
const DIMENSION_RE = /^(?:[a-z0-9_.-]+:)?([a-z0-9_./-]{1,64})$/
const VALID_TRAVEL_TYPES = new Set(['homes', 'warp', 'none'])

const travelError = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra })

function formatKickReason (reason) {
  if (reason === null || reason === undefined) return ''
  if (typeof reason === 'string') return reason.replace(/§[0-9a-fk-or]/gi, '').slice(0, 512)
  const extract = (node, depth = 0) => {
    if (depth > 16 || node === null || node === undefined) return ''
    if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') return String(node)
    if (Array.isArray(node)) return node.map(item => extract(item, depth + 1)).join('')
    if (typeof node === 'object') {
      if (typeof node.toString === 'function' && node.toString !== Object.prototype.toString) {
        try {
          const s = String(node.toString())
          if (s && s !== '[object Object]') return s
        } catch {}
      }
      if ('value' in node && Object.keys(node).length <= 3) return extract(node.value, depth + 1)
      const head = typeof node.text === 'string' ? node.text : (typeof node.translate === 'string' ? node.translate : '')
      const tail = Array.isArray(node.extra) ? node.extra.map(c => extract(c, depth + 1)).join('') : ''
      if (head || tail) return head + tail
      try {
        return JSON.stringify(node)
      } catch {
        return ''
      }
    }
    return ''
  }
  return extract(reason).replace(/§[0-9a-fk-or]/gi, '').trim().slice(0, 512)
}

function normalizeDimension (value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  const match = DIMENSION_RE.exec(trimmed)
  return match ? match[1] : null
}

function validateEndpoint (endpoint, { defaultRole } = {}) {
  if (!endpoint || typeof endpoint !== 'object' || Array.isArray(endpoint)) {
    throw travelError('invalid_endpoint', { reason: 'endpoint_not_object' })
  }
  const shard = endpoint.shard !== undefined && endpoint.shard !== null ? String(endpoint.shard).trim() : ''
  if (!SHARD_RE.test(shard)) {
    throw travelError('invalid_endpoint', { reason: 'invalid_shard', shard })
  }

  const travelType = endpoint.travelType || 'homes'
  if (!VALID_TRAVEL_TYPES.has(travelType)) {
    throw travelError('invalid_endpoint', { reason: 'invalid_travel_type', travelType })
  }

  const defaultTarget = defaultRole === 'target' ? 'end' : 'start'
  const rawTarget = typeof endpoint.travelTarget === 'string' && endpoint.travelTarget.trim()
    ? endpoint.travelTarget.trim()
    : (travelType === 'homes' ? defaultTarget : '')

  if (travelType !== 'none' && !TRAVEL_TARGET_RE.test(rawTarget)) {
    throw travelError('invalid_endpoint', { reason: 'invalid_travel_target', travelTarget: rawTarget })
  }

  const dimension = endpoint.dimension === undefined || endpoint.dimension === null || endpoint.dimension === ''
    ? 'overworld'
    : normalizeDimension(String(endpoint.dimension))
  if (!dimension) {
    throw travelError('invalid_endpoint', { reason: 'invalid_dimension', dimension: endpoint.dimension })
  }

  const chests = Array.isArray(endpoint.chests) ? endpoint.chests : []
  if (chests.length === 0) {
    throw travelError('invalid_endpoint', { reason: 'chests_empty' })
  }
  const normalizedChests = chests.map((chest, idx) => {
    if (!chest || typeof chest !== 'object' || !['x', 'y', 'z'].every(axis => Number.isFinite(chest[axis]))) {
      throw travelError('invalid_endpoint', { reason: 'invalid_chest_coords', index: idx })
    }
    return {
      x: Math.floor(chest.x),
      y: Math.floor(chest.y),
      z: Math.floor(chest.z),
      ...(typeof chest.label === 'string' && chest.label.trim() ? { label: chest.label.trim() } : {})
    }
  })

  return {
    id: typeof endpoint.id === 'string' && endpoint.id.trim() ? endpoint.id.trim() : `${defaultRole || 'endpoint'}-${shard}`,
    label: typeof endpoint.label === 'string' && endpoint.label.trim() ? endpoint.label.trim() : '',
    shard,
    travelType,
    travelTarget: travelType === 'none' ? '' : rawTarget,
    dimension,
    chests: normalizedChests
  }
}

function shardFromTabHeader (header) {
  let nodes = 0
  let chars = 0
  let invalid = false
  const text = (node, depth = 0) => {
    if (++nodes > 4096 || depth > 24) {
      invalid = true
      return ''
    }
    if (typeof node === 'string') {
      chars += node.length
      if (chars > 65536) invalid = true
      return node
    }
    if (!node || typeof node !== 'object') return ''
    return text(typeof node.text === 'string' ? node.text : '', depth + 1) +
      (Array.isArray(node.extra) ? node.extra.map(child => text(child, depth + 1)).join('') : '')
  }
  try {
    const plain = text(header).replace(/§[0-9a-fk-or]/gi, '')
    const values = [...new Set([...plain.matchAll(/分流\s*(\d+)/g)].map(m => Number(m[1])))]
    return !invalid && values.length === 1 && Number.isSafeInteger(values[0]) && values[0] >= 0 ? String(values[0]) : null
  } catch {
    return null
  }
}

function safeShardObservation (source = {}) {
  const shard = typeof source.shard === 'string' && /^\d+$/.test(source.shard) && Number.isSafeInteger(Number(source.shard))
    ? source.shard
    : null
  const confirmed = shard !== null && source.source === 'server_tab_header'
  return {
    shard,
    confirmed,
    source: source.source === 'server_tab_header' ? 'server_tab_header' : null,
    changed: source.changed === true
  }
}

function devicePrompt (response) {
  try {
    const own = key => Object.getOwnPropertyDescriptor(response, key)?.value
    const url = new URL(own('verification_uri'))
    const code = own('user_code')
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      !['microsoft.com', 'www.microsoft.com', 'login.microsoftonline.com'].includes(url.hostname) ||
      !['/link', '/devicelogin', '/common/oauth2/deviceauth'].includes(url.pathname) ||
      typeof code !== 'string' ||
      !/^[A-Z0-9-]{4,32}$/i.test(code)
    ) {
      return null
    }
    return {
      verificationUrl: `${url.origin}${url.pathname}`,
      userCode: code,
      hint: 'Complete Microsoft sign-in using this one-time code.'
    }
  } catch {
    return null
  }
}

async function ensureWindowClosed (bot, options = {}) {
  if (!bot || bot.currentWindow === null || bot.currentWindow === undefined) return { closed: true, wasOpen: false }
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 5000
  const pollIntervalMs = Number.isSafeInteger(options.pollIntervalMs) && options.pollIntervalMs > 0 ? options.pollIntervalMs : 50
  const now = options.now || (() => Date.now())
  const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)))

  if (typeof bot.closeWindow !== 'function') throw travelError('window_close_unavailable')
  try {
    bot.closeWindow(bot.currentWindow)
  } catch (error) {
    throw travelError('window_close_failed', { cause: error })
  }

  const deadline = now() + timeoutMs
  while (bot.currentWindow !== null && bot.currentWindow !== undefined) {
    if (now() >= deadline) throw travelError('window_close_timeout')
    await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - now())))
  }
  return { closed: true, wasOpen: true }
}

function isFinitePosition (pos) {
  return Boolean(pos && ['x', 'y', 'z'].every(axis => Number.isFinite(pos[axis])))
}

function minDistanceToChests (pos, chests) {
  if (!isFinitePosition(pos) || !Array.isArray(chests) || chests.length === 0) return Infinity
  let best = Infinity
  for (const chest of chests) {
    const dx = pos.x - (chest.x + 0.5)
    const dy = pos.y - (chest.y + 0.5)
    const dz = pos.z - (chest.z + 0.5)
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz)
    if (dist < best) best = dist
  }
  return best
}

function createBotSession (config, dependencies = {}) {
  if (!config || typeof config !== 'object') throw travelError('invalid_config')

  const schedule = dependencies.scheduler || setTimeout
  const clear = dependencies.clearScheduler || clearTimeout
  const now = dependencies.now || (() => Date.now())
  const mineflayer = dependencies.mineflayer || require('mineflayer')
  const prismarineChatLoader = dependencies.prismarineChat || (() => require('prismarine-chat'))
  const log = dependencies.onLog || (() => {})

  const startedAt = now()
  let bot = null
  let sessionAgent = null
  let authDispatcher = null
  let authObserver = null
  let startedOnce = false
  let disconnectPromise = null
  let closing = false
  let terminal = null
  let login = false
  let spawn = false

  let environmentEpoch = 0
  let profileReadyEpoch = -1
  let awaitingNewHeader = false
  let shardObservation = safeShardObservation()
  let firstShard = null
  let positionRevision = 0
  let forcedMoveRevision = 0
  let lastCooldownAt = null
  let environmentBusy = false
  const abilitiesState = {
    observed: false,
    epoch: 0,
    flags: null,
    invulnerable: false,
    isFlying: false,
    allowFlying: false,
    creative: false,
    flyingSpeed: 0.05,
    walkingSpeed: 0.1,
    updatedAt: null
  }

  const listeners = []
  const timers = new Map()
  const waiters = new Set()
  const environmentEvents = []

  const recordEvent = (type, extra = {}) => {
    if (environmentEvents.length >= 128) environmentEvents.shift()
    environmentEvents.push({
      type,
      elapsedMs: Math.max(0, Math.floor(now() - startedAt)),
      shard: shardObservation.shard,
      confirmed: shardObservation.confirmed,
      clientState: bot?._client?.state || null,
      epoch: environmentEpoch,
      profileReady: profileReadyEpoch === environmentEpoch,
      ...extra
    })
  }

  const notify = () => {
    for (const wake of [...waiters]) wake()
  }

  const cancelTimer = label => {
    const entry = timers.get(label)
    if (entry) {
      entry.active = false
      timers.delete(label)
      clear(entry.handle)
    }
  }

  const setTimer = (label, ms, callback) => {
    cancelTimer(label)
    const entry = { active: true }
    timers.set(label, entry)
    entry.handle = schedule(() => {
      if (entry.active) {
        entry.active = false
        timers.delete(label)
        callback()
      }
    }, ms)
    if (!entry.active) clear(entry.handle)
  }

  const listen = (target, event, fn) => {
    target.on(event, fn)
    listeners.push([target, event, fn])
  }

  const stop = (error, code) => {
    if (closing || terminal) return
    authObserver?.close()
    terminal = error || travelError(code || 'connection_failed')
    if (!terminal.code && code) terminal.code = code
    for (const key of [...timers.keys()]) cancelTimer(key)
    notify()
  }

  const until = (predicate, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(travelError('operation_aborted'))
      return
    }
    let done = false
    const cleanup = () => {
      waiters.delete(wake)
      signal?.removeEventListener?.('abort', onAbort)
    }
    const onAbort = () => {
      if (done) return
      done = true
      cleanup()
      reject(travelError('operation_aborted'))
    }
    const wake = () => {
      if (done) return
      if (signal?.aborted) {
        onAbort()
        return
      }
      if (terminal || closing || predicate()) {
        done = true
        cleanup()
        if (terminal) reject(terminal)
        else if (closing) reject(travelError('connection_ended'))
        else resolve()
      }
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    waiters.add(wake)
    wake()
  })

  const environmentWait = (predicate, ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(travelError('operation_aborted'))
      return
    }
    let done = false
    const label = 'env_wait'
    const finish = (value, error) => {
      if (done) return
      done = true
      waiters.delete(wake)
      cancelTimer(label)
      signal?.removeEventListener?.('abort', onAbort)
      if (error) reject(error)
      else resolve(value)
    }
    const onAbort = () => finish(false, travelError('operation_aborted'))
    const wake = () => {
      if (signal?.aborted) return finish(false, travelError('operation_aborted'))
      if (terminal || closing) return finish(false, terminal || travelError('connection_ended'))
      try {
        if (predicate()) finish(true)
      } catch (err) {
        finish(false, err)
      }
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    waiters.add(wake)
    setTimer(label, Math.max(1, Math.floor(ms)), () => finish(false))
    wake()
  })

  const applyShard = shard => {
    if (shard !== null) firstShard ??= shard
    shardObservation = safeShardObservation({
      shard,
      source: 'server_tab_header',
      changed: shardObservation.changed || (shard !== null && firstShard !== null && firstShard !== shard)
    })
    if (bot) {
      bot.botinfo ||= {}
      bot.botinfo.server = shard === null ? -1 : Number(shard)
    }
    notify()
  }

  const observeShard = () => {
    if (!awaitingNewHeader && bot?.tablist?.header !== undefined) {
      applyShard(shardFromTabHeader(bot.tablist.header))
    }
  }

  const onMsaCode = response => {
    if (closing || terminal) return
    if (config.requireCacheReuse === true) {
      stop(null, 'authentication_cache_miss')
      return
    }
    const prompt = devicePrompt(response)
    try {
      dependencies.onDevicePrompt?.(prompt, response)
    } catch {}
  }

  const start = () => {
    if (startedOnce) throw travelError('bot_creation_failed')
    startedOnce = true

    const connTimeoutMs = config.connectionTimeoutMs ?? 30000
    const spawnTimeoutMs = config.spawnTimeoutMs ?? 120000

    if (config.auth === 'microsoft') {
      const createDispatcher = dependencies.createAuthDispatcher || (opts => new (require('undici').Agent)(opts))
      const createSessionAgent = dependencies.createSessionAgent || (opts => new (require('node:https').Agent)(opts))
      authDispatcher = createDispatcher({ connect: { family: 4 } })
      sessionAgent = createSessionAgent({ family: 4, keepAlive: false })
      authObserver = createAuthRequestObserver({
        now,
        dispatcher: authDispatcher,
        fetch: dependencies.authFetch || require('undici').fetch,
        onProgress: value => {
          if (!closing && !terminal) {
            try { dependencies.onProgress?.(value) } catch {}
          }
        }
      })
    }

    setTimer('connection', connTimeoutMs, () => stop(null, 'connection_timeout'))

    const botOptions = {
      host: config.host,
      port: config.port,
      username: config.username,
      auth: config.auth || 'microsoft',
      version: config.version || '1.21.11',
      profilesFolder: config.profilesFolder,
      forceRefresh: config.forceRefresh === true,
      onMsaCode,
      hideErrors: true,
      logErrors: true,
      physicsEnabled: false,
      respawn: false,
      ...(sessionAgent ? { agent: sessionAgent } : {})
    }

    const create = () => mineflayer.createBot(botOptions)
    try {
      bot = authObserver ? authObserver.run(create) : create()
    } catch (error) {
      authObserver?.close()
      throw error
    }

    if (!bot || typeof bot.on !== 'function' || typeof bot.off !== 'function') {
      throw travelError('bot_creation_failed')
    }
    bot._abilitiesState = abilitiesState

    let preSpawnRespawnAttempts = 0
    let lastPreSpawnRespawnAt = -Infinity
    const maybePreSpawnRespawn = () => {
      if (closing || terminal || spawn || preSpawnRespawnAttempts >= 3) return
      const t = now()
      if (t - lastPreSpawnRespawnAt < 3000) return
      preSpawnRespawnAttempts++
      lastPreSpawnRespawnAt = t
      recordEvent('auto_respawn_requested')
      try {
        if (typeof bot.respawn === 'function') bot.respawn()
        else bot._client?.write?.('client_command', { actionId: 0 })
      } catch {}
    }

    listen(bot, 'login', () => {
      if (closing || terminal || login) return
      login = true
      authObserver?.close()
      cancelTimer('connection')
      observeShard()
      recordEvent('login')
      if (!spawn && (bot.isAlive === false || (typeof bot.health === 'number' && bot.health <= 0))) {
        maybePreSpawnRespawn()
      }
      if (!spawn) setTimer('spawn', spawnTimeoutMs, () => stop(null, 'spawn_timeout'))
      notify()
    })

    listen(bot, 'death', () => {
      if (!spawn) maybePreSpawnRespawn()
    })

    listen(bot, 'spawn', () => {
      if (closing || terminal || spawn) return
      spawn = true
      cancelTimer('spawn')
      recordEvent('spawn')
      notify()
    })

    listen(bot, 'error', error => {
      recordEvent('bot_error', { message: error?.message || '' })
      stop(error, 'connection_failed')
    })

    listen(bot, 'kicked', reason => {
      const kickReasonText = formatKickReason(reason)
      recordEvent('kicked', { reason: kickReasonText || null })
      const err = travelError('kicked', {
        kickReason: reason,
        kickReasonText: kickReasonText || null
      })
      if (kickReasonText) err.message = `kicked: ${kickReasonText}`
      stop(err, 'kicked')
    })

    listen(bot, 'end', () => {
      recordEvent('bot_end')
      stop(null, 'connection_ended')
    })

    listen(bot, 'forcedMove', () => {
      forcedMoveRevision++
      recordEvent('forced_move')
      notify()
    })

    listen(bot, 'message', message => {
      let text = ''
      try {
        text = message.toString().slice(0, 8192).replace(/§[0-9a-fk-or]/gi, '')
      } catch {
        return
      }
      if (/\[系統\] 讀取人物成功/.test(text)) {
        profileReadyEpoch = environmentEpoch
        recordEvent('server_profile_ready')
        notify()
      } else if (/冷卻|頻繁|稍後再試/.test(text)) {
        lastCooldownAt = now()
        recordEvent('travel_cooldown')
        notify()
      }
    })

    const client = bot._client
    if (client && typeof client.on === 'function' && typeof client.off === 'function') {
      listen(client, 'playerlist_header', packet => {
        if (closing || terminal) return
        const packetEpoch = environmentEpoch
        let captured = shardFromTabHeader(bot.tablist?.header)
        if (packet?.header !== undefined) {
          try {
            const ChatMessage = prismarineChatLoader()(config.version || '1.21.11')
            captured = shardFromTabHeader(ChatMessage.fromNotch(packet.header))
          } catch {
            captured = null
          }
        }
        awaitingNewHeader = true
        shardObservation = safeShardObservation({ changed: shardObservation.changed })
        bot.botinfo ||= {}
        bot.botinfo.server = -1
        queueMicrotask(() => {
          if (!closing && !terminal && packetEpoch === environmentEpoch) {
            awaitingNewHeader = false
            if (login) {
              if (captured !== null) applyShard(captured)
              observeShard()
              recordEvent('tab_header_observed')
            }
          }
        })
      })

      listen(client, 'abilities', packet => {
        if (closing || terminal) return
        const flags = Number.isInteger(packet?.flags) ? packet.flags : 0
        abilitiesState.observed = true
        abilitiesState.epoch = environmentEpoch
        abilitiesState.flags = flags
        abilitiesState.invulnerable = Boolean(flags & 0x01)
        abilitiesState.isFlying = Boolean(flags & 0x02)
        abilitiesState.allowFlying = Boolean(flags & 0x04)
        abilitiesState.creative = Boolean(flags & 0x08)
        if (Number.isFinite(packet?.flyingSpeed)) abilitiesState.flyingSpeed = packet.flyingSpeed
        if (Number.isFinite(packet?.walkingSpeed)) abilitiesState.walkingSpeed = packet.walkingSpeed
        abilitiesState.updatedAt = now()
        if (abilitiesState.isFlying && bot?.entity) {
          bot.entity.onGround = false
        }
        recordEvent('abilities_observed', {
          flags,
          allowFlying: abilitiesState.allowFlying,
          isFlying: abilitiesState.isFlying
        })
        notify()
      })

      listen(client, 'position', () => {
        positionRevision++
        recordEvent('position_observed')
        notify()
      })

      listen(client, 'update_health', packet => {
        if (!spawn && typeof packet?.health === 'number' && packet.health <= 0) {
          queueMicrotask(maybePreSpawnRespawn)
        }
      })

      listen(client, 'state', state => {
        if (state === 'configuration') {
          environmentEpoch++
          profileReadyEpoch = -1
          awaitingNewHeader = true
          shardObservation = safeShardObservation({ changed: shardObservation.changed })
          abilitiesState.observed = false
          abilitiesState.epoch = environmentEpoch
          abilitiesState.flags = null
          abilitiesState.isFlying = false
          abilitiesState.allowFlying = false
          recordEvent('configuration_started')
        } else if (state === 'play') {
          recordEvent('play_entered')
        }
        notify()
      })

      listen(client, 'error', error => {
        recordEvent('client_error', { message: error?.message || '' })
        stop(error, 'connection_failed')
      })

      listen(client, 'end', () => {
        recordEvent('client_end')
        stop(null, 'connection_ended')
      })
    }

    return bot
  }

  async function connect (options = {}) {
    const signal = options?.signal
    if (signal?.aborted) throw travelError('operation_aborted')
    if (!startedOnce) start()
    await until(() => login, signal)
    await until(() => spawn, signal)
    return bot
  }

  async function waitForShard (options = {}) {
    const expected = options.expectedShard ?? null
    const timeoutMs = options.timeoutMs ?? 15000
    const signal = options.signal
    if (signal?.aborted) throw travelError('operation_aborted')
    if (expected !== null && !SHARD_RE.test(String(expected))) {
      throw travelError('invalid_config', { expectedShard: expected })
    }
    observeShard()
    const ok = await environmentWait(
      () => shardObservation.confirmed && (expected === null || shardObservation.shard === String(expected)),
      timeoutMs,
      signal
    )
    if (!ok) {
      if (shardObservation.confirmed && expected !== null && shardObservation.shard !== String(expected)) {
        throw travelError('shard_mismatch', { expectedShard: String(expected), observedShard: shardObservation.shard })
      }
      throw travelError(expected === null ? 'shard_unconfirmed' : 'shard_observation_timeout', {
        expectedShard: expected,
        observedShard: shardObservation.shard
      })
    }
    return safeShardObservation(shardObservation)
  }

  async function ensureShard (targetShard, options = {}) {
    const shard = String(targetShard || '').trim()
    const signal = options.signal
    if (signal?.aborted) throw travelError('operation_aborted')
    if (!SHARD_RE.test(shard)) throw travelError('invalid_config', { targetShard })
    if (environmentBusy) throw travelError('pending_operation')

    const timeoutMs = options.timeoutMs ?? 60000
    const maxAttempts = options.maxAttempts ?? 3
    const attemptTimeoutMs = options.attemptTimeoutMs ?? 15000
    const backoffMs = options.backoffMs ?? 5000
    const expectedDim = options.dimension ? normalizeDimension(options.dimension) : null

    environmentBusy = true
    const begin = now()
    const deadline = begin + timeoutMs
    const receipt = {
      targetShard: shard,
      initialShard: null,
      attempts: 0,
      confirmed: false,
      elapsedMs: 0,
      reason: null,
      epoch: environmentEpoch
    }

    const remaining = () => Math.max(0, deadline - now())
    const matches = () => bot?._client?.state === 'play' && shardObservation.confirmed && shardObservation.shard === shard
    const verifyDimension = () => {
      if (expectedDim && normalizeDimension(bot?.game?.dimension) !== expectedDim) {
        throw travelError('dimension_mismatch', {
          expected: expectedDim,
          observed: normalizeDimension(bot?.game?.dimension)
        })
      }
    }

    try {
      if (!login || !spawn) throw travelError('client_not_in_play')
      await ensureWindowClosed(bot, { now })
      observeShard()
      receipt.initialShard = shardObservation.shard
      recordEvent('ensure_shard_started', { targetShard: shard })

      if (matches()) {
        verifyDimension()
        firstShard = shard
        shardObservation = safeShardObservation({ ...shardObservation, changed: false })
        receipt.confirmed = true
        return receipt
      }

      if (options.requireProfileReady === true && profileReadyEpoch !== environmentEpoch && remaining() > 0) {
        await environmentWait(() => profileReadyEpoch === environmentEpoch, Math.min(10000, remaining()), signal)
      }

      if (matches()) {
        verifyDimension()
        firstShard = shard
        shardObservation = safeShardObservation({ ...shardObservation, changed: false })
        receipt.confirmed = true
        return receipt
      }

      for (let attempt = 0; attempt < maxAttempts && remaining() > 0; attempt++) {
        if (signal?.aborted) throw travelError('operation_aborted')
        if (terminal || closing) throw terminal || travelError('connection_ended')
        const inPlay = await environmentWait(() => bot?._client?.state === 'play', Math.min(5000, remaining()), signal)
        if (!inPlay) continue
        if (matches()) {
          verifyDimension()
          firstShard = shard
          shardObservation = safeShardObservation({ ...shardObservation, changed: false })
          receipt.confirmed = true
          return receipt
        }

        receipt.attempts++
        recordEvent('shard_command_sent', { targetShard: shard, attempt: receipt.attempts })
        log(`切換分流: /ts ${shard} (第 ${receipt.attempts} 次)`)
        bot.chat(`/ts ${shard}`)

        const waitSlice = attempt === maxAttempts - 1 ? remaining() : Math.min(attemptTimeoutMs, remaining())
        const ok = await environmentWait(matches, waitSlice, signal)
        if (ok) {
          verifyDimension()
          firstShard = shard
          shardObservation = safeShardObservation({ ...shardObservation, changed: false })
          receipt.confirmed = true
          receipt.epoch = environmentEpoch
          recordEvent('target_shard_confirmed', { targetShard: shard })
          return receipt
        }

        if (attempt + 1 < maxAttempts && remaining() > 0) {
          recordEvent('shard_command_backoff', { targetShard: shard })
          const end = now() + Math.min(backoffMs * (attempt + 1), remaining())
          await environmentWait(() => matches() || now() >= end, Math.max(1, end - now()), signal)
          if (matches()) {
            verifyDimension()
            firstShard = shard
            shardObservation = safeShardObservation({ ...shardObservation, changed: false })
            receipt.confirmed = true
            receipt.epoch = environmentEpoch
            return receipt
          }
        }
      }

      throw travelError('shard_observation_timeout', {
        expectedShard: shard,
        observedShard: shardObservation.shard
      })
    } catch (error) {
      receipt.reason = error.code || 'connection_failed'
      recordEvent('ensure_shard_failed', { targetShard: shard, reason: receipt.reason })
      throw error
    } finally {
      receipt.elapsedMs = Math.max(0, Math.floor(now() - begin))
      environmentBusy = false
    }
  }

  async function travelToEndpoint (endpoint, options = {}) {
    const signal = options.signal
    if (signal?.aborted) throw travelError('operation_aborted')
    const ep = validateEndpoint(endpoint, { defaultRole: options.defaultRole })
    if (!login || !spawn) throw travelError('client_not_in_play')

    await ensureWindowClosed(bot, { now })

    const shardReceipt = await ensureShard(ep.shard, {
      timeoutMs: options.shardTimeoutMs ?? 60000,
      maxAttempts: options.shardMaxAttempts ?? 3,
      attemptTimeoutMs: options.shardAttemptTimeoutMs ?? 15000,
      backoffMs: options.shardBackoffMs ?? 5000,
      requireProfileReady: options.requireProfileReady === true,
      signal
    })

    if (environmentBusy) throw travelError('pending_operation')
    environmentBusy = true

    const begin = now()
    const timeoutMs = options.travelTimeoutMs ?? 30000
    const retryCommandAfterMs = options.retryCommandAfterMs ?? 8000
    const skipIfWithinBlocks = options.skipIfWithinBlocks ?? 12
    const maxShardBounceRecoveries = options.maxShardBounceRecoveries ?? 1
    const pollIntervalMs = options.pollIntervalMs ?? 100

    const receipt = {
      endpointId: ep.id,
      shard: ep.shard,
      travelType: ep.travelType,
      travelTarget: ep.travelTarget,
      dimension: ep.dimension,
      skipped: false,
      attempts: 0,
      bounceRecoveries: 0,
      positionConfirmed: false,
      position: null,
      elapsedMs: 0,
      shardReceipt
    }

    const dimensionMatches = () => normalizeDimension(bot?.game?.dimension) === ep.dimension

    try {
      const withinSkipRange = options.allowSkipWhenNear === true &&
        bot?._client?.state === 'play' &&
        shardObservation.confirmed &&
        shardObservation.shard === ep.shard &&
        dimensionMatches() &&
        minDistanceToChests(bot?.entity?.position, ep.chests) <= skipIfWithinBlocks

      if (ep.travelType === 'none' || withinSkipRange) {
        receipt.skipped = true
      } else {
        if (
          (options.requireProfileReady !== false && shardReceipt.attempts > 0 || options.requireProfileReady === true) &&
          profileReadyEpoch !== environmentEpoch
        ) {
          const profileOk = await environmentWait(() => profileReadyEpoch === environmentEpoch, Math.min(15000, timeoutMs), signal)
          if (!profileOk) throw travelError('server_profile_ready_timeout')
        }

        const cmd = ep.travelType === 'homes' ? `/homes ${ep.travelTarget}` : `/warp ${ep.travelTarget}`
        let baseline = positionRevision
        let sentAt = now()
        receipt.attempts = 1
        recordEvent('travel_command_sent', { command: cmd })
        log(`執行傳送: ${cmd} (分流 ${ep.shard})`)
        bot.chat(cmd)

        let signature = null
        let stableCount = 0
        const ready = () => {
          if (
            !shardObservation.confirmed ||
            shardObservation.shard !== ep.shard ||
            bot?._client?.state !== 'play' ||
            positionRevision <= baseline ||
            !dimensionMatches()
          ) {
            signature = null
            stableCount = 0
            return false
          }
          const pos = bot.entity?.position
          if (!isFinitePosition(pos)) return false
          const nextSig = `${pos.x.toFixed(3)},${pos.y.toFixed(3)},${pos.z.toFixed(3)}`
          stableCount = signature === nextSig ? stableCount + 1 : 0
          signature = nextSig
          return stableCount >= 2 && (!options.isChunkReady || options.isChunkReady(bot))
        }

        const end = now() + timeoutMs
        while (now() < end) {
          if (signal?.aborted) throw travelError('operation_aborted')
          if (terminal || closing) throw terminal || travelError('connection_ended')

          if (
            bot?._client?.state === 'play' &&
            shardObservation.confirmed &&
            shardObservation.shard !== ep.shard
          ) {
            recordEvent('travel_shard_redirected', { expectedShard: ep.shard, observedShard: shardObservation.shard })
            if (receipt.bounceRecoveries < maxShardBounceRecoveries && (end - now()) > 3000) {
              receipt.bounceRecoveries++
              environmentBusy = false
              try {
                await ensureShard(ep.shard, {
                  timeoutMs: Math.min(options.shardTimeoutMs ?? 60000, Math.max(1000, end - now())),
                  attemptTimeoutMs: options.shardAttemptTimeoutMs ?? 15000,
                  backoffMs: options.shardBackoffMs ?? 5000,
                  signal
                })
              } finally {
                environmentBusy = true
              }
              if (options.requireProfileReady !== false && profileReadyEpoch !== environmentEpoch) {
                await environmentWait(() => profileReadyEpoch === environmentEpoch, Math.min(10000, Math.max(1, end - now())), signal)
              }
              baseline = positionRevision
              sentAt = now()
              receipt.attempts++
              signature = null
              stableCount = 0
              recordEvent('travel_command_retried', { command: cmd })
              bot.chat(cmd)
              continue
            }
            throw travelError('shard_mismatch', {
              expectedShard: ep.shard,
              observedShard: shardObservation.shard
            })
          }

          if (
            receipt.attempts < 2 &&
            positionRevision === baseline &&
            (now() - sentAt) >= retryCommandAfterMs &&
            (end - now()) >= 3000 &&
            bot?._client?.state === 'play' &&
            shardObservation.confirmed &&
            shardObservation.shard === ep.shard
          ) {
            receipt.attempts++
            sentAt = now()
            recordEvent('travel_command_retried', { command: cmd })
            bot.chat(cmd)
          }

          if (await environmentWait(ready, Math.min(pollIntervalMs, Math.max(1, end - now())), signal)) {
            receipt.positionConfirmed = true
            break
          }
        }

        if (!receipt.positionConfirmed) {
          if (positionRevision > baseline && shardObservation.shard === ep.shard && !dimensionMatches()) {
            throw travelError('dimension_mismatch', {
              expected: ep.dimension,
              observed: normalizeDimension(bot?.game?.dimension)
            })
          }
          throw travelError('travel_world_not_ready', {
            endpointId: ep.id,
            shard: ep.shard,
            observedShard: shardObservation.shard
          })
        }
      }

      // Mandatory post-travel double verification before caller may touch any chest
      if (bot?._client?.state !== 'play') throw travelError('client_not_in_play')
      observeShard()
      if (!shardObservation.confirmed) {
        throw travelError('shard_unconfirmed', { expectedShard: ep.shard })
      }
      if (shardObservation.shard !== ep.shard) {
        throw travelError('shard_mismatch', { expectedShard: ep.shard, observedShard: shardObservation.shard })
      }
      if (!dimensionMatches()) {
        throw travelError('dimension_mismatch', {
          expected: ep.dimension,
          observed: normalizeDimension(bot?.game?.dimension)
        })
      }
      if (bot.currentWindow !== null && bot.currentWindow !== undefined) {
        throw travelError('window_not_closed')
      }

      receipt.positionConfirmed = true
      const p = bot.entity?.position
      receipt.position = isFinitePosition(p) ? { x: p.x, y: p.y, z: p.z } : null
      if (abilitiesState.observed && options.ensureFlight !== false) {
        const airborneNow = isBotAirborne(bot)
        if (!abilitiesState.allowFlying || (airborneNow && !abilitiesState.isFlying)) {
          await ensureFlightCapability(bot, {
            engageFlight: airborneNow,
            waitAbilitiesMs: 0,
            commandWaitMs: options.flightCommandWaitMs ?? 2500,
            signal,
            now,
            log
          }).catch(() => {})
        }
      }
      recordEvent('travel_verified', { endpointId: ep.id, shard: ep.shard, skipped: receipt.skipped })
      return receipt
    } finally {
      receipt.elapsedMs = Math.max(0, Math.floor(now() - begin))
      environmentBusy = false
    }
  }

  async function disconnect (options = {}) {
    if (disconnectPromise) return disconnectPromise
    const windowCloseTimeoutMs = options?.windowCloseTimeoutMs ?? 800
    const quitTimeoutMs = options?.quitTimeoutMs ?? 1000
    disconnectPromise = (async () => {
      closing = true
      authObserver?.close()
      for (const key of [...timers.keys()]) cancelTimer(key)
      notify()

      if (bot) {
        try {
          await ensureWindowClosed(bot, { timeoutMs: windowCloseTimeoutMs, now })
        } catch {}
        const quit = typeof bot.quit === 'function' ? bot.quit : typeof bot.end === 'function' ? bot.end : null
        if (quit) {
          let quitTimer = null
          try {
            await Promise.race([
              Promise.resolve(quit.call(bot)),
              new Promise(resolve => {
                quitTimer = setTimeout(resolve, quitTimeoutMs)
              })
            ])
          } catch {} finally {
            if (quitTimer !== null) clearTimeout(quitTimer)
          }
        }
      }

      try { sessionAgent?.destroy?.() } catch {}
      try { await authDispatcher?.destroy?.() } catch {}
      for (const [target, event, fn] of listeners) {
        try { target.off(event, fn) } catch {}
      }
      for (const key of [...timers.keys()]) cancelTimer(key)
    })()
    return disconnectPromise
  }

  return {
    connect,
    disconnect,
    waitForShard,
    ensureShard,
    travelToEndpoint,
    ensureFlightCapability: (options = {}) => ensureFlightCapability(bot, {
      ...options,
      now: options.now || now,
      log: options.log || log
    }),
    getBot: () => bot,
    getShardObservation: () => safeShardObservation(shardObservation),
    getAbilitiesObservation: () => ({ ...abilitiesState }),
    getServerProfileObservation: () => ({
      ready: profileReadyEpoch === environmentEpoch,
      epoch: environmentEpoch,
      profileEpoch: profileReadyEpoch,
      awaitingNewHeader,
      shard: safeShardObservation(shardObservation),
      inPlay: bot?._client?.state === 'play'
    }),
    getPositionRevision: () => positionRevision,
    getForcedMoveRevision: () => forcedMoveRevision,
    getLastCooldownAt: () => lastCooldownAt,
    getEnvironmentEvents: () => structuredClone(environmentEvents)
  }
}

module.exports = {
  SHARD_RE,
  TRAVEL_TARGET_RE,
  VALID_TRAVEL_TYPES,
  travelError,
  normalizeDimension,
  validateEndpoint,
  shardFromTabHeader,
  safeShardObservation,
  devicePrompt,
  ensureWindowClosed,
  createBotSession
}
