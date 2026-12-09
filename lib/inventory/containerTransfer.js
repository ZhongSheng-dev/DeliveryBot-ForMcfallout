'use strict'

const { Vec3 } = require('vec3')
const { ensureWindowClosed } = require('../connection/shardTravel')
const { findDoubleChestHalves, flyToNearChest } = require('../connection/flightNavigator')
const { matchesItemFilter } = require('./itemFilter')

const CONTAINER_WINDOW_TYPES = [
  'generic',
  'chest',
  'dispenser',
  'ender_chest',
  'shulker_box',
  'hopper',
  'container',
  'dropper',
  'trapped_chest',
  'barrel',
  ...['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray', 'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'].map(c => `${c}_shulker_box`)
]

const transferError = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra })

async function cancellableSleep (ms, signal, sleepFn = null) {
  if (!(ms > 0) || signal?.aborted) return
  if (typeof sleepFn === 'function') {
    if (!signal) {
      await sleepFn(ms)
      return
    }
    let onAbort = null
    const abortPromise = new Promise(resolve => {
      onAbort = () => resolve()
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      await Promise.race([Promise.resolve(sleepFn(ms)), abortPromise])
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
    return
  }

  await new Promise(resolve => {
    let settled = false
    let timer = null
    const finish = () => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      signal?.removeEventListener?.('abort', finish)
      resolve()
    }
    timer = setTimeout(finish, ms)
    signal?.addEventListener?.('abort', finish, { once: true })
  })
}

function isContainerWindow (window) {
  const type = typeof window?.type === 'string' ? window.type : ''
  return CONTAINER_WINDOW_TYPES.some(t => type.startsWith(`minecraft:${t}`))
}

async function openSingleBlockWindow (bot, blockPos, { timeoutMs = 8000, signal } = {}) {
  if (signal?.aborted) {
    throw transferError('operation_aborted')
  }
  const block = typeof bot.blockAt === 'function' ? bot.blockAt(new Vec3(blockPos.x, blockPos.y, blockPos.z)) : null
  if (!block || block.name === 'air' || block.name === 'cave_air' || block.name === 'void_air') {
    throw transferError('chest_block_missing', { chestPos: blockPos })
  }

  return await new Promise((resolve, reject) => {
    let done = false
    let timer = null

    const onAbort = () => settle(transferError('operation_aborted'))

    const cleanup = () => {
      if (timer !== null) clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      bot.off?.('windowOpen', onWindowOpen)
      bot.off?.('end', onEnd)
      bot.off?.('kicked', onKicked)
      bot.off?.('forcedMove', onForcedMove)
    }

    const settle = (err, win) => {
      if (done) return
      done = true
      cleanup()
      if (err) reject(err)
      else resolve(win)
    }

    const startPos = bot.entity?.position ? { ...bot.entity.position } : null
    const onForcedMove = () => {
      const cur = bot.entity?.position
      if (startPos && cur) {
        const dx = cur.x - startPos.x
        const dy = cur.y - startPos.y
        const dz = cur.z - startPos.z
        if (dx * dx + dy * dy + dz * dz < 0.25) return
      }
      settle(transferError('forced_move'))
    }
    const onEnd = () => settle(transferError('connection_ended'))
    const onKicked = () => settle(transferError('kicked'))
    const onWindowOpen = window => {
      if (bot.currentWindow !== window || !isContainerWindow(window)) {
        settle(transferError('container_window_type_mismatch', { windowType: window?.type || null }))
        return
      }
      settle(null, window)
    }

    signal?.addEventListener?.('abort', onAbort, { once: true })
    if (signal?.aborted) {
      onAbort()
      return
    }

    bot.on?.('windowOpen', onWindowOpen)
    bot.on?.('end', onEnd)
    bot.on?.('kicked', onKicked)
    bot.on?.('forcedMove', onForcedMove)

    timer = setTimeout(() => settle(transferError('window_timeout')), timeoutMs)

    const activate = typeof bot.activateBlock === 'function'
      ? () => bot.activateBlock(block)
      : () => bot.openContainer?.(block)

    Promise.resolve()
      .then(() => activate())
      .catch(err => settle(err || transferError('container_open_failed')))
  })
}

async function openChestWindow (bot, chestPos, options = {}) {
  if (!bot) throw transferError('bot_unavailable')
  const signal = options.signal
  if (signal?.aborted) throw transferError('operation_aborted')
  await closeWindowSafely(bot, { timeoutMs: signal?.aborted ? 800 : undefined })
  if (signal?.aborted) throw transferError('operation_aborted')

  const interactRadius = options.interactRadius ?? 4.5
  const timeoutMs = options.timeoutMs ?? 8000
  const tryDoubleChestAdjacent = options.tryDoubleChestAdjacent !== false
  const navigator = options.navigator || { flyToNearChest }
  const maxOpenAttempts = Number.isSafeInteger(options.maxOpenAttempts) && options.maxOpenAttempts > 0 ? options.maxOpenAttempts : 3
  const retryDelayMs = Number.isSafeInteger(options.retryDelayMs) && options.retryDelayMs >= 0 ? options.retryDelayMs : 600
  const sleep = options.sleep

  await navigator.flyToNearChest(bot, chestPos, {
    interactRadius,
    signal,
    timeoutMs: options.flightTimeoutMs ?? 15000
  })

  if (signal?.aborted) throw transferError('operation_aborted')

  const halves = tryDoubleChestAdjacent
    ? findDoubleChestHalves(bot, chestPos)
    : [{ x: Math.floor(chestPos.x), y: Math.floor(chestPos.y), z: Math.floor(chestPos.z) }]

  let lastError = null
  for (let attempt = 1; attempt <= maxOpenAttempts; attempt++) {
    if (signal?.aborted) throw transferError('operation_aborted')
    for (const halfPos of halves) {
      if (signal?.aborted) throw transferError('operation_aborted')
      try {
        return await openSingleBlockWindow(bot, halfPos, { timeoutMs, signal })
      } catch (error) {
        lastError = error
        try { await closeWindowSafely(bot, { timeoutMs: signal?.aborted ? 800 : undefined }) } catch {}
        if (['connection_ended', 'kicked', 'forced_move', 'operation_aborted', 'flight_cancelled'].includes(error.code)) throw error
      }
    }
    if (attempt < maxOpenAttempts && retryDelayMs > 0) {
      await cancellableSleep(retryDelayMs * attempt, signal, sleep)
      if (signal?.aborted) throw transferError('operation_aborted')
    }
  }
  throw lastError || transferError('container_open_failed', { chestPos })
}

async function closeWindowSafely (bot, options = {}) {
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 4000
  const win = bot?.currentWindow
  if (win && win.selectedItem && typeof bot.clickWindow === 'function') {
    const { start, end } = getPlayerWindowRange(win)
    const slots = Array.isArray(win.slots) ? win.slots : []
    for (let i = start; i < Math.min(end, slots.length); i++) {
      if (!slots[i]) {
        try {
          await bot.clickWindow(i, 0, 0)
        } catch {}
        break
      }
    }
  }
  return ensureWindowClosed(bot, { timeoutMs })
}

function getContainerSlotRange (window) {
  const start = 0
  const end = Number.isSafeInteger(window?.inventoryStart) ? window.inventoryStart : 0
  return { start, end }
}

function getPlayerWindowRange (window) {
  const start = Number.isSafeInteger(window?.inventoryStart) ? window.inventoryStart : 27
  const end = Number.isSafeInteger(window?.inventoryEnd) ? window.inventoryEnd : start + 36
  return { start, end }
}

function toWindowReservedSet (window, reservedPlayerSlots = []) {
  const { start } = getPlayerWindowRange(window)
  const set = new Set()
  for (const pSlot of reservedPlayerSlots) {
    if (Number.isSafeInteger(pSlot) && pSlot >= 9 && pSlot <= 44) {
      set.add(start + (pSlot - 9))
    }
  }
  return set
}

function inspectContainerLive (window, { itemFilter, mcData = null } = {}) {
  const { start, end } = getContainerSlotRange(window)
  const slots = Array.isArray(window?.slots) ? window.slots : []
  const matchingSlots = []
  let matchingCount = 0
  let emptySlots = 0

  for (let i = start; i < Math.min(end, slots.length); i++) {
    const item = slots[i]
    if (!item) {
      emptySlots++
      continue
    }
    if (matchesItemFilter(item, itemFilter, { mcData })) {
      matchingSlots.push({ slot: i, name: item.name, count: item.count || 1 })
      matchingCount += item.count || 1
    }
  }

  return {
    totalSlots: Math.max(0, end - start),
    emptySlots,
    matchingSlots,
    matchingCount,
    isEmptyForFilter: matchingSlots.length === 0,
    isFull: emptySlots === 0
  }
}

function countMatchingInPlayerInventory (bot, itemFilter, { mcData = null, reservedSlots = [] } = {}) {
  const slots = Array.isArray(bot?.inventory?.slots) ? bot.inventory.slots : []
  const reserved = reservedSlots instanceof Set ? reservedSlots : new Set(reservedSlots)
  const matchingSlots = []
  let matchingItems = 0
  let freeSlots = 0
  let occupiedSlots = 0

  for (let slot = 9; slot <= 44; slot++) {
    if (reserved.has(slot)) continue
    const item = slots[slot]
    if (!item) {
      freeSlots++
      continue
    }
    occupiedSlots++
    if (matchesItemFilter(item, itemFilter, { mcData, reservedSlots: reserved, slotIndex: slot })) {
      matchingSlots.push({ slot, name: item.name, count: item.count || 1 })
      matchingItems += item.count || 1
    }
  }

  return {
    matchingItems,
    matchingSlots,
    freeSlots,
    occupiedSlots
  }
}

function sumMatchingInWindowPlayerSection (window, itemFilter, { mcData, reservedWindowSlots }) {
  const { start, end } = getPlayerWindowRange(window)
  const slots = Array.isArray(window?.slots) ? window.slots : []
  let total = 0
  for (let i = start; i < Math.min(end, slots.length); i++) {
    if (reservedWindowSlots.has(i)) continue
    const item = slots[i]
    if (item && matchesItemFilter(item, itemFilter, { mcData, reservedSlots: reservedWindowSlots, slotIndex: i })) {
      total += item.count || 1
    }
  }
  return total
}

function findReceivablePlayerWindowSlot (window, item, reservedWindowSlots) {
  const { start, end } = getPlayerWindowRange(window)
  const slots = window.slots || []
  const stackSize = item.stackSize || 64
  if (stackSize > 1) {
    for (let i = start; i < Math.min(end, slots.length); i++) {
      if (reservedWindowSlots.has(i)) continue
      const existing = slots[i]
      if (existing && existing.name === item.name && (existing.count || 1) < stackSize) {
        return { slot: i, capacity: stackSize - (existing.count || 1) }
      }
    }
  }
  for (let i = start; i < Math.min(end, slots.length); i++) {
    if (reservedWindowSlots.has(i)) continue
    if (!slots[i]) return { slot: i, capacity: stackSize }
  }
  return null
}

function findReceivableContainerWindowSlot (window, item) {
  const { start, end } = getContainerSlotRange(window)
  const slots = window.slots || []
  const stackSize = item.stackSize || 64
  if (stackSize > 1) {
    for (let i = start; i < Math.min(end, slots.length); i++) {
      const existing = slots[i]
      if (existing && existing.name === item.name && (existing.count || 1) < stackSize) {
        return { slot: i, capacity: stackSize - (existing.count || 1) }
      }
    }
  }
  for (let i = start; i < Math.min(end, slots.length); i++) {
    if (!slots[i]) return { slot: i, capacity: stackSize }
  }
  return null
}

function createVirtualSlots (window, start, end, excludedSet = null) {
  const slots = window.slots || []
  const out = []
  for (let i = start; i < Math.min(end, slots.length); i++) {
    if (excludedSet && excludedSet.has(i)) continue
    const item = slots[i]
    out.push(item ? { name: item.name, count: item.count || 1, stackSize: item.stackSize || 64 } : null)
  }
  return out
}

function reserveVirtualCapacity (virtualSlots, item, qty) {
  const stackSize = item.stackSize || 64
  let totalCap = 0
  for (const s of virtualSlots) {
    if (!s) totalCap += stackSize
    else if (stackSize > 1 && s.name === item.name && s.count < stackSize) totalCap += stackSize - s.count
  }
  if (totalCap < qty) return false

  let left = qty
  if (stackSize > 1) {
    for (const s of virtualSlots) {
      if (left <= 0) break
      if (s && s.name === item.name && s.count < stackSize) {
        const add = Math.min(left, stackSize - s.count)
        s.count += add
        left -= add
      }
    }
  }
  for (let i = 0; i < virtualSlots.length && left > 0; i++) {
    if (!virtualSlots[i]) {
      const add = Math.min(left, stackSize)
      virtualSlots[i] = { name: item.name, count: add, stackSize }
      left -= add
    }
  }
  return left === 0
}

async function waitForBurstSettle (bot, window, { settleWaitMs, resyncQuietMs, sleep, signal }) {
  let resyncCount = 0
  if (signal?.aborted || (settleWaitMs <= 0 && resyncQuietMs <= 0)) return { resyncCount }
  const onResync = pkt => {
    if (!pkt || pkt.windowId === window.id) resyncCount++
  }
  bot._client?.on?.('window_items', onResync)
  try {
    if (settleWaitMs > 0 && !signal?.aborted) await cancellableSleep(settleWaitMs, signal, sleep)
    if (resyncCount > 0 && resyncQuietMs > 0 && !signal?.aborted) await cancellableSleep(resyncQuietMs, signal, sleep)
  } finally {
    bot._client?.off?.('window_items', onResync)
  }
  return { resyncCount }
}

async function moveSlotItems (bot, sourceSlot, targetSlot, wantCount, { clickDelayMs = 140, sleep } = {}) {
  if (typeof bot.clickWindow !== 'function') throw transferError('click_window_unavailable')
  const sourceItem = bot.currentWindow?.slots?.[sourceSlot]
  if (!sourceItem) return 0
  const available = sourceItem.count || 1
  const moveQty = Math.min(available, wantCount)
  if (moveQty <= 0) return 0

  const pause = async () => {
    if (clickDelayMs > 0 && sleep) await sleep(clickDelayMs)
  }

  if (moveQty === available) {
    await bot.clickWindow(sourceSlot, 0, 0)
    await pause()
    await bot.clickWindow(targetSlot, 0, 0)
    if (bot.currentWindow?.selectedItem) {
      await pause()
      await bot.clickWindow(sourceSlot, 0, 0)
    }
    return moveQty
  }

  // Partial transfer: pick up stack, place moveQty right-clicks into target, return remainder
  await bot.clickWindow(sourceSlot, 0, 0)
  await pause()
  for (let i = 0; i < moveQty; i++) {
    await bot.clickWindow(targetSlot, 1, 0)
    await pause()
  }
  if (bot.currentWindow?.selectedItem) {
    await bot.clickWindow(sourceSlot, 0, 0)
  }
  return moveQty
}

async function withdrawFromContainer (bot, window, options = {}) {
  if (!bot || !window) throw transferError('window_unavailable')
  const itemFilter = options.itemFilter || { mode: 'filled_shulker_box', shulkerRule: 'non_empty', customItemIds: [] }
  const maxItems = Number.isSafeInteger(options.maxItems) && options.maxItems >= 0 ? options.maxItems : Infinity
  const mcData = options.mcData || null
  const noThrottle = options.clickDelayMs === 0
  let currentGapMs = Number.isSafeInteger(options.burstClickGapMs) && options.burstClickGapMs >= 0
    ? options.burstClickGapMs
    : (noThrottle ? 0 : 25)
  const settleWaitMs = Number.isSafeInteger(options.postSettleMs) && options.postSettleMs >= 0
    ? options.postSettleMs
    : (noThrottle ? 0 : 250)
  const resyncQuietMs = Number.isSafeInteger(options.resyncExtraMs) && options.resyncExtraMs >= 0
    ? options.resyncExtraMs
    : (noThrottle ? 0 : 150)
  let currentBurstSize = Number.isSafeInteger(options.burstSize) && options.burstSize > 0 ? options.burstSize : 27
  const maxPasses = Number.isSafeInteger(options.maxPasses) && options.maxPasses > 0 ? options.maxPasses : 8
  const maxNoProgressPasses = Number.isSafeInteger(options.maxNoProgressPasses) && options.maxNoProgressPasses > 0 ? options.maxNoProgressPasses : 3
  const sleep = options.sleep
  const signal = options.signal
  const isAborted = () => Boolean(signal?.aborted || options.isAborted?.())
  const reservedWindowSlots = toWindowReservedSet(window, options.reservedPlayerSlots || [])

  const startPlayerMatching = sumMatchingInWindowPlayerSection(window, itemFilter, { mcData, reservedWindowSlots })
  const netTransferred = () => Math.max(0, sumMatchingInWindowPlayerSection(window, itemFilter, { mcData, reservedWindowSlots }) - startPlayerMatching)

  let noSpace = false
  let containerEmpty = false
  let passesUsed = 0
  let noProgressPasses = 0

  for (let pass = 0; pass < maxPasses && netTransferred() < maxItems && !isAborted(); pass++) {
    if (bot.currentWindow !== window) break
    const { start: cStart, end: cEnd } = getContainerSlotRange(window)
    const { start: pStart, end: pEnd } = getPlayerWindowRange(window)
    const slots = window.slots || []

    const matchingCandidates = []
    for (let i = cStart; i < Math.min(cEnd, slots.length); i++) {
      const candidate = slots[i]
      if (candidate && matchesItemFilter(candidate, itemFilter, { mcData })) {
        matchingCandidates.push({ slot: i, item: candidate })
      }
    }

    if (matchingCandidates.length === 0) {
      containerEmpty = true
      break
    }

    const firstCandidate = matchingCandidates[0]
    const firstDest = findReceivablePlayerWindowSlot(window, firstCandidate.item, reservedWindowSlots)
    if (!firstDest) {
      noSpace = true
      break
    }

    const beforePassNet = netTransferred()
    const remainingNeed = maxItems === Infinity ? Infinity : (maxItems - beforePassNet)
    if (remainingNeed <= 0) break

    const firstAvailable = firstCandidate.item.count || 1
    // Partial stack or ender_chest collision uses safe single-slot moveSlotItems
    if (firstAvailable > remainingNeed || firstCandidate.item.name === 'ender_chest') {
      passesUsed++
      const wantQty = Math.min(firstAvailable, firstDest.capacity, remainingNeed)
      await moveSlotItems(bot, firstCandidate.slot, firstDest.slot, wantQty, {
        clickDelayMs: noThrottle ? 0 : Math.max(currentGapMs, 80),
        sleep: ms => cancellableSleep(ms, signal, sleep)
      })
      if (isAborted()) break
      await waitForBurstSettle(bot, window, { settleWaitMs, resyncQuietMs, sleep, signal })
      const gained = netTransferred() - beforePassNet
      if (gained > 0) noProgressPasses = 0
      else if (++noProgressPasses >= maxNoProgressPasses) break
      continue
    }

    // Build Burst Queue up to currentBurstSize within remainingNeed & virtual player capacity
    const virtualPlayer = createVirtualSlots(window, pStart, pEnd, reservedWindowSlots)
    const burstQueue = []
    let queuedQty = 0
    for (const cand of matchingCandidates) {
      if (burstQueue.length >= currentBurstSize) break
      if (cand.item.name === 'ender_chest') continue
      const avail = cand.item.count || 1
      if (queuedQty + avail > remainingNeed) continue
      if (!reserveVirtualCapacity(virtualPlayer, cand.item, avail)) continue
      burstQueue.push({ slot: cand.slot, qty: avail })
      queuedQty += avail
    }

    if (burstQueue.length === 0) {
      noSpace = true
      break
    }

    passesUsed++
    for (let idx = 0; idx < burstQueue.length; idx++) {
      if (bot.currentWindow !== window || isAborted()) break
      if (idx > 0 && currentGapMs > 0) {
        await cancellableSleep(currentGapMs, signal, sleep)
        if (bot.currentWindow !== window || isAborted()) break
      }
      await bot.clickWindow(burstQueue[idx].slot, 0, 1)
    }

    if (isAborted()) break
    const { resyncCount } = await waitForBurstSettle(bot, window, { settleWaitMs, resyncQuietMs, sleep, signal })
    const passGained = netTransferred() - beforePassNet
    if (resyncCount > 0 || passGained < queuedQty) {
      currentGapMs = Math.min(140, Math.max(55, (currentGapMs || 25) * 2))
      currentBurstSize = Math.max(6, Math.floor(currentBurstSize / 2))
    }

    if (passGained > 0) {
      noProgressPasses = 0
    } else {
      noProgressPasses++
      if (noProgressPasses >= maxNoProgressPasses) break
    }
  }

  return {
    transferred: netTransferred(),
    noSpace,
    containerEmpty,
    passesUsed
  }
}

async function depositToContainer (bot, window, options = {}) {
  if (!bot || !window) throw transferError('window_unavailable')
  const itemFilter = options.itemFilter || { mode: 'filled_shulker_box', shulkerRule: 'non_empty', customItemIds: [] }
  const maxItems = Number.isSafeInteger(options.maxItems) && options.maxItems >= 0 ? options.maxItems : Infinity
  const mcData = options.mcData || null
  const noThrottle = options.clickDelayMs === 0
  let currentGapMs = Number.isSafeInteger(options.burstClickGapMs) && options.burstClickGapMs >= 0
    ? options.burstClickGapMs
    : (noThrottle ? 0 : 25)
  const settleWaitMs = Number.isSafeInteger(options.postSettleMs) && options.postSettleMs >= 0
    ? options.postSettleMs
    : (noThrottle ? 0 : 250)
  const resyncQuietMs = Number.isSafeInteger(options.resyncExtraMs) && options.resyncExtraMs >= 0
    ? options.resyncExtraMs
    : (noThrottle ? 0 : 150)
  let currentBurstSize = Number.isSafeInteger(options.burstSize) && options.burstSize > 0 ? options.burstSize : 27
  const maxPasses = Number.isSafeInteger(options.maxPasses) && options.maxPasses > 0 ? options.maxPasses : 8
  const maxNoProgressPasses = Number.isSafeInteger(options.maxNoProgressPasses) && options.maxNoProgressPasses > 0 ? options.maxNoProgressPasses : 3
  const sleep = options.sleep
  const signal = options.signal
  const isAborted = () => Boolean(signal?.aborted || options.isAborted?.())
  const routeFilter = typeof options.routeFilter === 'function' ? options.routeFilter : null
  const reservedWindowSlots = toWindowReservedSet(window, options.reservedPlayerSlots || [])

  const startPlayerMatching = sumMatchingInWindowPlayerSection(window, itemFilter, { mcData, reservedWindowSlots })
  const netTransferred = () => Math.max(0, startPlayerMatching - sumMatchingInWindowPlayerSection(window, itemFilter, { mcData, reservedWindowSlots }))

  let containerFull = false
  let passesUsed = 0
  let noProgressPasses = 0

  for (let pass = 0; pass < maxPasses && netTransferred() < maxItems && !isAborted(); pass++) {
    if (bot.currentWindow !== window) break
    const { start: cStart, end: cEnd } = getContainerSlotRange(window)
    const { start: pStart, end: pEnd } = getPlayerWindowRange(window)
    const slots = window.slots || []

    const matchingCandidates = []
    for (let i = pStart; i < Math.min(pEnd, slots.length); i++) {
      if (reservedWindowSlots.has(i)) continue
      const candidate = slots[i]
      if (!candidate) continue
      if (!matchesItemFilter(candidate, itemFilter, { mcData, reservedSlots: reservedWindowSlots, slotIndex: i })) continue
      if (routeFilter && !routeFilter(candidate)) continue
      matchingCandidates.push({ slot: i, item: candidate })
    }

    if (matchingCandidates.length === 0) break

    const firstCandidate = matchingCandidates[0]
    const firstDest = findReceivableContainerWindowSlot(window, firstCandidate.item)
    if (!firstDest) {
      containerFull = true
      break
    }

    const beforePassNet = netTransferred()
    const remainingNeed = maxItems === Infinity ? Infinity : (maxItems - beforePassNet)
    if (remainingNeed <= 0) break

    const firstAvailable = firstCandidate.item.count || 1
    if (firstAvailable > remainingNeed) {
      passesUsed++
      const wantQty = Math.min(firstAvailable, firstDest.capacity, remainingNeed)
      await moveSlotItems(bot, firstCandidate.slot, firstDest.slot, wantQty, {
        clickDelayMs: noThrottle ? 0 : Math.max(currentGapMs, 80),
        sleep: ms => cancellableSleep(ms, signal, sleep)
      })
      if (isAborted()) break
      await waitForBurstSettle(bot, window, { settleWaitMs, resyncQuietMs, sleep, signal })
      const gained = netTransferred() - beforePassNet
      if (gained > 0) noProgressPasses = 0
      else if (++noProgressPasses >= maxNoProgressPasses) break
      continue
    }

    const virtualContainer = createVirtualSlots(window, cStart, cEnd)
    const burstQueue = []
    let queuedQty = 0
    for (const cand of matchingCandidates) {
      if (burstQueue.length >= currentBurstSize) break
      const avail = cand.item.count || 1
      if (queuedQty + avail > remainingNeed) continue
      if (!reserveVirtualCapacity(virtualContainer, cand.item, avail)) continue
      burstQueue.push({ slot: cand.slot, qty: avail })
      queuedQty += avail
    }

    if (burstQueue.length === 0) {
      containerFull = true
      break
    }

    passesUsed++
    for (let idx = 0; idx < burstQueue.length; idx++) {
      if (bot.currentWindow !== window || isAborted()) break
      if (idx > 0 && currentGapMs > 0) {
        await cancellableSleep(currentGapMs, signal, sleep)
        if (bot.currentWindow !== window || isAborted()) break
      }
      await bot.clickWindow(burstQueue[idx].slot, 0, 1)
    }

    if (isAborted()) break
    const { resyncCount } = await waitForBurstSettle(bot, window, { settleWaitMs, resyncQuietMs, sleep, signal })
    const passGained = netTransferred() - beforePassNet
    if (resyncCount > 0 || passGained < queuedQty) {
      currentGapMs = Math.min(140, Math.max(55, (currentGapMs || 25) * 2))
      currentBurstSize = Math.max(6, Math.floor(currentBurstSize / 2))
    }

    if (passGained > 0) {
      noProgressPasses = 0
    } else {
      noProgressPasses++
      if (noProgressPasses >= maxNoProgressPasses) break
    }
  }

  const playerRemainingMatching = sumMatchingInWindowPlayerSection(window, itemFilter, { mcData, reservedWindowSlots })
  return {
    transferred: netTransferred(),
    containerFull,
    playerRemainingMatching,
    passesUsed
  }
}

module.exports = {
  CONTAINER_WINDOW_TYPES,
  transferError,
  cancellableSleep,
  isContainerWindow,
  openChestWindow,
  closeWindowSafely,
  inspectContainerLive,
  countMatchingInPlayerInventory,
  withdrawFromContainer,
  depositToContainer
}
