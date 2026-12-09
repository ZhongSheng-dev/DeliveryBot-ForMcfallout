'use strict'

const { ensureWindowClosed } = require('../connection/shardTravel')
const { isBotAirborne, ensureFlightCapability } = require('../connection/flightNavigator')
const {
  AIRBORNE_STRATEGIES,
  DEFAULT_STRATEGIES,
  ALL_STRATEGIES,
  toNotchianYaw,
  toNotchianPitch,
  findEnderChestSlot,
  equipEnderChest,
  summarizeWindow,
  findSafeNearbySolidBlock,
  findNearestClickableBlock,
  lookAtBlock,
  lookUpToSky,
  selectEnderStrategies,
  holdSneakLoop,
  probeEnderChestOpen
} = require('./enderChestProbe')
const {
  cancellableSleep,
  withdrawFromContainer,
  depositToContainer
} = require('./containerTransfer')

// Verified live on McFallout 1.21.11: looking up into air + holding sneak across
// tick_end + arm_animation opens the 27-slot Ender Chest window immediately.
const DEFAULT_ENDER_STRATEGY_ORDER = Object.freeze([
  ...DEFAULT_STRATEGIES
])

function locateReservedEnderChest (bot) {
  return findEnderChestSlot(bot)
}

async function openEnderChestWindow (bot, options = {}) {
  if (!bot) return { ok: false, window: null, strategy: null, reservedSlot: null, reason: 'bot_unavailable' }

  const signal = options.signal
  if (signal?.aborted) {
    return { ok: false, window: null, strategy: null, reservedSlot: null, reason: 'operation_aborted' }
  }

  const rawSleep = options.sleep
  const sleep = ms => cancellableSleep(ms, signal, rawSleep)
  const now = options.now || (() => Date.now())
  await ensureWindowClosed(bot, { timeoutMs: signal?.aborted ? 800 : 3000, now, sleep })
  if (signal?.aborted) {
    return { ok: false, window: null, strategy: null, reservedSlot: null, reason: 'operation_aborted' }
  }

  const found = locateReservedEnderChest(bot)
  if (!found) {
    return { ok: false, window: null, strategy: null, reservedSlot: null, reason: 'ender_chest_not_in_inventory' }
  }

  const airborne = isBotAirborne(bot)
  if (airborne) {
    await ensureFlightCapability(bot, {
      engageFlight: true,
      signal,
      now,
      sleep,
      log: options.log
    }).catch(() => {})
    if (signal?.aborted) {
      return { ok: false, window: null, strategy: null, reservedSlot: null, reason: 'operation_aborted' }
    }
  }

  const heldSlot = await equipEnderChest(bot, found, { sleep, equipDelayMs: options.equipDelayMs })
  if (signal?.aborted) {
    return { ok: false, window: null, strategy: null, reservedSlot: heldSlot, reason: 'operation_aborted' }
  }

  const strategies = selectEnderStrategies(bot, {
    preferredStrategy: options.preferredStrategy,
    strategies: options.strategies,
    allowBlockClick: options.allowBlockClick
  })

  const waitMs = Number.isSafeInteger(options.waitMs) && options.waitMs > 0 ? options.waitMs : 1800
  const postCloseSettleMs = Number.isSafeInteger(options.postCloseSettleMs) && options.postCloseSettleMs >= 0
    ? options.postCloseSettleMs
    : (waitMs >= 500 ? 150 : 0)
  if (postCloseSettleMs > 0) await sleep(postCloseSettleMs)
  if (signal?.aborted) {
    return { ok: false, window: null, strategy: null, reservedSlot: heldSlot, reason: 'operation_aborted' }
  }

  const sneakDelayMs = Number.isSafeInteger(options.sneakDelayMs) && options.sneakDelayMs >= 0 ? options.sneakDelayMs : 350
  const lookDelayMs = Number.isSafeInteger(options.lookDelayMs) && options.lookDelayMs >= 0 ? options.lookDelayMs : 150
  const tickIntervalMs = Number.isSafeInteger(options.tickIntervalMs) && options.tickIntervalMs >= 0 ? options.tickIntervalMs : 50

  const triedStrategies = []
  const chatHints = []
  const captureMsg = message => {
    try {
      const txt = message?.toString?.().slice(0, 160).replace(/§[0-9a-fk-or]/gi, '').trim()
      if (txt && chatHints.length < 3) chatHints.push(txt)
    } catch {}
  }
  bot.on?.('actionBar', captureMsg)

  try {
    for (const strategy of strategies) {
      if (signal?.aborted) {
        return { ok: false, window: null, strategy: null, reservedSlot: heldSlot, reason: 'operation_aborted' }
      }
      if (bot.heldItem?.name !== 'ender_chest') {
        const refound = locateReservedEnderChest(bot)
        if (refound) {
          await equipEnderChest(bot, refound, { sleep, equipDelayMs: options.equipDelayMs }).catch(() => {})
        }
      }
      triedStrategies.push(strategy)
      const single = await triggerSingleOpen(bot, strategy, {
        waitMs,
        sneakDelayMs,
        lookDelayMs,
        tickIntervalMs,
        abilitiesState: options.abilitiesState || bot._abilitiesState || null,
        sleep,
        now,
        signal
      })
      if (signal?.aborted) {
        await ensureWindowClosed(bot, { timeoutMs: 800, now }).catch(() => {})
        return { ok: false, window: null, strategy: null, reservedSlot: heldSlot, reason: 'operation_aborted' }
      }
      if (single.opened && single.window) {
        const summary = summarizeWindow(single.window)
        if (summary?.inventoryStart === 27) {
          return {
            ok: true,
            window: single.window,
            strategy,
            reservedSlot: heldSlot,
            reason: 'opened'
          }
        }
        await ensureWindowClosed(bot, { timeoutMs: 2000, now, sleep }).catch(() => {})
      }
    }
  } finally {
    bot.off?.('actionBar', captureMsg)
  }

  const abilities = options.abilitiesState || bot._abilitiesState || null
  const flightInfo = abilities?.observed
    ? ` allowFlying=${Boolean(abilities.allowFlying)} isFlying=${Boolean(abilities.isFlying)}`
    : ''
  const detail = `held=${bot.heldItem?.name || 'none'} airborne=${airborne} onGround=${Boolean(bot.entity?.onGround)}${flightInfo} tried=${triedStrategies.length}${chatHints.length ? ` hint=${chatHints.join(' / ')}` : ''}`
  return {
    ok: false,
    window: null,
    strategy: null,
    reservedSlot: heldSlot,
    reason: signal?.aborted ? 'operation_aborted' : 'ender_chest_open_failed',
    detail
  }
}

