'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const mcProtocol = require('minecraft-protocol')

const {
  AIRBORNE_STRATEGIES,
  DEFAULT_STRATEGIES,
  findEnderChestSlot,
  equipEnderChest,
  summarizeWindow,
  findOpenAirLookDirection,
  holdSneakLoop,
  probeEnderChestOpen
} = require('../lib/inventory/enderChestProbe')
const { openEnderChestWindow } = require('../lib/inventory/enderChestManager')

const playSerializer = mcProtocol.createSerializer({
  state: 'play',
  version: '1.21.11',
  isServer: false
})

function createMockProbeBot () {
  const client = new EventEmitter()
  client.packets = []
  client.write = (name, payload) => {
    const buf = playSerializer.createPacketBuffer({ name, params: payload })
    assert.ok(Buffer.isBuffer(buf) && buf.length > 0, `1.21.11 packet ${name} must serialize cleanly`)
    client.packets.push({ name, payload })
    bot.emit('mockPacket', name, payload)
  }

  const bot = new EventEmitter()
  bot._client = client
  bot.entity = { position: { x: 0.5, y: 64, z: 0.5 }, yaw: 0, pitch: -1.4, onGround: true }
  bot.inventory = { slots: new Array(45).fill(null) }
  bot.heldItem = null
  bot.currentWindow = null
  bot.controlStates = { sneak: false }
  bot.controlHistory = []
  bot._seq = 0
  bot._nextSequence = () => ++bot._seq
  bot.swingArm = () => {
    // Intentionally a no-op to mirror patches/mineflayer+4.39.0.patch
  }
  bot.setControlState = (control, state) => {
    bot.controlStates[control] = state
    bot.controlHistory.push({ control, state })
  }
  bot.setQuickBarSlot = idx => {
    bot.heldItem = bot.inventory.slots[36 + idx] || null
  }
  bot.equip = async item => {
    bot.inventory.slots[36] = item
    bot.heldItem = item
  }
  bot.closeWindow = () => {
    bot.currentWindow = null
  }
  return bot
}

test('findEnderChestSlot prefers hotbar and equipEnderChest equips from main inventory', async () => {
  const bot = createMockProbeBot()
  assert.equal(findEnderChestSlot(bot), null)

  bot.inventory.slots[15] = { name: 'ender_chest', count: 1, slot: 15 }
  const foundMain = findEnderChestSlot(bot)
  assert.equal(foundMain.slot, 15)
  assert.equal(foundMain.inHotbar, false)

  await equipEnderChest(bot, foundMain, { equipDelayMs: 0 })
  assert.equal(bot.heldItem.name, 'ender_chest')

  bot.inventory.slots[36] = null
  bot.inventory.slots[40] = { name: 'ender_chest', count: 1, slot: 40 }
  const foundHotbar = findEnderChestSlot(bot)
  assert.equal(foundHotbar.slot, 40)
  assert.equal(foundHotbar.inHotbar, true)
})

test('probeEnderChestOpen succeeds on look_up_hold_sneak_arm_animation, closes window, and restores look & sneak', async () => {
  const bot = createMockProbeBot()
  bot.inventory.slots[36] = { name: 'ender_chest', count: 1, slot: 36 }
  const originalPitch = bot.entity.pitch

  bot.on('mockPacket', name => {
    if (name === 'arm_animation' && bot.controlStates.sneak === true && bot.entity.pitch > 1) {
      const win = {
        id: 7,
        type: 'minecraft:generic_9x3',
        title: '終界箱',
        inventoryStart: 27,
        inventoryEnd: 63,
        slots: new Array(63).fill(null)
      }
      win.slots[0] = { name: 'shulker_box', count: 1 }
      bot.currentWindow = win
      bot._client.emit('open_window', { windowId: 7, inventoryType: 2, windowTitle: '終界箱' })
      bot.emit('windowOpen', win)
    }
  })

  const res = await probeEnderChestOpen(bot, {
    equipDelayMs: 0,
    lookDelayMs: 0,
    sneakDelayMs: 0,
    tickIntervalMs: 0,
    waitMs: 100
  })

  assert.equal(res.ok, true)
  assert.equal(res.winningStrategy, 'look_up_hold_sneak_arm_animation')
  assert.equal(res.attempts.length, 1)
  assert.equal(res.openedWindow.looksLikeEnderChest, true)
  assert.equal(res.openedWindow.nonEmptyContainerSlots, 1)
  assert.equal(bot.currentWindow, null)
  assert.equal(bot.controlStates.sneak, false)
  assert.equal(bot.entity.pitch, originalPitch)
  assert.ok(bot._client.packets.some(p => p.name === 'tick_end'))
  assert.ok(bot._client.packets.some(p => p.name === 'player_input' && p.payload.inputs.shift === true))
  assert.ok(bot._client.packets.some(p => p.name === 'player_input' && p.payload.inputs.shift === false))
})

