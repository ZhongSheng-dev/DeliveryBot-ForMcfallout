'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')

const {
  openChestWindow,
  closeWindowSafely,
  withdrawFromContainer,
  depositToContainer,
  inspectContainerLive
} = require('../lib/inventory/containerTransfer')
const {
  stashToEnderChest,
  retrieveFromEnderChest
} = require('../lib/inventory/enderChestManager')

function createMockContainerEnv () {
  const client = new EventEmitter()
  client.write = (name, payload) => {
    bot.emit('mockPacket', name, payload)
  }

  const bot = new EventEmitter()
  bot._client = client
  bot.entity = { position: { x: 0, y: 64, z: 0 }, yaw: 0, pitch: 0 }
  bot.inventory = { slots: new Array(45).fill(null) }
  bot.heldItem = null
  bot.currentWindow = null
  bot._nextSequence = () => 1
  bot.setControlState = () => {}
  bot.setQuickBarSlot = idx => {
    bot.heldItem = bot.inventory.slots[36 + idx] || null
  }
  bot.closeWindow = () => {
    bot.currentWindow = null
  }
  bot.clickWindow = async (slot, button, mode) => {
    const win = bot.currentWindow
    if (!win) throw new Error('no_window')
    if (button === 0 && mode === 0) {
      if (!win.selectedItem) {
        win.selectedItem = win.slots[slot]
        win.slots[slot] = null
      } else {
        const dest = win.slots[slot]
        win.slots[slot] = win.selectedItem
        win.selectedItem = dest || null
      }
    } else if (button === 0 && mode === 1) {
      const item = win.slots[slot]
      if (item) {
        if (slot < win.inventoryStart) {
          // Container -> player section (fill hotbar first like vanilla shift-click)
          for (let dest = win.inventoryEnd - 1; dest >= win.inventoryStart; dest--) {
            if (!win.slots[dest]) {
              win.slots[dest] = item
              win.slots[slot] = null
              break
            }
          }
        } else {
          // Player -> container section
          for (let dest = 0; dest < win.inventoryStart; dest++) {
            if (!win.slots[dest]) {
              win.slots[dest] = item
              win.slots[slot] = null
              break
            }
          }
        }
      }
    }
    // Sync player section back to bot.inventory.slots
    for (let p = 9; p <= 44; p++) {
      bot.inventory.slots[p] = win.slots[win.inventoryStart + (p - 9)]
    }
  }
  return bot
}

function filledShulker (id = 1) {
  return {
    name: 'shulker_box',
    count: 1,
    stackSize: 1,
    components: [{ type: 'container', data: [{ itemCount: 64, itemId: id }] }]
  }
}

function makeWindow (bot, containerSize = 54) {
  const slots = new Array(containerSize + 36).fill(null)
  for (let p = 9; p <= 44; p++) {
    slots[containerSize + (p - 9)] = bot.inventory.slots[p]
  }
  return {
    id: 1,
    type: containerSize === 27 ? 'minecraft:generic_9x3' : 'minecraft:generic_9x6',
    inventoryStart: containerSize,
    inventoryEnd: containerSize + 36,
    slots,
    selectedItem: null
  }
}

test('withdrawFromContainer and depositToContainer respect maxItems, live hopper slots, and reserved slots', async () => {
  const bot = createMockContainerEnv()
  bot.inventory.slots[36] = { name: 'ender_chest', count: 1, stackSize: 1, slot: 36 }
  const mcData = { items: { 1: { name: 'stone', stackSize: 64 } } }
  const filter = { mode: 'filled_shulker_box', shulkerRule: 'non_empty', customItemIds: [] }

  const srcWin = makeWindow(bot, 54)
  srcWin.slots[0] = filledShulker()
  srcWin.slots[1] = { name: 'shulker_box', count: 1, stackSize: 1 } // empty -> skipped
  srcWin.slots[2] = filledShulker()
  srcWin.slots[3] = filledShulker()
  bot.currentWindow = srcWin

  const live = inspectContainerLive(srcWin, { itemFilter: filter, mcData })
  assert.equal(live.matchingCount, 3)

  const withdrew = await withdrawFromContainer(bot, srcWin, {
    itemFilter: filter,
    maxItems: 2,
    reservedPlayerSlots: [36],
    mcData,
    clickDelayMs: 0,
    resyncExtraMs: 0,
    postSettleMs: 0
  })
  assert.equal(withdrew.transferred, 2)
  assert.equal(bot.inventory.slots[36].name, 'ender_chest')
  assert.equal(srcWin.slots[1].name, 'shulker_box')
  assert.equal(srcWin.slots[3].name, 'shulker_box')

  const tgtWin = makeWindow(bot, 54)
  bot.currentWindow = tgtWin
  const deposited = await depositToContainer(bot, tgtWin, {
    itemFilter: filter,
    reservedPlayerSlots: [36],
    mcData,
    clickDelayMs: 0,
    resyncExtraMs: 0,
    postSettleMs: 0
  })
  assert.equal(deposited.transferred, 2)
  assert.equal(deposited.playerRemainingMatching, 0)
  assert.equal(bot.inventory.slots[36].name, 'ender_chest')
})