async function triggerSingleOpen (bot, strategy, { waitMs, sneakDelayMs, lookDelayMs, tickIntervalMs, abilitiesState, sleep, now, signal }) {
  if (signal?.aborted) return { opened: false, window: null }
  let openedWindow = null
  let sneakHold = null
  let restoreLook = null
  let sentPlayerInput = false
  const onOpen = win => {
    if (!openedWindow) openedWindow = win
  }
  bot.on?.('windowOpen', onOpen)
  try {
    const isAirborneDescend = strategy.startsWith('airborne_shift_descend_')
    const isLookUp = strategy.startsWith('look_up_')
    const baseStrategy = isLookUp ? strategy.slice('look_up_'.length) : strategy
    const isHold = baseStrategy.startsWith('hold_sneak_')
    const isUnfly = baseStrategy.includes('_unfly_')

    if (isAirborneDescend) {
      if (strategy === 'airborne_shift_descend_left_click_air') {
        restoreLook = await lookUpToSky(bot, { sleep, delayMs: lookDelayMs, preferOpenAir: true })
        if (signal?.aborted) return { opened: false, window: null }
        sneakHold = holdSneakLoop(bot, { descend: true, unfly: false, abilitiesState, tickIntervalMs })
        if (sneakDelayMs > 0) await sleep(sneakDelayMs)
        if (signal?.aborted) return { opened: false, window: null }
        bot._client?.write?.('arm_animation', { hand: 0 })
        try { bot._client?.write?.('tick_end', {}) } catch {}
      } else if (strategy === 'airborne_shift_descend_left_click_block' || strategy === 'airborne_shift_descend_left_click_any_block') {
        const target = strategy === 'airborne_shift_descend_left_click_any_block'
          ? findNearestClickableBlock(bot)
          : findSafeNearbySolidBlock(bot)
        if (!target) return { opened: false, window: null }
        restoreLook = await lookAtBlock(bot, target, { sleep, delayMs: lookDelayMs })
        if (signal?.aborted) return { opened: false, window: null }
        sneakHold = holdSneakLoop(bot, { descend: true, unfly: false, abilitiesState, tickIntervalMs })
        if (sneakDelayMs > 0) await sleep(sneakDelayMs)
        if (signal?.aborted) return { opened: false, window: null }
        const seq = typeof bot._nextSequence === 'function' ? bot._nextSequence() : 1
        bot._client?.write?.('block_dig', { status: 0, location: target.location, face: target.face, sequence: seq })
        bot._client?.write?.('arm_animation', { hand: 0 })
        try { bot._client?.write?.('tick_end', {}) } catch {}
        await sleep(Math.min(100, waitMs))
        if (!openedWindow) {
          bot._client?.write?.('block_dig', { status: 1, location: target.location, face: target.face, sequence: 0 })
        }
      } else {
        return { opened: false, window: null }
      }
    } else if (isHold) {
      if (isLookUp) {
        restoreLook = await lookUpToSky(bot, { sleep, delayMs: lookDelayMs, preferOpenAir: true })
        if (signal?.aborted) return { opened: false, window: null }
      }

      if (baseStrategy.endsWith('_left_click_any_block') || baseStrategy.endsWith('_left_click_block')) {
        const target = baseStrategy.endsWith('_left_click_any_block')
          ? findNearestClickableBlock(bot)
          : findSafeNearbySolidBlock(bot)
        if (!target) return { opened: false, window: null }
        if (!restoreLook) {
          restoreLook = await lookAtBlock(bot, target, { sleep, delayMs: lookDelayMs })
          if (signal?.aborted) return { opened: false, window: null }
        }
        sneakHold = holdSneakLoop(bot, { unfly: isUnfly, abilitiesState, tickIntervalMs })
        if (sneakDelayMs > 0) await sleep(sneakDelayMs)
        if (signal?.aborted) return { opened: false, window: null }
        const seq = typeof bot._nextSequence === 'function' ? bot._nextSequence() : 1
        bot._client?.write?.('block_dig', { status: 0, location: target.location, face: target.face, sequence: seq })
        bot._client?.write?.('arm_animation', { hand: 0 })
        try { bot._client?.write?.('tick_end', {}) } catch {}
        await sleep(Math.min(100, waitMs))
        if (!openedWindow) {
          bot._client?.write?.('block_dig', { status: 1, location: target.location, face: target.face, sequence: 0 })
        }
      } else {
        sneakHold = holdSneakLoop(bot, { unfly: isUnfly, abilitiesState, tickIntervalMs })
        if (sneakDelayMs > 0) await sleep(sneakDelayMs)
        if (signal?.aborted) return { opened: false, window: null }

        if (baseStrategy.endsWith('_arm_animation')) {
          bot._client?.write?.('arm_animation', { hand: 0 })
          try { bot._client?.write?.('tick_end', {}) } catch {}
        } else if (baseStrategy.endsWith('_use_item')) {
          bot._client?.write?.('use_item', {
            hand: 0,
            sequence: typeof bot._nextSequence === 'function' ? bot._nextSequence() : 1,
            rotation: {
              x: toNotchianYaw(bot.entity?.yaw),
              y: toNotchianPitch(bot.entity?.pitch)
            }
          })
          try { bot._client?.write?.('tick_end', {}) } catch {}
        } else {
          return { opened: false, window: null }
        }
      }
    } else if (strategy === 'sneak_arm_animation') {
      bot.setControlState?.('sneak', true)
      if (sneakDelayMs > 0) await sleep(sneakDelayMs)
      if (signal?.aborted) return { opened: false, window: null }
      bot._client?.write?.('arm_animation', { hand: 0 })
    } else if (strategy === 'sneak_player_input_arm_animation') {
      sentPlayerInput = true
      bot._client?.write?.('player_input', { inputs: { shift: true } })
      if (sneakDelayMs > 0) await sleep(sneakDelayMs)
      if (signal?.aborted) return { opened: false, window: null }
      bot._client?.write?.('arm_animation', { hand: 0 })
    } else if (strategy === 'sneak_use_item') {
      bot.setControlState?.('sneak', true)
      if (sneakDelayMs > 0) await sleep(sneakDelayMs)
      if (signal?.aborted) return { opened: false, window: null }
      bot._client?.write?.('use_item', {
        hand: 0,
        sequence: typeof bot._nextSequence === 'function' ? bot._nextSequence() : 1,
        rotation: {
          x: toNotchianYaw(bot.entity?.yaw),
          y: toNotchianPitch(bot.entity?.pitch)
        }
      })
    } else if (strategy === 'sneak_left_click_block') {
      const target = findSafeNearbySolidBlock(bot)
      if (!target) return { opened: false, window: null }
      bot.setControlState?.('sneak', true)
      if (sneakDelayMs > 0) await sleep(sneakDelayMs)
      if (signal?.aborted) return { opened: false, window: null }
      const seq = typeof bot._nextSequence === 'function' ? bot._nextSequence() : 1
      bot._client?.write?.('block_dig', { status: 0, location: target.location, face: target.face, sequence: seq })
      bot._client?.write?.('arm_animation', { hand: 0 })
      await sleep(Math.min(100, waitMs))
      if (!openedWindow) {
        bot._client?.write?.('block_dig', { status: 1, location: target.location, face: target.face, sequence: 0 })
      }
    } else {
      return { opened: false, window: null }
    }

    const deadline = now() + waitMs
    while (!openedWindow && now() < deadline && !signal?.aborted) {
      await sleep(Math.min(25, Math.max(1, deadline - now())))
    }
    return { opened: Boolean(openedWindow), window: openedWindow }
  } finally {
    bot.off?.('windowOpen', onOpen)
    if (sneakHold) {
      sneakHold.release()
    } else {
      try { bot.setControlState?.('sneak', false) } catch {}
      if (sentPlayerInput) {
        try { bot._client?.write?.('player_input', { inputs: { shift: false } }) } catch {}
      }
    }
    if (restoreLook) restoreLook()
  }
}