test('probeEnderChestOpen falls back through default strategies and releases sneak on timeout', async () => {
  const bot = createMockProbeBot()
  bot.inventory.slots[37] = { name: 'ender_chest', count: 1, slot: 37 }

  bot.on('mockPacket', name => {
    if (name === 'use_item' && bot.controlStates.sneak === true && bot.entity.pitch < 0) {
      const win = {
        id: 9,
        type: 'minecraft:generic_9x3',
        title: 'Ender Chest',
        inventoryStart: 27,
        inventoryEnd: 63,
        slots: new Array(63).fill(null)
      }
      bot.currentWindow = win
      bot.emit('windowOpen', win)
    }
  })

  const res = await probeEnderChestOpen(bot, {
    equipDelayMs: 0,
    lookDelayMs: 0,
    sneakDelayMs: 0,
    tickIntervalMs: 0,
    betweenStrategyDelayMs: 0,
    waitMs: 40
  })

  assert.equal(res.ok, true)
  assert.equal(res.winningStrategy, 'hold_sneak_use_item')
  assert.equal(res.attempts.length, DEFAULT_STRATEGIES.length)
  assert.equal(bot.controlStates.sneak, false)

  // Verify timeout case also releases sneak and clears cleanly
  bot.removeAllListeners('mockPacket')
  const timeoutRes = await probeEnderChestOpen(bot, {
    equipDelayMs: 0,
    lookDelayMs: 0,
    sneakDelayMs: 0,
    tickIntervalMs: 0,
    betweenStrategyDelayMs: 0,
    waitMs: 30
  })
  assert.equal(timeoutRes.ok, false)
  assert.equal(timeoutRes.reason, 'no_strategy_opened_window')
  assert.equal(timeoutRes.attempts.length, DEFAULT_STRATEGIES.length)
  assert.equal(bot.controlStates.sneak, false)
  assert.equal(summarizeWindow(null), null)
})

test('openEnderChestWindow holds shift, lowers altitude smoothly, and left-clicks open air while flying without unflying', async () => {
  const bot = createMockProbeBot()
  bot.entity.position = { x: 0.5, y: 70, z: 0.5 }
  bot.entity.onGround = false
  bot._abilitiesState = {
    observed: true,
    epoch: 0,
    flags: 0x06,
    isFlying: true,
    allowFlying: true,
    flyingSpeed: 0.05,
    walkingSpeed: 0.1
  }
  bot.blockAt = pos => {
    if (pos.y <= 63) return { name: 'stone', boundingBox: 'block', position: pos }
    return { name: 'air', boundingBox: 'empty', position: pos }
  }
  bot.inventory.slots[36] = { name: 'ender_chest', count: 1, slot: 36 }

  let observedDescendedY = null
  bot.on('mockPacket', name => {
    if (name === 'arm_animation' && bot.controlStates.sneak === true && bot.entity.position.y < 70) {
      observedDescendedY = bot.entity.position.y
      const win = {
        id: 10,
        type: 'minecraft:generic_9x3',
        title: '終界箱',
        inventoryStart: 27,
        inventoryEnd: 63,
        slots: new Array(63).fill(null)
      }
      bot.currentWindow = win
      bot.emit('windowOpen', win)
    }
  })

  const res = await openEnderChestWindow(bot, {
    equipDelayMs: 0,
    postCloseSettleMs: 0,
    lookDelayMs: 0,
    sneakDelayMs: 0,
    tickIntervalMs: 0,
    waitMs: 40,
    preferredStrategy: 'look_up_hold_sneak_arm_animation',
    sleep: async () => {}
  })

  assert.equal(res.ok, true)
  assert.equal(res.strategy, 'airborne_shift_descend_left_click_air')
  assert.ok(observedDescendedY !== null && observedDescendedY < 70 && observedDescendedY > 69.5)
  assert.equal(bot.entity.position.y, 70) // restored smoothly after release
  assert.equal(bot._client.packets.some(p => p.name === 'abilities' && p.payload.flags === 0), false)
  assert.ok(bot._client.packets.some(p => p.name === 'abilities' && p.payload.flags === 2))
  assert.ok(bot._client.packets.some(p => p.name === 'position' && p.payload.y < 70 && p.payload.flags.onGround === false))
  const shiftDown = bot._client.packets.findIndex(p => p.name === 'player_input' && p.payload.inputs.shift === true)
  const leftClick = bot._client.packets.findIndex(p => p.name === 'arm_animation')
  assert.ok(shiftDown >= 0 && leftClick > shiftDown)
  assert.equal(bot.entity.onGround, false)
  assert.equal(bot.controlStates.sneak, false)
})