test('withdrawFromContainer and depositToContainer never double-count when server rolls back clicks', async () => {
  const bot = createMockContainerEnv()
  bot.inventory.slots[36] = { name: 'ender_chest', count: 1, stackSize: 1, slot: 36 }
  const mcData = { items: { 1: { name: 'stone', stackSize: 64 } } }
  const filter = { mode: 'filled_shulker_box', shulkerRule: 'non_empty', customItemIds: [] }

  const srcWin = makeWindow(bot, 54)
  srcWin.slots[0] = filledShulker()
  srcWin.slots[1] = filledShulker()
  srcWin.slots[2] = filledShulker()
  bot.currentWindow = srcWin

  const origClick = bot.clickWindow
  let clickNum = 0
  bot.clickWindow = async (slot, button, mode) => {
    clickNum++
    const snapshot = srcWin.slots.slice()
    await origClick(slot, button, mode)
    // Simulate server rejecting every 2nd click and rolling back via window_items
    if (clickNum % 2 === 0) {
      for (let i = 0; i < snapshot.length; i++) srcWin.slots[i] = snapshot[i]
      for (let p = 9; p <= 44; p++) bot.inventory.slots[p] = srcWin.slots[srcWin.inventoryStart + (p - 9)]
      bot._client.emit('window_items', { windowId: srcWin.id })
    }
  }

  const withdrew = await withdrawFromContainer(bot, srcWin, {
    itemFilter: filter,
    reservedPlayerSlots: [36],
    mcData,
    clickDelayMs: 0,
    resyncExtraMs: 0,
    postSettleMs: 0
  })
  assert.equal(withdrew.transferred, 3)

  const tgtWin = makeWindow(bot, 54)
  bot.currentWindow = tgtWin
  clickNum = 0
  bot.clickWindow = async (slot, button, mode) => {
    clickNum++
    const snapshot = tgtWin.slots.slice()
    await origClick(slot, button, mode)
    if (clickNum % 2 === 0) {
      for (let i = 0; i < snapshot.length; i++) tgtWin.slots[i] = snapshot[i]
      for (let p = 9; p <= 44; p++) bot.inventory.slots[p] = tgtWin.slots[tgtWin.inventoryStart + (p - 9)]
      bot._client.emit('window_items', { windowId: tgtWin.id })
    }
  }

  const deposited = await depositToContainer(bot, tgtWin, {
    itemFilter: filter,
    reservedPlayerSlots: [36],
    mcData,
    clickDelayMs: 0,
    resyncExtraMs: 0,
    postSettleMs: 0
  })
  assert.equal(deposited.transferred, 3)
  assert.equal(deposited.playerRemainingMatching, 0)
})

test('openChestWindow retries transient window_timeout and succeeds on next attempt', async () => {
  const bot = createMockContainerEnv()
  bot.blockAt = () => ({ name: 'chest', getProperties: () => ({ type: 'single' }) })

  let attempts = 0
  bot.activateBlock = async () => {
    attempts++
    if (attempts === 2) {
      const win = makeWindow(bot, 54)
      bot.currentWindow = win
      bot.emit('windowOpen', win)
    }
  }

  const win = await openChestWindow(bot, { x: 1, y: 64, z: 1 }, {
    timeoutMs: 30,
    maxOpenAttempts: 3,
    retryDelayMs: 5,
    navigator: { flyToNearChest: async () => ({ moved: false, arrived: true }) }
  })
  assert.equal(attempts, 2)
  assert.equal(win.inventoryStart, 54)
})

test('closeWindowSafely returns cursor selectedItem to inventory before closing window', async () => {
  const bot = createMockContainerEnv()
  const win = makeWindow(bot, 54)
  win.selectedItem = filledShulker()
  bot.currentWindow = win

  await closeWindowSafely(bot)
  assert.equal(bot.currentWindow, null)
  assert.equal(win.selectedItem, null)
  assert.ok(bot.inventory.slots.some(s => s?.name === 'shulker_box'))
})