function scanEnderSlots (window, itemFilter, mcData) {
  const slots = Array.isArray(window?.slots) ? window.slots : []
  const { matchesItemFilter } = require('./itemFilter')
  let matchingCount = 0
  let emptySlots = 0
  for (let i = 0; i < Math.min(27, slots.length); i++) {
    const item = slots[i]
    if (!item) {
      emptySlots++
    } else if (matchesItemFilter(item, itemFilter, { mcData })) {
      matchingCount += item.count || 1
    }
  }
  return { matchingCount, emptySlots }
}

async function stashToEnderChest (bot, options = {}) {
  const openRes = await openEnderChestWindow(bot, options)
  if (!openRes.ok) {
    return {
      ok: false,
      stashed: 0,
      enderFull: false,
      enderMatchingCount: 0,
      enderEmptySlots: 0,
      strategy: null,
      reason: openRes.reason,
      detail: openRes.detail || null
    }
  }

  try {
    const reserved = new Set([openRes.reservedSlot, ...(options.reservedPlayerSlots || [])])
    const res = await depositToContainer(bot, openRes.window, {
      itemFilter: options.itemFilter,
      maxItems: options.maxItems,
      reservedPlayerSlots: [...reserved],
      mcData: options.mcData,
      clickDelayMs: options.clickDelayMs,
      resyncExtraMs: options.resyncExtraMs,
      postSettleMs: options.postSettleMs,
      isAborted: options.isAborted,
      signal: options.signal,
      sleep: options.sleep
    })
    const live = scanEnderSlots(openRes.window, options.itemFilter, options.mcData)
    return {
      ok: true,
      stashed: res.transferred,
      enderFull: res.containerFull || live.emptySlots === 0,
      enderMatchingCount: live.matchingCount,
      enderEmptySlots: live.emptySlots,
      strategy: openRes.strategy,
      reservedSlot: openRes.reservedSlot,
      reason: 'ok'
    }
  } finally {
    await ensureWindowClosed(bot, { timeoutMs: options.signal?.aborted ? 800 : 3000 }).catch(() => {})
  }
}

