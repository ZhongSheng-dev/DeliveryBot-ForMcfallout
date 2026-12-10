'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { EventEmitter } = require('node:events')

const accountManager = require('../auth/accountManager')
const { createBotSession } = require('../connection/shardTravel')
const { isBotAirborne } = require('../connection/flightNavigator')
const {
  cancellableSleep,
  openChestWindow,
  closeWindowSafely,
  inspectContainerLive,
  countMatchingInPlayerInventory,
  withdrawFromContainer,
  depositToContainer
} = require('../inventory/containerTransfer')
const { resolveEffectiveAccount, getSettings } = require('../config/settingsStore')
const queueStore = require('../config/queueStore')
const { sendDiscordNotification } = require('../notifications/discordWebhook')
const {
  locateReservedEnderChest,
  stashToEnderChest,
  retrieveFromEnderChest
} = require('../inventory/enderChestManager')
const { getRoutingItemKey } = require('../inventory/itemFilter')
const { createTopologyPlanner } = require('./topologyPlanner')
const { executeLeftoverHandoff, runPreflightMixingCheck } = require('./leftoverHandoff')

const MAX_LOGS = 120
const RECONNECTABLE_CODES = new Set([
  'kicked',
  'connection_ended',
  'connection_failed',
  'connection_timeout',
  'spawn_timeout'
])

const COMPLETED_JOB_OUTCOMES = new Set([
  'completed_target_full',
  'completed_target_count',
  'completed_drained',
  'completed_max_trips',
  'completed_max_duration',
  'partial_source_exhausted',
  'paused_target_full'
])

function formatLeftoverWarning (handoff, state) {
  const remMain = Number.isFinite(handoff?.remainingMain) ? handoff.remainingMain : (state?.carriedMainCount || 0)
  const remEnder = Number.isFinite(handoff?.remainingEnder) ? handoff.remainingEnder : (state?.carriedEnderCount || 0)
  return `剩餘材料無法放回（主背包 ${remMain}、終界箱 ${remEnder} 單位）`
}

function defaultStateFile (runtimeRoot) {
  return path.join(runtimeRoot, 'state.json')
}