test('enderChestManager stashes and retrieves while strictly preserving handheld ender_chest', async () => {
  const bot = createMockContainerEnv()
  bot.inventory.slots[36] = { name: 'ender_chest', count: 1, stackSize: 1, slot: 36 }
  bot.inventory.slots[9] = filledShulker()
  bot.inventory.slots[10] = filledShulker()
  const mcData = { items: { 1: { name: 'stone', stackSize: 64 } } }
  const filter = { mode: 'filled_shulker_box', shulkerRule: 'non_empty', customItemIds: [] }

  const enderStorage = new Array(27).fill(null)
  bot.on('mockPacket', name => {
    if (name === 'arm_animation') {
      const win = makeWindow(bot, 27)
      for (let i = 0; i < 27; i++) win.slots[i] = enderStorage[i]
      const origClick = bot.clickWindow
      bot.clickWindow = async (s, b, m) => {
        await origClick(s, b, m)
        for (let i = 0; i < 27; i++) enderStorage[i] = win.slots[i]
      }
      bot.currentWindow = win
      bot.emit('windowOpen', win)
    }
  })

  const stashed = await stashToEnderChest(bot, {
    itemFilter: filter,
    maxItems: 27,
    reservedSlot: 36,
    mcData,
    lookDelayMs: 0,
    sneakDelayMs: 0,
    tickIntervalMs: 0,
    equipDelayMs: 0,
    clickDelayMs: 0,
    resyncExtraMs: 0,
    postSettleMs: 0
  })
  assert.equal(stashed.ok, true)
  assert.equal(stashed.stashed, 2)
  assert.equal(stashed.enderMatchingCount, 2)
  assert.equal(stashed.strategy, 'look_up_hold_sneak_arm_animation')
  assert.equal(bot.inventory.slots[36].name, 'ender_chest')
  assert.equal(enderStorage.filter(Boolean).length, 2)

  const retrieved = await retrieveFromEnderChest(bot, {
    itemFilter: filter,
    maxItems: 27,
    reservedSlot: 36,
    mcData,
    lookDelayMs: 0,
    sneakDelayMs: 0,
    tickIntervalMs: 0,
    equipDelayMs: 0,
    clickDelayMs: 0,
    resyncExtraMs: 0,
    postSettleMs: 0
  })
  assert.equal(retrieved.ok, true)
  assert.equal(retrieved.retrieved, 2)
  assert.equal(retrieved.enderRemainingMatching, 0)
  assert.equal(bot.inventory.slots[36].name, 'ender_chest')
})

test('Burst-Then-Verify withdraws and deposits 27 shulkers in 1 pass and truncates maxItems cleanly', async () => {
  const bot = createMockContainerEnv()
  bot.inventory.slots[36] = { name: 'ender_chest', count: 1, stackSize: 1, slot: 36 }
  const mcData = { items: { 1: { name: 'stone', stackSize: 64 } } }
  const filter = { mode: 'filled_shulker_box', shulkerRule: 'non_empty', customItemIds: [] }

  // 27 shulkers -> 1 burst pass
  const srcWin = makeWindow(bot, 54)
  for (let i = 0; i < 27; i++) srcWin.slots[i] = filledShulker()
  bot.currentWindow = srcWin

  const withdrew27 = await withdrawFromContainer(bot, srcWin, {
    itemFilter: filter,
    reservedPlayerSlots: [36],
    mcData,
    clickDelayMs: 0
  })
  assert.equal(withdrew27.transferred, 27)
  assert.equal(withdrew27.passesUsed, 1)

  const tgtWin = makeWindow(bot, 54)
  bot.currentWindow = tgtWin
  const deposited27 = await depositToContainer(bot, tgtWin, {
    itemFilter: filter,
    reservedPlayerSlots: [36],
    mcData,
    clickDelayMs: 0
  })
  assert.equal(deposited27.transferred, 27)
  assert.equal(deposited27.passesUsed, 1)

  // Quota truncation: 20 shulkers with maxItems=7 -> exact 7 in 1 pass
  const srcWin20 = makeWindow(bot, 54)
  for (let i = 0; i < 20; i++) srcWin20.slots[i] = filledShulker()
  bot.currentWindow = srcWin20
  const withdrew7 = await withdrawFromContainer(bot, srcWin20, {
    itemFilter: filter,
    maxItems: 7,
    reservedPlayerSlots: [36],
    mcData,
    clickDelayMs: 0
  })
  assert.equal(withdrew7.transferred, 7)
  assert.equal(withdrew7.passesUsed, 1)
})

test('Burst-Then-Verify repairs 3 rolled-back slots in pass 2 without double-counting', async () => {
  const bot = createMockContainerEnv()
  bot.inventory.slots[36] = { name: 'ender_chest', count: 1, stackSize: 1, slot: 36 }
  const mcData = { items: { 1: { name: 'stone', stackSize: 64 } } }
  const filter = { mode: 'filled_shulker_box', shulkerRule: 'non_empty', customItemIds: [] }

  const srcWin = makeWindow(bot, 54)
  for (let i = 0; i < 10; i++) srcWin.slots[i] = filledShulker()
  bot.currentWindow = srcWin

  const origClick = bot.clickWindow
  const rejectedFirstTime = new Set([2, 5, 8])
  bot.clickWindow = async (slot, button, mode) => {
    const snap = srcWin.slots.slice()
    await origClick(slot, button, mode)
    if (rejectedFirstTime.has(slot)) {
      rejectedFirstTime.delete(slot)
      for (let i = 0; i < snap.length; i++) srcWin.slots[i] = snap[i]
      for (let p = 9; p <= 44; p++) bot.inventory.slots[p] = srcWin.slots[srcWin.inventoryStart + (p - 9)]
      bot._client.emit('window_items', { windowId: srcWin.id })
    }
  }

  const res = await withdrawFromContainer(bot, srcWin, {
    itemFilter: filter,
    reservedPlayerSlots: [36],
    mcData,
    clickDelayMs: 0
  })
  assert.equal(res.transferred, 10)
  assert.equal(res.passesUsed, 2)
})