async function retrieveFromEnderChest (bot, options = {}) {
  const openRes = await openEnderChestWindow(bot, options)
  if (!openRes.ok) {
    return {
      ok: false,
      retrieved: 0,
      enderRemainingMatching: 0,
      enderEmptySlots: 0,
      playerFull: false,
      strategy: null,
      reason: openRes.reason,
      detail: openRes.detail || null
    }
  }

  try {
    const reserved = new Set([openRes.reservedSlot, ...(options.reservedPlayerSlots || [])])
    const res = await withdrawFromContainer(bot, openRes.window, {
      itemFilter: options.itemFilter,
      maxItems: options.maxItems,
      reservedPlayerSlots: [...reserved],
      mcData: options.mcData,
      clickDelayMs: options.clickDelayMs,
      resyncExtraMs: options.resyncExtraMs,
      postSettleMs: options.postSettleMs,
      isAborted: options.isAborted,
      signal: options.signal,
      sleep: options.sleep
    })

    const live = scanEnderSlots(openRes.window, options.itemFilter, options.mcData)

    return {
      ok: true,
      retrieved: res.transferred,
      enderRemainingMatching: live.matchingCount,
      enderEmptySlots: live.emptySlots,
      playerFull: res.noSpace,
      strategy: openRes.strategy,
      reservedSlot: openRes.reservedSlot,
      reason: 'ok'
    }
  } finally {
    await ensureWindowClosed(bot, { timeoutMs: options.signal?.aborted ? 800 : 3000 }).catch(() => {})
  }
}

module.exports = {
  AIRBORNE_STRATEGIES,
  DEFAULT_ENDER_STRATEGY_ORDER,
  locateReservedEnderChest,
  openEnderChestWindow,
  stashToEnderChest,
  retrieveFromEnderChest,
  probeEnderChestOpen
}