function writeJsonAtomic (filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  try {
    fs.renameSync(tmp, filePath)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

function readJsonSafe (filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

function createDeliveryRunner (dependencies = {}) {
  const emitter = new EventEmitter()
  const runtimeRoot = dependencies.runtimeRoot || accountManager.DEFAULT_RUNTIME_ROOT
  const statePath = dependencies.stateFilePath || defaultStateFile(runtimeRoot)
  const now = dependencies.now || (() => Date.now())

  const deps = {
    resolveAccountConnection: dependencies.resolveAccountConnectionFn || accountManager.resolveAccountConnection,
    acquireAccountLock: dependencies.acquireAccountLockFn || accountManager.acquireAccountLock,
    createBotSession: dependencies.createBotSessionFn || createBotSession,
    openChestWindow: dependencies.openChestWindowFn || openChestWindow,
    closeWindowSafely: dependencies.closeWindowSafelyFn || closeWindowSafely,
    inspectContainerLive: dependencies.inspectContainerLiveFn || inspectContainerLive,
    countMatchingInPlayerInventory: dependencies.countMatchingInPlayerInventoryFn || countMatchingInPlayerInventory,
    withdrawFromContainer: dependencies.withdrawFromContainerFn || withdrawFromContainer,
    depositToContainer: dependencies.depositToContainerFn || depositToContainer,
    locateReservedEnderChest: dependencies.locateReservedEnderChestFn || locateReservedEnderChest,
    stashToEnderChest: dependencies.stashToEnderChestFn || stashToEnderChest,
    retrieveFromEnderChest: dependencies.retrieveFromEnderChestFn || retrieveFromEnderChest,
    sendNotification: dependencies.sendNotificationFn || ((type, details) => sendDiscordNotification(type, details, { runtimeRoot })),
    getMcData: dependencies.getMcDataFn || (version => require('minecraft-data')(version || '1.21.11'))
  }

  const persisted = readJsonSafe(statePath)

  const state = {
    status: 'idle',
    phase: 'idle',
    account: persisted?.account || 'default',
    accountName: persisted?.accountName || null,
    topology: persisted?.topology || null,
    mode: persisted?.mode || null,
    shard: null,
    dimension: null,
    position: null,
    tripsCompleted: persisted?.tripsCompleted || 0,
    deliveredCount: persisted?.deliveredCount || 0,
    targetItemCount: persisted?.targetItemCount || 0,
    carriedMainCount: 0,
    carriedEnderCount: persisted?.carriedEnderCount || 0,
    enderChestEnabled: true,
    enderChestActive: false,
    enderChestDegradedReason: null,
    lastOutcome: persisted?.lastOutcome || null,
    lastWarning: null,
    lastError: null,
    startedAt: null,
    updatedAt: persisted?.updatedAt || null,
    elapsedMs: persisted?.elapsedMs || 0,
    metrics: {
      itemsPerHour: 0,
      avgTripSeconds: 0,
      etaSeconds: null,
      elapsedSeconds: 0
    },
    chestSnapshots: {
      sources: [],
      targets: []
    },
    queue: {
      active: false,
      currentJobId: null,
      currentJobName: null,
      currentIndex: 0,
      totalJobs: 0,
      loop: false,
      pauseAfterCurrent: false,
      skipRequested: false
    },
    reconnectAttempt: 0
  }

  const logs = []
  let activeRunPromise = null
  let runAbortController = null
  let jobAbortController = null
  let stopRequested = false
  let handoffBeforeStopRequested = false
  let skipRequested = false
  let pauseAfterCurrent = false
  let paused = false
  let pauseWaiters = []
  let activeSession = null
  let activeLock = null

  const waitMs = (ms, signalOverride = null) =>
    cancellableSleep(ms, signalOverride || runAbortController?.signal, dependencies.sleep)

  function log (level, message) {
    const entry = {
      timestamp: new Date(now()).toISOString(),
      level,
      message: String(message)
    }
    logs.push(entry)
    if (logs.length > MAX_LOGS) logs.shift()
    emitter.emit('log', entry)
  }

  function updateMetrics () {
    const elapsedMs = state.startedAt ? Math.max(0, Math.floor(now() - state.startedAt)) : state.elapsedMs
    state.elapsedMs = elapsedMs
    const elapsedSeconds = Math.floor(elapsedMs / 1000)
    const itemsPerHour = elapsedMs >= 1000 && state.deliveredCount > 0
      ? Math.round(state.deliveredCount / (elapsedMs / 3600000))
      : 0
    const avgTripSeconds = state.tripsCompleted > 0 && elapsedMs > 0
      ? Number(((elapsedMs / 1000) / state.tripsCompleted).toFixed(1))
      : 0
    let etaSeconds = null
    if (state.targetItemCount > 0 && state.deliveredCount > 0 && state.deliveredCount < state.targetItemCount && elapsedMs >= 1000) {
      const ratePerSec = state.deliveredCount / (elapsedMs / 1000)
      if (ratePerSec > 0) etaSeconds = Math.round((state.targetItemCount - state.deliveredCount) / ratePerSec)
    }
    state.metrics = {
      itemsPerHour,
      avgTripSeconds,
      etaSeconds,
      elapsedSeconds
    }
  }

  function persistState () {
    updateMetrics()
    state.updatedAt = new Date(now()).toISOString()
    try {
      writeJsonAtomic(statePath, {
        schemaVersion: '1.0.0',
        account: state.account,
        accountName: state.accountName,
        topology: state.topology,
        mode: state.mode,
        tripsCompleted: state.tripsCompleted,
        deliveredCount: state.deliveredCount,
        targetItemCount: state.targetItemCount,
        carriedEnderCount: state.carriedEnderCount,
        lastOutcome: state.lastOutcome,
        updatedAt: state.updatedAt,
        elapsedMs: state.elapsedMs
      })
    } catch {}
  }

  function emitState (extra = {}) {
    Object.assign(state, extra)
    updateMetrics()
    state.updatedAt = new Date(now()).toISOString()
    emitter.emit('state', getSnapshot())
  }

  function refreshBotTelemetry (bot) {
    if (!bot) return
    const pos = bot.entity?.position
    state.position = pos && ['x', 'y', 'z'].every(a => Number.isFinite(pos[a]))
      ? { x: Number(pos.x.toFixed(2)), y: Number(pos.y.toFixed(2)), z: Number(pos.z.toFixed(2)) }
      : state.position
    state.dimension = bot.game?.dimension || state.dimension
    const obs = activeSession?.getShardObservation?.()
    if (obs?.shard) state.shard = obs.shard
  }

  async function waitWhilePaused () {
    while (paused && !stopRequested && !handoffBeforeStopRequested) {
      emitState({ status: 'paused' })
      await new Promise(resolve => pauseWaiters.push(resolve))
    }
  }

  function wakePauseWaiters () {
    const list = pauseWaiters
    pauseWaiters = []
    for (const resolve of list) resolve()
  }

  function getSnapshot () {
    return {
      ...state,
      metrics: { ...state.metrics },
      chestSnapshots: {
        sources: [...(state.chestSnapshots?.sources || [])],
        targets: [...(state.chestSnapshots?.targets || [])]
      },
      queue: { ...state.queue },
      logs: [...logs]
    }
  }

  function isRunning () {
    return activeRunPromise !== null
  }

  function resolveReconnectConfig (options) {
    if (options.autoReconnect === false) {
      return { enabled: false, maxRetries: 0, delaysMs: [10000, 30000, 60000] }
    }
    if (options.autoReconnect && typeof options.autoReconnect === 'object') {
      return {
        enabled: options.autoReconnect.enabled !== false,
        maxRetries: Number.isSafeInteger(options.autoReconnect.maxRetries) ? options.autoReconnect.maxRetries : 3,
        delaysMs: Array.isArray(options.autoReconnect.delaysMs) && options.autoReconnect.delaysMs.length > 0
          ? options.autoReconnect.delaysMs
          : [10000, 30000, 60000]
      }
    }
    const saved = getSettings({ runtimeRoot }).autoReconnect
    return saved || { enabled: false, maxRetries: 3, delaysMs: [10000, 30000, 60000] }
  }

  function resolveSkipWithinBlocks (config, options) {
    if (Number.isFinite(options.skipIfWithinBlocks)) return options.skipIfWithinBlocks
    if (Number.isFinite(config?.hopperOptions?.skipTravelWithinBlocks)) return config.hopperOptions.skipTravelWithinBlocks
    return getSettings({ runtimeRoot }).skipTravelWithinBlocks ?? 12
  }

  function createJobSignal (runSignal) {
    jobAbortController = new AbortController()
    const onRunAbort = () => jobAbortController?.abort()
    if (runSignal.aborted) jobAbortController.abort()
    else runSignal.addEventListener('abort', onRunAbort, { once: true })
    return {
      signal: jobAbortController.signal,
      cleanup: () => {
        runSignal.removeEventListener('abort', onRunAbort)
        jobAbortController = null
      }
    }
  }

  function setupEnderCapability (bot, config) {
    const reservedEnder = config.enderChest.enabled ? deps.locateReservedEnderChest(bot) : null
    const enderEnabledForRun = Boolean(config.enderChest.enabled && reservedEnder)
    state.enderChestEnabled = config.enderChest.enabled
    state.enderChestActive = enderEnabledForRun
    state.enderChestDegradedReason = null
    if (config.enderChest.enabled && !reservedEnder) {
      if (config.enderChest.onFailure === 'strict_required') {
        throw Object.assign(new Error('ender_chest_required_missing'), { code: 'ender_chest_required_missing' })
      }
      state.enderChestActive = false
      state.enderChestDegradedReason = 'ender_chest_not_in_inventory'
      log('warn', '背包中未找到終界箱，依設定自動降級僅使用主背包搬運')
    }
    const reservedSlots = () => {
      const cur = enderEnabledForRun ? deps.locateReservedEnderChest(bot) : null
      return cur ? [cur.slot] : []
    }
    return { enderEnabledForRun, reservedSlots }
  }

  async function runSingleJobLoop ({
    session,
    bot,
    planner,
    mcData,
    jobSignal,
    options = {},
    jobLimits = null,
    jobProgress = null
  }) {
    const config = planner.config
    const skipDistance = resolveSkipWithinBlocks(config, options)
    let { enderEnabledForRun, reservedSlots } = setupEnderCapability(bot, config)

    state.topology = config.topology
    state.mode = config.mode
    state.targetItemCount = planner.hasQuantityCap() ? config.quantity.targetItemCount : 0
    state.chestSnapshots = planner.getChestSnapshots()
    emitState({ status: 'running', phase: 'checking_inventory' })

    const limits = jobLimits || config.limits || { maxTrips: null, maxDurationMinutes: null }
    const jobStartedAt = now()
    let jobDelivered = Number.isSafeInteger(jobProgress?.delivered) && jobProgress.delivered > 0 ? jobProgress.delivered : 0
    let jobTrips = Number.isSafeInteger(jobProgress?.trips) && jobProgress.trips > 0 ? jobProgress.trips : 0
    let jobOutcome = null
    let targetFullWaitStartedAt = null
    let learnedEnderStrategy = options.preferredEnderStrategy || null

    const syncJobProgress = () => {
      if (jobProgress) {
        jobProgress.delivered = jobDelivered
        jobProgress.trips = jobTrips
      }
    }

    const shouldBreakJob = () => stopRequested || handoffBeforeStopRequested || skipRequested || jobSignal.aborted

    const limitExceeded = () => {
      if (Number.isSafeInteger(limits.maxTrips) && limits.maxTrips > 0 && jobTrips >= limits.maxTrips) {
        return { exceeded: true, outcome: 'completed_max_trips', reason: `達單工作趟數上限 (${limits.maxTrips} 趟)` }
      }
      if (Number.isSafeInteger(limits.maxDurationMinutes) && limits.maxDurationMinutes > 0) {
        const elapsedMin = (now() - jobStartedAt) / 60000
        if (elapsedMin >= limits.maxDurationMinutes) {
          return { exceeded: true, outcome: 'completed_max_duration', reason: `達單工作時間上限 (${limits.maxDurationMinutes} 分鐘)` }
        }
      }
      return { exceeded: false }
    }

    const syncSnapshots = () => {
      state.chestSnapshots = planner.getChestSnapshots()
    }

    const checkKeepStockNeedsRefill = async () => {
      if (config.mode !== 'keep_stock') return true
      const lowThreshold = options.keepStockMin ?? 1
      const firstTarget = planner.targetNodes[0]
      await session.travelToEndpoint(firstTarget.endpoint, {
        defaultRole: 'target',
        allowSkipWhenNear: true,
        skipIfWithinBlocks: skipDistance,
        signal: jobSignal
      })
      const win = await deps.openChestWindow(bot, firstTarget.chest, {
        interactRadius: config.hopperOptions.interactRadius,
        maxOpenAttempts: options.maxOpenAttempts ?? 3,
        retryDelayMs: options.openRetryDelayMs ?? 600,
        signal: jobSignal
      })
      try {
        const live = deps.inspectContainerLive(win, { itemFilter: config.itemFilter, mcData })
        return live.matchingCount < lowThreshold
      } finally {
        await deps.closeWindowSafely(bot, { timeoutMs: shouldBreakJob() ? 800 : 3000 }).catch(() => {})
      }
    }

    const fillMainInventoryFromSources = async () => {
      let totalTook = 0
      let mainFull = false
      const emptyPassVisited = new Set()

      while (!shouldBreakJob() && !paused) {
        const inv = deps.countMatchingInPlayerInventory(bot, config.itemFilter, {
          mcData,
          reservedSlots: reservedSlots()
        })
        state.carriedMainCount = inv.matchingItems
        if (inv.freeSlots <= 0) {
          mainFull = true
          break
        }

        const remainingQuota = planner.computeRemainingTargetQuota({
          deliveredCount: jobDelivered,
          carriedCount: inv.matchingItems + state.carriedEnderCount
        })
        if (remainingQuota <= 0) break

        const sourceNode = planner.getNextSourceNode()
        if (!sourceNode) break
        if (emptyPassVisited.has(sourceNode.index)) break

        emitState({ phase: 'travel_source' })
        await session.travelToEndpoint(sourceNode.endpoint, {
          defaultRole: 'source',
          allowSkipWhenNear: true,
          skipIfWithinBlocks: skipDistance,
          signal: jobSignal
        })
        refreshBotTelemetry(bot)

        emitState({ phase: 'loading_main' })
        const win = await deps.openChestWindow(bot, sourceNode.chest, {
          interactRadius: config.hopperOptions.interactRadius,
          maxOpenAttempts: options.maxOpenAttempts ?? 3,
          retryDelayMs: options.openRetryDelayMs ?? 600,
          signal: jobSignal
        })
        refreshBotTelemetry(bot)
        let took = 0
        let live = null
        try {
          const res = await deps.withdrawFromContainer(bot, win, {
            itemFilter: config.itemFilter,
            maxItems: remainingQuota,
            reservedPlayerSlots: reservedSlots(),
            mcData,
            clickDelayMs: options.clickDelayMs,
            resyncExtraMs: options.resyncExtraMs,
            postSettleMs: options.postSettleMs,
            signal: jobSignal,
            isAborted: () => shouldBreakJob() || paused
          })
          took = res.transferred
          live = deps.inspectContainerLive(win, { itemFilter: config.itemFilter, mcData })
        } finally {
          await deps.closeWindowSafely(bot, { timeoutMs: shouldBreakJob() ? 800 : 3000 }).catch(() => {})
        }

        planner.recordSourceObservation(sourceNode.index, {
          matchingCount: live?.matchingCount || 0,
          tookCount: took
        })
        syncSnapshots()

        if (took > 0) {
          totalTook += took
          emptyPassVisited.clear()
          log('info', `來源箱 #${sourceNode.index + 1} 取得 ${took} 單位`)
        } else {
          emptyPassVisited.add(sourceNode.index)
        }

        const invAfter = deps.countMatchingInPlayerInventory(bot, config.itemFilter, {
          mcData,
          reservedSlots: reservedSlots()
        })
        state.carriedMainCount = invAfter.matchingItems
        emitState()
        if (invAfter.freeSlots <= 0) {
          mainFull = true
          break
        }
      }

      return { totalTook, mainFull }
    }

    const unloadMainInventoryToTargets = async () => {
      while (!shouldBreakJob()) {
        await waitWhilePaused()
        if (shouldBreakJob()) return { emptiedMain: false, abortedByCompletion: false }

        const remainingDeliveryBefore = planner.computeRemainingDeliveryQuota({ deliveredCount: jobDelivered })
        if (remainingDeliveryBefore <= 0) {
          jobOutcome = 'completed_target_count'
          state.lastOutcome = 'completed_target_count'
          log('info', `已達目標搬運數量 (${jobDelivered}/${config.quantity.targetItemCount})，停止放入目標箱`)
          return { emptiedMain: false, abortedByCompletion: true }
        }

        const mainCheck = deps.countMatchingInPlayerInventory(bot, config.itemFilter, {
          mcData,
          reservedSlots: reservedSlots()
        })
        state.carriedMainCount = mainCheck.matchingItems
        if (mainCheck.matchingItems === 0) {
          return { emptiedMain: true, abortedByCompletion: false }
        }

        const firstItem = mainCheck.matchingSlots[0] ? bot.inventory.slots[mainCheck.matchingSlots[0].slot] : null
        const itemKey = firstItem ? getRoutingItemKey(firstItem, { mcData }) : null
        const targetNode = planner.getNextTargetNode(itemKey)

        if (!targetNode) {
          if (targetFullWaitStartedAt === null) targetFullWaitStartedAt = now()
          const waited = now() - targetFullWaitStartedAt
          const completionFull = planner.evaluateCompletion({
            deliveredCount: jobDelivered,
            carriedCount: state.carriedMainCount + state.carriedEnderCount,
            targetFullElapsedMs: waited
          })
          if (completionFull.done) {
            jobOutcome = completionFull.outcome
            state.lastOutcome = completionFull.outcome
            log('info', `目標箱狀態結束：${completionFull.reason}`)
            return { emptiedMain: false, abortedByCompletion: true }
          }
          emitState({ phase: 'waiting_target' })
          log('warn', '所有目標箱暫滿，等待漏斗抽空重試...')
          await waitMs(config.hopperOptions.targetDrainWaitMs, jobSignal)
          planner.resetTargetFullStates()
          continue
        }

        emitState({ phase: 'travel_target' })
        await session.travelToEndpoint(targetNode.endpoint, {
          defaultRole: 'target',
          allowSkipWhenNear: true,
          skipIfWithinBlocks: skipDistance,
          signal: jobSignal
        })
        refreshBotTelemetry(bot)

        emitState({ phase: 'unloading_main' })
        const win = await deps.openChestWindow(bot, targetNode.chest, {
          interactRadius: config.hopperOptions.interactRadius,
          maxOpenAttempts: options.maxOpenAttempts ?? 3,
          retryDelayMs: options.openRetryDelayMs ?? 600,
          signal: jobSignal
        })
        refreshBotTelemetry(bot)
        let deposited = 0
        let emptySlotsAfter = 0
        const maxDepositNow = planner.computeRemainingDeliveryQuota({ deliveredCount: jobDelivered })
        try {
          const depRes = await deps.depositToContainer(bot, win, {
            itemFilter: config.itemFilter,
            maxItems: maxDepositNow,
            reservedPlayerSlots: reservedSlots(),
            mcData,
            clickDelayMs: options.clickDelayMs,
            resyncExtraMs: options.resyncExtraMs,
            postSettleMs: options.postSettleMs,
            signal: jobSignal,
            isAborted: () => shouldBreakJob() || paused
          })
          deposited = depRes.transferred
          const liveTarget = deps.inspectContainerLive(win, { itemFilter: config.itemFilter, mcData })
          emptySlotsAfter = liveTarget.emptySlots
        } finally {
          await deps.closeWindowSafely(bot, { timeoutMs: shouldBreakJob() ? 800 : 3000 }).catch(() => {})
        }

        if (deposited > 0) {
          targetFullWaitStartedAt = null
          jobDelivered += deposited
          state.deliveredCount += deposited
          syncJobProgress()
          log('info', `目標箱 #${targetNode.index + 1} 已放入 ${deposited} 單位 (總計 ${state.deliveredCount})`)
        }
        planner.recordTargetObservation(targetNode.index, {
          emptySlots: emptySlotsAfter,
          depositedCount: deposited
        })
        syncSnapshots()

        const postMain = deps.countMatchingInPlayerInventory(bot, config.itemFilter, {
          mcData,
          reservedSlots: reservedSlots()
        })
        state.carriedMainCount = postMain.matchingItems
        persistState()
        emitState()

        if (planner.computeRemainingDeliveryQuota({ deliveredCount: jobDelivered }) <= 0) {
          jobOutcome = 'completed_target_count'
          state.lastOutcome = 'completed_target_count'
          log('info', `已達目標搬運數量 (${jobDelivered}/${config.quantity.targetItemCount})，停止搬運`)
          return { emptiedMain: postMain.matchingItems === 0, abortedByCompletion: true }
        }
      }

      return { emptiedMain: false, abortedByCompletion: false }
    }

    try {
      while (!shouldBreakJob()) {
      await waitWhilePaused()
      if (shouldBreakJob()) break

      const lim = limitExceeded()
      if (lim.exceeded) {
        jobOutcome = lim.outcome
        state.lastOutcome = lim.outcome
        log('info', `工作達上限結束：${lim.reason}`)
        break
      }

      if (config.mode === 'keep_stock') {
        const needs = await checkKeepStockNeedsRefill()
        if (!needs) {
          emitState({ phase: 'watch_sleep' })
          await waitMs(options.watchIntervalMs ?? 5000, jobSignal)
          continue
        }
      }

      let sourceNode = planner.getNextSourceNode()
      while (!sourceNode && !shouldBreakJob()) {
        if (config.mode === 'continuous_watch' || config.mode === 'keep_stock') {
          emitState({ phase: 'watch_sleep' })
          log('info', '所有來源箱暫空，進入守候等待補貨...')
          await waitMs(options.watchIntervalMs ?? config.hopperOptions.sourceRefillWaitMs, jobSignal)
          planner.resetSourceEmptyStates()
          sourceNode = planner.getNextSourceNode()
        } else {
          break
        }
      }

      const mainStatusBefore = deps.countMatchingInPlayerInventory(bot, config.itemFilter, {
        mcData,
        reservedSlots: reservedSlots()
      })
      state.carriedMainCount = mainStatusBefore.matchingItems

      const completionPre = planner.evaluateCompletion({
        deliveredCount: jobDelivered,
        carriedCount: state.carriedMainCount + state.carriedEnderCount,
        targetFullElapsedMs: targetFullWaitStartedAt ? now() - targetFullWaitStartedAt : 0
      })
      if (completionPre.done) {
        jobOutcome = completionPre.outcome
        state.lastOutcome = completionPre.outcome
        log('info', `任務結束：${completionPre.reason}`)
        break
      }

      let loadedThisTrip = 0
      if (sourceNode) {
        const stepA = await fillMainInventoryFromSources()
        loadedThisTrip += stepA.totalTook

        let stashedToEnder = 0
        const invAfterA = deps.countMatchingInPlayerInventory(bot, config.itemFilter, {
          mcData,
          reservedSlots: reservedSlots()
        })
        const remainingAfterA = planner.computeRemainingTargetQuota({
          deliveredCount: jobDelivered,
          carriedCount: invAfterA.matchingItems + state.carriedEnderCount
        })
        const enderFreeSlots = enderEnabledForRun ? Math.max(0, 27 - state.carriedEnderCount) : 0

        if (
          enderEnabledForRun &&
          enderFreeSlots > 0 &&
          invAfterA.matchingItems > 0 &&
          remainingAfterA > invAfterA.freeSlots &&
          !planner.areAllSourcesConfirmedEmpty() &&
          !shouldBreakJob() &&
          !paused
        ) {
          emitState({ phase: 'loading_ender' })
          const resSlot = deps.locateReservedEnderChest(bot)?.slot
          const stashMax = remainingAfterA === Infinity
            ? Infinity
            : Math.min(invAfterA.matchingItems, Math.max(0, remainingAfterA - invAfterA.freeSlots))
          const stashRes = await deps.stashToEnderChest(bot, {
            itemFilter: config.itemFilter,
            maxItems: stashMax,
            reservedSlot: resSlot,
            mcData,
            clickDelayMs: options.clickDelayMs,
            resyncExtraMs: options.resyncExtraMs,
            postSettleMs: options.postSettleMs,
            preferredStrategy: learnedEnderStrategy || options.preferredEnderStrategy,
            abilitiesState: bot._abilitiesState || activeSession?.getAbilitiesObservation?.() || null,
            log: msg => log('info', msg),
            signal: jobSignal,
            isAborted: () => shouldBreakJob() || paused
          })
          const postEnderDelay = options.postEnderCloseDelayMs ?? 350
          if (postEnderDelay > 0 && !shouldBreakJob()) await waitMs(postEnderDelay, jobSignal)
          if (shouldBreakJob() || stashRes.reason === 'operation_aborted') break
          if (!stashRes.ok) {
            if (config.enderChest.onFailure === 'strict_required') {
              throw Object.assign(new Error(stashRes.reason || 'ender_chest_open_failed'), { code: stashRes.reason || 'ender_chest_open_failed' })
            }
            enderEnabledForRun = false
            state.enderChestActive = false
            state.enderChestDegradedReason = stashRes.reason
            const detailSuffix = stashRes.detail ? ` [${stashRes.detail}]` : ''
            log('warn', `終界箱開啟失敗 (${stashRes.reason})${detailSuffix}，降級僅使用主背包搬運`)
          } else {
            if (stashRes.strategy) learnedEnderStrategy = stashRes.strategy
            stashedToEnder = stashRes.stashed
            state.carriedEnderCount = Number.isSafeInteger(stashRes.enderMatchingCount)
              ? stashRes.enderMatchingCount
              : state.carriedEnderCount + stashRes.stashed
            state.carriedMainCount = deps.countMatchingInPlayerInventory(bot, config.itemFilter, {
              mcData,
              reservedSlots: reservedSlots()
            }).matchingItems
            log('info', `已將 ${stashRes.stashed} 單位放入終界箱 (終界箱累計 ${state.carriedEnderCount})`)
            emitState()
          }
        }

        if (enderEnabledForRun && stashedToEnder > 0 && !shouldBreakJob() && !paused) {
          const stepC = await fillMainInventoryFromSources()
          loadedThisTrip += stepC.totalTook
        }

        const currentMain = deps.countMatchingInPlayerInventory(bot, config.itemFilter, {
          mcData,
          reservedSlots: reservedSlots()
        })
        state.carriedMainCount = currentMain.matchingItems
        emitState()
        if (shouldBreakJob()) break

        if (currentMain.matchingItems === 0 && state.carriedEnderCount === 0 && loadedThisTrip === 0) {
          if (!planner.areAllSourcesConfirmedEmpty()) {
            emitState({ phase: 'waiting_source' })
            await waitMs(config.hopperOptions.sourceRefillWaitMs, jobSignal)
          }
          continue
        }
      }

      const tripStartDelivered = jobDelivered
      const unload1 = await unloadMainInventoryToTargets()
      let completedDuringUnload = unload1.abortedByCompletion

      while (!shouldBreakJob() && !completedDuringUnload && state.carriedEnderCount > 0 && enderEnabledForRun) {
        if (config.mode === 'fill_target' && planner.areAllTargetsConfirmedFull()) break
        const remainingForEnder = planner.computeRemainingDeliveryQuota({ deliveredCount: jobDelivered })
        if (remainingForEnder <= 0) {
          jobOutcome = 'completed_target_count'
          state.lastOutcome = 'completed_target_count'
          completedDuringUnload = true
          break
        }
        await waitWhilePaused()
        if (shouldBreakJob()) break

        emitState({ phase: 'unloading_ender' })
        const resSlot = deps.locateReservedEnderChest(bot)?.slot
        const ret = await deps.retrieveFromEnderChest(bot, {
          itemFilter: config.itemFilter,
          maxItems: remainingForEnder,
          reservedSlot: resSlot,
          mcData,
          clickDelayMs: options.clickDelayMs,
          resyncExtraMs: options.resyncExtraMs,
          postSettleMs: options.postSettleMs,
          preferredStrategy: learnedEnderStrategy || options.preferredEnderStrategy,
          abilitiesState: bot._abilitiesState || activeSession?.getAbilitiesObservation?.() || null,
          log: msg => log('info', msg),
          signal: jobSignal,
          isAborted: () => shouldBreakJob() || paused
        })
        const postEnderDelay = options.postEnderCloseDelayMs ?? 350
        if (postEnderDelay > 0 && !shouldBreakJob()) await waitMs(postEnderDelay, jobSignal)
        if (shouldBreakJob() || ret.reason === 'operation_aborted') break
        if (!ret.ok) {
          throw Object.assign(new Error(ret.detail ? `${ret.reason} [${ret.detail}]` : (ret.reason || 'ender_chest_retrieve_failed')), { code: ret.reason || 'ender_chest_retrieve_failed' })
        }
        if (ret.strategy) learnedEnderStrategy = ret.strategy
        state.carriedEnderCount = Number.isSafeInteger(ret.enderRemainingMatching)
          ? ret.enderRemainingMatching
          : Math.max(0, state.carriedEnderCount - ret.retrieved)
        state.carriedMainCount = deps.countMatchingInPlayerInventory(bot, config.itemFilter, {
          mcData,
          reservedSlots: reservedSlots()
        }).matchingItems
        log('info', `已從終界箱拿出 ${ret.retrieved} 單位 (終界箱剩餘 ${state.carriedEnderCount})`)
        emitState()

        if (ret.retrieved === 0) break

        const unload2 = await unloadMainInventoryToTargets()
        if (unload2.abortedByCompletion) {
          completedDuringUnload = true
          break
        }
      }

      if (!shouldBreakJob() && (!completedDuringUnload || jobDelivered > tripStartDelivered)) {
        jobTrips++
        state.tripsCompleted++
        syncJobProgress()
        persistState()
        emitState()
      }
      if (completedDuringUnload) break
    }
    } catch (err) {
      if ((skipRequested || handoffBeforeStopRequested) && !stopRequested && ['operation_aborted', 'flight_cancelled'].includes(err?.code)) {
        jobOutcome = skipRequested ? 'skipped' : 'stopped_after_handoff'
      } else {
        throw err
      }
    }

    return {
      outcome: jobOutcome,
      delivered: jobDelivered,
      trips: jobTrips,
      enderEnabledForRun,
      reservedSlots
    }
  }

  async function openManagedConnection (effectiveAccount, options, runSignal) {
    const { account, connection } = deps.resolveAccountConnection(effectiveAccount, {
      runtimeRoot,
      host: options.host,
      port: options.port
    })
    state.accountName = account.name

    if (!activeLock) {
      activeLock = await deps.acquireAccountLock(account, {
        runtimeRoot,
        purpose: 'delivery_task',
        force: options.force === true
      })
    }

    if (stopRequested || runSignal.aborted) {
      throw Object.assign(new Error('operation_aborted'), { code: 'operation_aborted' })
    }

    const connectSession = async () => {
      activeSession = deps.createBotSession(connection, {
        onLog: msg => log('info', msg)
      })
      const bot = await activeSession.connect({ signal: runSignal })
      refreshBotTelemetry(bot)
      log('info', `帳號 ${account.name} 已連線並進入伺服器`)
      if (typeof activeSession.ensureFlightCapability === 'function') {
        const flightRes = await activeSession.ensureFlightCapability({
          engageFlight: isBotAirborne(bot),
          signal: runSignal
        }).catch(() => null)
        if (flightRes && !flightRes.ok) {
          log('warn', `目前未偵測到飛行權限 (${flightRes.reason}${flightRes.chatHint ? `: ${flightRes.chatHint}` : ''})，若需要飛行靠近箱子可能會失敗`)
        } else if (flightRes?.observed && !flightRes.toggledFly) {
          log('info', '已確認帳號具備飛行能力')
        }
      }
      return bot
    }

    const bot = await connectSession()
    return { account, connection, bot, reconnect: connectSession }
  }

  async function runWithReconnect (executeStep, { reconnect, reconnectCfg, runSignal }) {
    let attempt = 0
    let overrideBot = null
    while (true) {
      try {
        return await executeStep(overrideBot)
      } catch (error) {
        if (stopRequested || runSignal.aborted) throw error
        const isTransient = RECONNECTABLE_CODES.has(error?.code)
        if (!reconnectCfg.enabled || !isTransient || attempt >= reconnectCfg.maxRetries) {
          throw error
        }
        attempt++
        state.reconnectAttempt = attempt
        const delayMs = reconnectCfg.delaysMs[Math.min(attempt - 1, reconnectCfg.delaysMs.length - 1)] ?? 10000
        log('warn', `連線中斷 (${error.code})，${(delayMs / 1000).toFixed(1)} 秒後執行第 ${attempt}/${reconnectCfg.maxRetries} 次自動重連...`)
        emitState({ status: 'connecting', phase: 'reconnecting' })
        if (activeSession) {
          await activeSession.disconnect({ windowCloseTimeoutMs: 600, quitTimeoutMs: 800 }).catch(() => {})
          activeSession = null
        }
        await waitMs(delayMs, runSignal)
        if (stopRequested || runSignal.aborted) {
          throw Object.assign(new Error('operation_aborted'), { code: 'operation_aborted' })
        }
        overrideBot = await reconnect()
        state.reconnectAttempt = 0
      }
    }
  }

  async function cleanupRun () {
    const bot = activeSession?.getBot?.()
    if (bot) {
      await deps.closeWindowSafely(bot, { timeoutMs: stopRequested ? 800 : 3000 }).catch(() => {})
    }
    if (activeSession) {
      await activeSession.disconnect({ windowCloseTimeoutMs: 800, quitTimeoutMs: 1000 }).catch(() => {})
      activeSession = null
    }
    if (activeLock) {
      activeLock.release()
      activeLock = null
    }
    runAbortController = null
    jobAbortController = null
    skipRequested = false
    handoffBeforeStopRequested = false
    pauseAfterCurrent = false
    state.queue = {
      ...state.queue,
      active: false,
      pauseAfterCurrent: false,
      skipRequested: false
    }
    persistState()
    activeRunPromise = null
    wakePauseWaiters()
  }

  async function start (rawConfig, options = {}) {
    if (activeRunPromise) {
      throw Object.assign(new Error('task_already_running'), { code: 'task_already_running' })
    }

    const planner = createTopologyPlanner(rawConfig)
    const config = planner.config
    const effectiveAccount = resolveEffectiveAccount(config.account, { runtimeRoot })
    const mcData = deps.getMcData(options.version || '1.21.11')
    const reconnectCfg = resolveReconnectConfig(options)

    runAbortController = new AbortController()
    const runSignal = runAbortController.signal
    stopRequested = false
    handoffBeforeStopRequested = false
    skipRequested = false
    pauseAfterCurrent = false
    paused = false
    state.status = 'connecting'
    state.phase = 'connecting'
    state.account = effectiveAccount
    state.topology = config.topology
    state.mode = config.mode
    state.targetItemCount = planner.hasQuantityCap() ? config.quantity.targetItemCount : 0
    state.enderChestEnabled = config.enderChest.enabled
    state.enderChestActive = config.enderChest.enabled
    state.enderChestDegradedReason = null
    state.lastOutcome = null
    state.lastWarning = null
    state.lastError = null
    state.startedAt = now()
    state.reconnectAttempt = 0
    state.queue = {
      active: false,
      currentJobId: null,
      currentJobName: null,
      currentIndex: 0,
      totalJobs: 0,
      loop: false,
      pauseAfterCurrent: false,
      skipRequested: false
    }

    if (options.resetProgress !== false) {
      state.tripsCompleted = 0
      state.deliveredCount = 0
      state.carriedMainCount = 0
      state.carriedEnderCount = 0
    }

    logs.length = 0
    log('info', `準備啟動任務：${config.topology} / ${config.mode}，帳號：${effectiveAccount}`)
    emitState()

    activeRunPromise = (async () => {
      try {
        const conn = await openManagedConnection(effectiveAccount, options, runSignal)
        let currentBot = conn.bot
        let jobResult = null
        const jobProgress = { delivered: 0, trips: 0 }

        const executeOnce = async (overrideBot = null) => {
          if (overrideBot) currentBot = overrideBot
          const jobCtrl = createJobSignal(runSignal)
          try {
            jobResult = await runSingleJobLoop({
              session: activeSession,
              bot: currentBot,
              planner,
              mcData,
              jobSignal: jobCtrl.signal,
              options,
              jobProgress
            })
          } finally {
            jobCtrl.cleanup()
          }
        }

        await runWithReconnect(executeOnce, {
          reconnect: conn.reconnect,
          reconnectCfg,
          runSignal
        })

        if ((handoffBeforeStopRequested || options.runHandoffOnComplete) && !stopRequested && currentBot && activeSession && jobResult) {
          const handoff = await executeLeftoverHandoff({
            bot: currentBot,
            session: activeSession,
            planner,
            config,
            mcData,
            deps,
            state,
            enderEnabled: jobResult.enderEnabledForRun,
            reservedSlots: jobResult.reservedSlots,
            log,
            emitState,
            waitMs,
            signal: runSignal,
            isAborted: () => stopRequested || runSignal.aborted,
            options
          })
          if (!handoff.ok && !stopRequested) {
            if (handoff.reason !== 'operation_aborted' && COMPLETED_JOB_OUTCOMES.has(jobResult.outcome)) {
              const warningMsg = formatLeftoverWarning(handoff, state)
              state.lastWarning = warningMsg
              log('warn', `搬運目標已完成 (${jobResult.outcome})，但${warningMsg}；任務維持完成狀態，請人工整理身上剩餘物品`)
            } else {
              throw Object.assign(new Error(handoff.reason || 'leftover_handoff_failed'), { code: handoff.reason || 'leftover_handoff_failed' })
            }
          }
        }

        if (state.status !== 'error') {
          const finalStatus = handoffBeforeStopRequested || stopRequested
            ? 'stopped'
            : (state.lastOutcome ? 'completed' : 'stopped')
          emitState({ status: finalStatus, phase: 'idle' })
          if (finalStatus === 'completed') {
            await deps.sendNotification('job_completed', {
              accountName: state.accountName,
              deliveredCount: state.deliveredCount,
              tripsCompleted: state.tripsCompleted,
              outcome: state.lastOutcome,
              ...(state.lastWarning ? { summary: state.lastWarning } : {})
            }).catch(() => {})
          }
        }
      } catch (error) {
        if (stopRequested) {
          log('info', '已中斷進行中操作，正在安全關閉並斷線')
          emitState({
            status: state.lastOutcome ? 'completed' : 'stopped',
            phase: 'idle'
          })
        } else {
          state.lastError = {
            code: error.code || 'runner_error',
            message: error.message,
            ...(error.kickReasonText ? { kickReasonText: error.kickReasonText } : {})
          }
          const detail = error.kickReasonText && !String(error.message).includes(error.kickReasonText)
            ? `${error.message} (${error.kickReasonText})`
            : error.message
          log('error', `任務失敗 (${state.lastError.code}): ${detail}`)
          emitState({ status: 'error', phase: 'idle' })
          await deps.sendNotification(
            String(state.lastError.code).startsWith('leftover_') ? 'handoff_alert' : 'task_error',
            {
              accountName: state.accountName,
              deliveredCount: state.deliveredCount,
              tripsCompleted: state.tripsCompleted,
              errorMessage: `${state.lastError.code}: ${detail}`
            }
          ).catch(() => {})
        }
      } finally {
        await cleanupRun()
      }
    })()

    return getSnapshot()
  }

  async function startQueue (options = {}) {
    if (activeRunPromise) {
      throw Object.assign(new Error('task_already_running'), { code: 'task_already_running' })
    }

    let queue = queueStore.getQueue({ runtimeRoot })
    const enabledJobs = queue.jobs.filter(j => j.enabled !== false)
    if (enabledJobs.length === 0) {
      throw Object.assign(new Error('queue_empty'), { code: 'queue_empty', status: 400 })
    }

    const warnings = queueStore.analyzeQueueWarnings(queue)
    const blocking = warnings.find(w => w.severity === 'error')
    if (blocking) {
      throw Object.assign(new Error(blocking.message), { code: blocking.code, status: 400 })
    }

    const hasPending = enabledJobs.some(j => j.status === 'pending')
    if (!hasPending || options.resetQueue === true) {
      queue = queueStore.resetQueueStatuses({ runtimeRoot })
      emitter.emit('queue', { queue, warnings: queueStore.analyzeQueueWarnings(queue) })
    }

    const effectiveAccount = resolveEffectiveAccount(
      options.account || enabledJobs[0]?.config?.account || 'default',
      { runtimeRoot }
    )
    const mcData = deps.getMcData(options.version || '1.21.11')
    const reconnectCfg = resolveReconnectConfig(options)

    runAbortController = new AbortController()
    const runSignal = runAbortController.signal
    stopRequested = false
    handoffBeforeStopRequested = false
    skipRequested = false
    pauseAfterCurrent = false
    paused = false

    state.status = 'connecting'
    state.phase = 'connecting'
    state.account = effectiveAccount
    state.lastOutcome = null
    state.lastWarning = null
    state.lastError = null
    state.startedAt = now()
    state.reconnectAttempt = 0
    if (options.resetProgress !== false) {
      state.tripsCompleted = 0
      state.deliveredCount = 0
      state.carriedMainCount = 0
      state.carriedEnderCount = 0
    }
    state.queue = {
      active: true,
      currentJobId: null,
      currentJobName: null,
      currentIndex: 0,
      totalJobs: enabledJobs.length,
      loop: queue.loop === true,
      pauseAfterCurrent: false,
      skipRequested: false
    }

    logs.length = 0
    log('info', `準備啟動工作佇列（共 ${enabledJobs.length} 個啟用工作，單帳號：${effectiveAccount}）`)
    emitState()

    activeRunPromise = (async () => {
      try {
        const conn = await openManagedConnection(effectiveAccount, options, runSignal)
        let currentBot = conn.bot
        let previousJobContext = null
        let legallyKeptFromPrevious = false
        let stopAfterLeftoverBlocked = false

        while (!stopRequested && !handoffBeforeStopRequested) {
          queue = queueStore.getQueue({ runtimeRoot })
          const activeList = queue.jobs.filter(j => j.enabled !== false)
          const pendingList = activeList.filter(j => j.status === 'pending')

          if (pendingList.length === 0) {
            if (queue.loop && activeList.length > 0 && !stopRequested && !handoffBeforeStopRequested) {
              log('info', '佇列循環模式啟用，重置工作狀態進入下一輪')
              queue = queueStore.resetQueueStatuses({ runtimeRoot })
              emitter.emit('queue', { queue, warnings: queueStore.analyzeQueueWarnings(queue) })
              continue
            }
            break
          }

          const currentJob = pendingList[0]
          const jobOrderIdx = activeList.findIndex(j => j.id === currentJob.id)
          const nextJob = jobOrderIdx >= 0 && jobOrderIdx + 1 < activeList.length ? activeList[jobOrderIdx + 1] : null

          skipRequested = false
          state.queue = {
            active: true,
            currentJobId: currentJob.id,
            currentJobName: currentJob.name,
            currentIndex: jobOrderIdx + 1,
            totalJobs: activeList.length,
            loop: queue.loop === true,
            pauseAfterCurrent,
            skipRequested: false
          }

          const updatedStart = queueStore.updateJob(
            currentJob.id,
            { status: 'running', stats: { startedAt: new Date(now()).toISOString(), warning: null, error: null } },
            { runtimeRoot }
          )
          emitter.emit('queue', { queue: updatedStart.queue, warnings: queueStore.analyzeQueueWarnings(updatedStart.queue) })
          log('info', `開始執行佇列工作 [${jobOrderIdx + 1}/${activeList.length}]：${currentJob.name}`)
          emitState({ status: 'running', phase: 'preflight_check' })

          const planner = createTopologyPlanner(currentJob.config)
          let jobFailedError = null
          let jobWarning = null
          let jobResult = null
          const jobProgress = { delivered: 0, trips: 0 }

          try {
            const executeJobWithHandoff = async (overrideBot = null) => {
              if (overrideBot) currentBot = overrideBot
              const { enderEnabledForRun, reservedSlots } = setupEnderCapability(currentBot, planner.config)

              const preflight = await runPreflightMixingCheck({
                bot: currentBot,
                session: activeSession,
                config: planner.config,
                mcData,
                deps,
                state,
                enderEnabled: enderEnabledForRun,
                reservedSlots,
                previousJobContext,
                legallyKeptFromPrevious,
                log,
                emitState,
                waitMs,
                signal: runSignal,
                isAborted: () => stopRequested || runSignal.aborted,
                options
              })
              if (!preflight.ok) {
                throw Object.assign(new Error(preflight.reason || 'preflight_mixing_risk'), { code: preflight.reason || 'preflight_mixing_risk' })
              }
              legallyKeptFromPrevious = false

              const jobCtrl = createJobSignal(runSignal)
              try {
                jobResult = await runSingleJobLoop({
                  session: activeSession,
                  bot: currentBot,
                  planner,
                  mcData,
                  jobSignal: jobCtrl.signal,
                  options,
                  jobLimits: currentJob.limits || planner.config.limits,
                  jobProgress
                })
              } finally {
                jobCtrl.cleanup()
              }
            }

            await runWithReconnect(executeJobWithHandoff, {
              reconnect: conn.reconnect,
              reconnectCfg,
              runSignal
            })

            // Run leftover handoff after job completes, skips, hits limits, or handoff-before-stop
            if (!stopRequested && currentBot && activeSession) {
              const enderFlag = jobResult ? jobResult.enderEnabledForRun : state.enderChestActive
              const resSlots = jobResult
                ? jobResult.reservedSlots
                : (() => {
                    const cur = enderFlag ? deps.locateReservedEnderChest(currentBot) : null
                    return cur ? [cur.slot] : []
                  })

              const handoff = await executeLeftoverHandoff({
                bot: currentBot,
                session: activeSession,
                planner,
                config: planner.config,
                mcData,
                deps,
                state,
                enderEnabled: enderFlag,
                reservedSlots: resSlots,
                log,
                emitState,
                waitMs,
                nextJobConfig: nextJob?.config || null,
                signal: runSignal,
                isAborted: () => stopRequested || runSignal.aborted,
                options
              })

              if (!handoff.ok && !stopRequested) {
                if (handoff.reason !== 'operation_aborted' && COMPLETED_JOB_OUTCOMES.has(jobResult?.outcome)) {
                  jobWarning = formatLeftoverWarning(handoff, state)
                  state.lastWarning = jobWarning
                  const hasMoreWork = Boolean(nextJob) || (queue.loop === true && activeList.length > 0)
                  if (hasMoreWork) {
                    stopAfterLeftoverBlocked = true
                    log('warn', `工作「${currentJob.name}」目標已完成，但${jobWarning}；為避免與後續工作混料，佇列將於本工作完成後停止，請整理身上殘留物品`)
                  } else {
                    log('warn', `工作「${currentJob.name}」目標已完成，但${jobWarning}；已無後續工作，任務維持完成狀態，請人工整理身上殘留物品`)
                  }
                } else {
                  throw Object.assign(new Error(handoff.reason || 'leftover_handoff_failed'), { code: handoff.reason || 'leftover_handoff_failed' })
                }
              }
              legallyKeptFromPrevious = handoff.ok && handoff.action === 'kept_for_next_job'
              previousJobContext = { planner, config: planner.config }
            }
          } catch (err) {
            if (stopRequested) throw err
            jobFailedError = err
          }

          if (jobFailedError) {
            const errMsg = jobFailedError.kickReasonText || jobFailedError.message || jobFailedError.code
            const updErr = queueStore.updateJob(
              currentJob.id,
              {
                status: 'error',
                stats: {
                  delivered: jobResult?.delivered || 0,
                  trips: jobResult?.trips || 0,
                  finishedAt: new Date(now()).toISOString(),
                  outcome: 'error',
                  error: errMsg
                }
              },
              { runtimeRoot }
            )
            emitter.emit('queue', { queue: updErr.queue, warnings: queueStore.analyzeQueueWarnings(updErr.queue) })
            if (queue.onJobError !== 'skip') {
              throw jobFailedError
            }
            log('warn', `工作「${currentJob.name}」失敗 (${errMsg})，依設定跳過並繼續下一個工作`)
          } else {
            const finalJobStatus = skipRequested ? 'skipped' : 'completed'
            const updOk = queueStore.updateJob(
              currentJob.id,
              {
                status: finalJobStatus,
                stats: {
                  delivered: jobResult?.delivered || 0,
                  trips: jobResult?.trips || 0,
                  finishedAt: new Date(now()).toISOString(),
                  outcome: skipRequested ? 'skipped' : (jobResult?.outcome || 'completed'),
                  warning: jobWarning,
                  error: null
                }
              },
              { runtimeRoot }
            )
            emitter.emit('queue', { queue: updOk.queue, warnings: queueStore.analyzeQueueWarnings(updOk.queue) })
            log('info', `工作「${currentJob.name}」已結束 (${finalJobStatus}${jobWarning ? `；${jobWarning}` : ''})`)
            await deps.sendNotification('job_completed', {
              jobName: currentJob.name,
              accountName: state.accountName,
              deliveredCount: jobResult?.delivered || 0,
              tripsCompleted: jobResult?.trips || 0,
              outcome: finalJobStatus,
              ...(jobWarning ? { summary: jobWarning } : {})
            }).catch(() => {})
            if (stopAfterLeftoverBlocked) {
              await deps.sendNotification('handoff_alert', {
                jobName: currentJob.name,
                accountName: state.accountName,
                deliveredCount: state.deliveredCount,
                tripsCompleted: state.tripsCompleted,
                outcome: jobResult?.outcome || finalJobStatus,
                summary: `工作「${currentJob.name}」已完成，但${jobWarning}；為避免與後續工作混料，已停止佇列`
              }).catch(() => {})
              break
            }
          }

          skipRequested = false
          state.queue.skipRequested = false

          if (handoffBeforeStopRequested || stopRequested) break
          if (pauseAfterCurrent) {
            pauseAfterCurrent = false
            state.queue.pauseAfterCurrent = false
            paused = true
            log('info', '已依請求在本工作完成後暫停佇列')
            await waitWhilePaused()
          }
        }

        if (state.status !== 'error') {
          const stoppedByUser = stopRequested || handoffBeforeStopRequested
          if (stopAfterLeftoverBlocked && !stoppedByUser) {
            state.lastOutcome = 'stopped_leftover_remaining'
            emitState({ status: 'stopped', phase: 'idle' })
          } else if (!stoppedByUser) {
            state.lastOutcome = 'queue_completed'
            emitState({ status: 'completed', phase: 'idle' })
            log('info', '工作佇列已全部執行完成')
            await deps.sendNotification('queue_completed', {
              accountName: state.accountName,
              deliveredCount: state.deliveredCount,
              tripsCompleted: state.tripsCompleted,
              outcome: 'queue_completed',
              ...(state.lastWarning ? { summary: state.lastWarning } : {})
            }).catch(() => {})
          } else {
            emitState({ status: 'stopped', phase: 'idle' })
          }
        }
      } catch (error) {
        if (stopRequested) {
          log('info', '已中斷佇列作業並安全關閉連線')
          emitState({ status: 'stopped', phase: 'idle' })
        } else {
          state.lastError = {
            code: error.code || 'runner_error',
            message: error.message,
            ...(error.kickReasonText ? { kickReasonText: error.kickReasonText } : {})
          }
          const detail = error.kickReasonText && !String(error.message).includes(error.kickReasonText)
            ? `${error.message} (${error.kickReasonText})`
            : error.message
          log('error', `佇列任務失敗 (${state.lastError.code}): ${detail}`)
          emitState({ status: 'error', phase: 'idle' })
          await deps.sendNotification(
            String(state.lastError.code).startsWith('leftover_') || state.lastError.code === 'preflight_mixing_risk'
              ? 'handoff_alert'
              : 'task_error',
            {
              jobName: state.queue.currentJobName,
              accountName: state.accountName,
              deliveredCount: state.deliveredCount,
              tripsCompleted: state.tripsCompleted,
              errorMessage: `${state.lastError.code}: ${detail}`
            }
          ).catch(() => {})
        }
      } finally {
        await cleanupRun()
      }
    })()

    return getSnapshot()
  }

  async function dryRun (rawConfig, options = {}) {
    if (activeRunPromise) {
      throw Object.assign(new Error('task_already_running'), { code: 'task_already_running', status: 409 })
    }

    const planner = createTopologyPlanner(rawConfig)
    const config = planner.config
    const effectiveAccount = resolveEffectiveAccount(config.account, { runtimeRoot })
    const mcData = deps.getMcData(options.version || '1.21.11')
    const skipDistance = resolveSkipWithinBlocks(config, options)

    const ac = new AbortController()
    let lock = null
    let session = null
    const sourcesReport = []
    const targetsReport = []

    try {
      const { account, connection } = deps.resolveAccountConnection(effectiveAccount, {
        runtimeRoot,
        host: options.host,
        port: options.port
      })
      lock = await deps.acquireAccountLock(account, {
        runtimeRoot,
        purpose: 'delivery_dry_run',
        force: options.force === true
      })
      session = deps.createBotSession(connection, { onLog: msg => log('info', `[dry-run] ${msg}`) })
      const bot = await session.connect({ signal: ac.signal })

      const probeList = async (nodes, role, outList) => {
        for (const node of nodes) {
          const entry = {
            label: node.chest.label || `${role}-${node.index + 1}`,
            shard: node.endpoint.shard,
            x: node.chest.x,
            y: node.chest.y,
            z: node.chest.z,
            ok: false,
            matchingCount: 0,
            emptySlots: 0,
            error: null
          }
          try {
            await session.travelToEndpoint(node.endpoint, {
              defaultRole: role,
              allowSkipWhenNear: true,
              skipIfWithinBlocks: skipDistance,
              signal: ac.signal
            })
            const win = await deps.openChestWindow(bot, node.chest, {
              interactRadius: config.hopperOptions.interactRadius,
              maxOpenAttempts: options.maxOpenAttempts ?? 2,
              retryDelayMs: options.openRetryDelayMs ?? 400,
              signal: ac.signal
            })
            try {
              const live = deps.inspectContainerLive(win, { itemFilter: config.itemFilter, mcData })
              entry.ok = true
              entry.matchingCount = live.matchingCount
              entry.emptySlots = live.emptySlots
            } finally {
              await deps.closeWindowSafely(bot, { timeoutMs: 2000 }).catch(() => {})
            }
          } catch (err) {
            entry.error = err.code || err.message
          }
          outList.push(entry)
        }
      }

      await probeList(planner.sourceNodes, 'source', sourcesReport)
      await probeList(planner.targetNodes, 'target', targetsReport)

      const allOk = sourcesReport.every(r => r.ok) && targetsReport.every(r => r.ok)
      log('info', `試跑檢查完成：來源 ${sourcesReport.filter(r => r.ok).length}/${sourcesReport.length}、目標 ${targetsReport.filter(r => r.ok).length}/${targetsReport.length}`)
      return {
        ok: allOk,
        accountName: account.name,
        checkedAt: new Date(now()).toISOString(),
        sources: sourcesReport,
        targets: targetsReport
      }
    } finally {
      if (session) await session.disconnect({ windowCloseTimeoutMs: 800, quitTimeoutMs: 1000 }).catch(() => {})
      if (lock) lock.release()
    }
  }

  function pause () {
    if (!activeRunPromise) return getSnapshot()
    paused = true
    log('info', '已請求暫停任務')
    emitState({ status: 'paused' })
    return getSnapshot()
  }

  function resume () {
    if (!activeRunPromise) return getSnapshot()
    paused = false
    log('info', '已恢復任務執行')
    emitState({ status: 'running' })
    wakePauseWaiters()
    return getSnapshot()
  }

  function skipCurrentJob () {
    if (!activeRunPromise || !state.queue.active) return getSnapshot()
    skipRequested = true
    paused = false
    state.queue.skipRequested = true
    wakePauseWaiters()
    jobAbortController?.abort()
    log('info', `已請求跳過目前工作「${state.queue.currentJobName || ''}」，執行交接收尾後切換下一個`)
    emitState()
    return getSnapshot()
  }

  function setPauseAfterCurrent (enabled = true) {
    pauseAfterCurrent = Boolean(enabled)
    state.queue.pauseAfterCurrent = pauseAfterCurrent
    log('info', pauseAfterCurrent ? '已設定本工作完成後暫停佇列' : '已取消本工作完成後暫停')
    emitState()
    return getSnapshot()
  }

  async function stopAfterHandoff (options = {}) {
    if (!activeRunPromise) {
      emitState({ status: 'stopped', phase: 'idle' })
      return getSnapshot()
    }
    const pendingRun = activeRunPromise
    handoffBeforeStopRequested = true
    paused = false
    wakePauseWaiters()
    jobAbortController?.abort()
    emitState({ status: 'stopping', phase: 'handoff_leftover' })
    log('info', '已發送收尾後停止訊號，清空殘留物品後斷線...')
    const waitCapMs = Number.isSafeInteger(options.hardCapMs) && options.hardCapMs > 0 ? options.hardCapMs : 30000
    let capTimer = null
    try {
      await Promise.race([
        pendingRun,
        new Promise(resolve => { capTimer = setTimeout(resolve, waitCapMs) })
      ])
    } finally {
      if (capTimer !== null) clearTimeout(capTimer)
    }
    return getSnapshot()
  }

  async function safeStop (options = {}) {
    if (!activeRunPromise) {
      emitState({ status: 'stopped', phase: 'idle' })
      return getSnapshot()
    }
    const pendingRun = activeRunPromise
    stopRequested = true
    handoffBeforeStopRequested = false
    paused = false
    wakePauseWaiters()
    runAbortController?.abort()
    emitState({ status: 'stopping' })
    log('info', '已發送安全停止訊號，立即中斷作業並斷線中...')

    const hardCapMs = Number.isSafeInteger(options.hardCapMs) && options.hardCapMs > 0 ? options.hardCapMs : 2000
    let capTimer = null
    let timedOut = false
    try {
      await Promise.race([
        pendingRun,
        new Promise(resolve => {
          capTimer = setTimeout(() => {
            timedOut = true
            resolve()
          }, hardCapMs)
        })
      ])
    } finally {
      if (capTimer !== null) clearTimeout(capTimer)
    }

    if (timedOut && activeRunPromise) {
      if (activeSession) {
        await activeSession.disconnect?.({ windowCloseTimeoutMs: 500, quitTimeoutMs: 500 }).catch(() => {})
      }
      let extraTimer = null
      try {
        await Promise.race([
          pendingRun,
          new Promise(resolve => {
            extraTimer = setTimeout(resolve, 1000)
          })
        ])
      } finally {
        if (extraTimer !== null) clearTimeout(extraTimer)
      }
    }

    return getSnapshot()
  }

  function resetProgress () {
    if (activeRunPromise) {
      throw Object.assign(new Error('cannot_reset_while_running'), { code: 'cannot_reset_while_running' })
    }
    state.tripsCompleted = 0
    state.deliveredCount = 0
    state.carriedMainCount = 0
    state.carriedEnderCount = 0
    state.lastOutcome = null
    state.lastWarning = null
    state.lastError = null
    state.elapsedMs = 0
    state.metrics = { itemsPerHour: 0, avgTripSeconds: 0, etaSeconds: null, elapsedSeconds: 0 }
    persistState()
    log('info', '已重置搬運進度')
    emitState({ status: 'idle', phase: 'idle' })
    return getSnapshot()
  }

  return {
    on: (ev, fn) => emitter.on(ev, fn),
    off: (ev, fn) => emitter.off(ev, fn),
    start,
    startQueue,
    dryRun,
    pause,
    resume,
    skipCurrentJob,
    setPauseAfterCurrent,
    stopAfterHandoff,
    safeStop,
    resetProgress,
    getSnapshot,
    isRunning
  }
}

module.exports = {
  createDeliveryRunner
}