test('openEnderChestWindow aims at block and shift-left-clicks when flying in a tightly enclosed room', async () => {
  const bot = createMockProbeBot()
  bot.entity.onGround = false
  bot.blockAt = position => ({ name: 'stone', boundingBox: 'block', position })
  bot.inventory.slots[36] = { name: 'ender_chest', count: 1, slot: 36 }
  bot.on('mockPacket', (name, payload) => {
    if (name === 'block_dig' && payload.status === 0 && bot.controlStates.sneak === true) {
      const win = {
        id: 11,
        type: 'minecraft:generic_9x3',
        title: 'Ender Chest',
        inventoryStart: 27,
        inventoryEnd: 63,
        slots: new Array(63).fill(null)
      }
      bot.currentWindow = win
      bot.emit('windowOpen', win)
    }
  })

  const res = await openEnderChestWindow(bot, {
    equipDelayMs: 0,
    postCloseSettleMs: 0,
    lookDelayMs: 0,
    sneakDelayMs: 0,
    tickIntervalMs: 0,
    waitMs: 40,
    preferredStrategy: 'look_up_hold_sneak_arm_animation',
    sleep: async () => {}
  })

  assert.equal(res.ok, true)
  assert.equal(res.strategy, 'airborne_shift_descend_left_click_block')
  const lookIdx = bot._client.packets.findIndex(p => p.name === 'look')
  const shiftDown = bot._client.packets.findIndex(p => p.name === 'player_input' && p.payload.inputs.shift === true)
  const leftClick = bot._client.packets.findIndex(p => p.name === 'block_dig' && p.payload.status === 0)
  const firstArmAnimation = bot._client.packets.findIndex(p => p.name === 'arm_animation')
  assert.ok(lookIdx >= 0 && lookIdx < leftClick)
  assert.ok(shiftDown >= 0)
  assert.ok(leftClick > shiftDown)
  assert.ok(firstArmAnimation < 0 || leftClick < firstArmAnimation)
  assert.equal(bot._client.packets.some(p => p.name === 'abilities' && p.payload.flags === 0), false)
  assert.equal(bot.entity.onGround, false)
  assert.equal(bot.controlStates.sneak, false)
  assert.ok(AIRBORNE_STRATEGIES.every(s => !s.includes('_unfly_')))
})

test('findOpenAirLookDirection avoids indoor ceiling and holdSneakLoop descend does not clip into floor', () => {
  const bot = createMockProbeBot()
  bot.entity.position = { x: 0.5, y: 64.02, z: 0.5 }
  bot.entity.onGround = false
  bot.blockAt = pos => {
    // Solid floor at y <= 63, solid ceiling at y >= 67, open corridor at y = 64..66
    if (pos.y <= 63 || pos.y >= 67) return { name: 'stone', boundingBox: 'block', position: pos }
    return { name: 'air', boundingBox: 'empty', position: pos }
  }

  const dir = findOpenAirLookDirection(bot)
  assert.equal(dir.clear, true)
  assert.ok(dir.pitch < 0.8, `expected angled/horizontal open-air pitch under ceiling, got ${dir.pitch}`)

  // Floor clearance safety: bot is 0.02 blocks above stone at y=63, so descend must NOT clip below 64
  const hold = holdSneakLoop(bot, { descend: true, tickIntervalMs: 0 })
  assert.equal(hold.getDescended(), 0)
  assert.equal(bot.entity.position.y, 64.02)
  hold.release()
})
