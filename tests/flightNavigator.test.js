'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const mcProtocol = require('minecraft-protocol')
const { Vec3 } = require('vec3')

const {
  flyToNearChest,
  ensureFlightCapability,
  isBotAirborne
} = require('../lib/connection/flightNavigator')

function createOpenWorldBot (startPos) {
  const bot = new EventEmitter()
  bot.entity = {
    position: new Vec3(startPos.x, startPos.y, startPos.z),
    onGround: false
  }
  const writtenPackets = []
  const serializer = mcProtocol.createSerializer({
    state: 'play',
    version: '1.21.11',
    isServer: false
  })
  bot._client = {
    write (name, params) {
      // Assert real 1.21.11 packet serialization succeeds (prevents protodef SizeOf crash!)
      const buf = serializer.createPacketBuffer({ name, params })
      assert.ok(Buffer.isBuffer(buf) && buf.length > 0)
      writtenPackets.push({ name, params })
    }
  }
  bot.blockAt = pos => {
    // Ground floor at y = 63, open air above; chest target at (108, 64, 200)
    if (pos.x === 108 && pos.y === 64 && pos.z === 200) {
      return { name: 'chest', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]] }
    }
    if (pos.y <= 63) {
      return { name: 'stone', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]] }
    }
    return { name: 'air', boundingBox: 'empty', shapes: [] }
  }
  return { bot, writtenPackets }
}

test('flyToNearChest emits valid 1.21.11 abilities and position packets with flags and 1-block steps', async () => {
  const { bot, writtenPackets } = createOpenWorldBot({ x: 100.5, y: 64, z: 200.5 })
  const res = await flyToNearChest(bot, { x: 108, y: 64, z: 200 }, {
    interactRadius: 4.5,
    hopDelayMs: 0
  })

  assert.equal(res.arrived, true)
  assert.equal(res.moved, true)
  const abilities = writtenPackets.filter(p => p.name === 'abilities')
  const positions = writtenPackets.filter(p => p.name === 'position')
  assert.ok(abilities.length >= 1)
  assert.equal(abilities[0].params.flags, 2)
  assert.ok(positions.length >= 1)

  let prev = { x: 100.5, y: 64, z: 200.5 }
  for (const pkt of positions) {
    assert.deepEqual(pkt.params.flags, { onGround: false, hasHorizontalCollision: false })
    const step = Math.hypot(pkt.params.x - prev.x, pkt.params.y - prev.y, pkt.params.z - prev.z)
    assert.ok(step <= 1.25, `expected compact flight step <= 1.25 blocks, got ${step}`)
    prev = { x: pkt.params.x, y: pkt.params.y, z: pkt.params.z }
  }
})

test('flyToNearChest retries forcedMove rubberband cleanly and aborts immediately on signal', async () => {
  const { bot } = createOpenWorldBot({ x: 100.5, y: 64, z: 200.5 })
  let ticks = 0
  const origWrite = bot._client.write.bind(bot._client)
  bot._client.write = (name, params) => {
    origWrite(name, params)
    if (name === 'position') {
      ticks++
      if (ticks === 1) {
        bot.entity.position.set(100.5, 64, 200.5)
        bot.emit('forcedMove')
      }
    }
  }

  const res = await flyToNearChest(bot, { x: 108, y: 64, z: 200 }, {
    interactRadius: 4.5,
    hopDelayMs: 0,
    sleep: async () => {}
  })
  assert.equal(res.arrived, true)

  // Signal cancellation
  const { bot: slowBot } = createOpenWorldBot({ x: 100.5, y: 64, z: 200.5 })
  const ac = new AbortController()
  setTimeout(() => ac.abort(), 30)
  const t0 = Date.now()
  await assert.rejects(
    () => flyToNearChest(slowBot, { x: 108, y: 64, z: 200 }, {
      hopDelayMs: 5000,
      signal: ac.signal
    }),
    err => err.code === 'flight_cancelled'
  )
  assert.ok(Date.now() - t0 < 400)
})

test('flyToNearChest waits for delayed chunk load and reaches stacked chest in 2-block-tall carpeted corridor', async () => {
  const { bot } = createOpenWorldBot({ x: 100.5, y: 29, z: 200.5 })
  let chunkLoaded = false
  setTimeout(() => { chunkLoaded = true }, 40)

  // Corridor at y=29..30 (carpet on y=29), solid ceiling at y=31+, stacked chests at x=106, y=29..32, z=200
  bot.blockAt = pos => {
    if (!chunkLoaded) return null
    if (pos.x === 106 && pos.z === 200 && pos.y >= 29 && pos.y <= 32) {
      return { name: 'chest', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]] }
    }
    if (pos.y === 29 && pos.z === 200 && pos.x >= 100 && pos.x <= 105) {
      return { name: 'white_carpet', boundingBox: 'block', shapes: [[0, 0, 0, 1, 0.0625, 1]] }
    }
    if (pos.y === 30 && pos.z === 200 && pos.x >= 100 && pos.x <= 105) {
      return { name: 'air', boundingBox: 'empty', shapes: [] }
    }
    return { name: 'stone', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]] }
  }

  const res = await flyToNearChest(bot, { x: 106, y: 32, z: 200 }, {
    interactRadius: 4.5,
    chunkWaitMs: 1000,
    hopDelayMs: 0
  })

  assert.equal(res.arrived, true)
  assert.equal(res.moved, true)
  assert.equal(Math.floor(bot.entity.position.y), 29)
})

test('ensureFlightCapability uses /fly only when allowFlying is false and refuses illegal flight when denied', async () => {
  const { bot, writtenPackets } = createOpenWorldBot({ x: 100.5, y: 70, z: 200.5 })
  bot.chatMessages = []
  bot._abilitiesState = {
    observed: true,
    epoch: 0,
    flags: 0x04,
    isFlying: false,
    allowFlying: true,
    flyingSpeed: 0.05,
    walkingSpeed: 0.1
  }
  bot.chat = msg => {
    bot.chatMessages.push(msg)
  }

  // Case 1: already allowed -> must NOT toggle /fly off
  const resAllowed = await ensureFlightCapability(bot, { engageFlight: true, sleep: async () => {} })
  assert.equal(resAllowed.ok, true)
  assert.equal(resAllowed.toggledFly, false)
  assert.deepEqual(bot.chatMessages, [])
  assert.ok(writtenPackets.some(p => p.name === 'abilities' && p.params.flags === 2))
  assert.equal(bot._abilitiesState.isFlying, true)

  // Case 2: allowFlying false -> runs /fly once and succeeds when server grants bit 0x04
  writtenPackets.length = 0
  bot._abilitiesState.allowFlying = false
  bot._abilitiesState.isFlying = false
  bot._abilitiesState.flags = 0
  bot.chat = msg => {
    bot.chatMessages.push(msg)
    if (msg === '/fly') {
      setTimeout(() => {
        bot._abilitiesState.flags = 0x04
        bot._abilitiesState.allowFlying = true
      }, 15)
    }
  }
  const resToggled = await ensureFlightCapability(bot, {
    engageFlight: true,
    commandWaitMs: 500,
    pollIntervalMs: 10
  })
  assert.equal(resToggled.ok, true)
  assert.equal(resToggled.toggledFly, true)
  assert.deepEqual(bot.chatMessages, ['/fly'])
  assert.ok(writtenPackets.some(p => p.name === 'abilities' && p.params.flags === 2))

  // Case 3: server denies /fly -> fails cleanly and never writes illegal abilities { flags: 2 }
  writtenPackets.length = 0
  bot.chatMessages.length = 0
  bot._abilitiesState.allowFlying = false
  bot._abilitiesState.isFlying = false
  bot._abilitiesState.flags = 0
  bot.chat = msg => {
    bot.chatMessages.push(msg)
    if (msg === '/fly') {
      setTimeout(() => {
        bot.emit('message', '§c你沒有權限使用此指令')
      }, 10)
    }
  }
  const resDenied = await ensureFlightCapability(bot, {
    engageFlight: true,
    commandWaitMs: 500,
    pollIntervalMs: 10
  })
  assert.equal(resDenied.ok, false)
  assert.equal(resDenied.reason, 'flight_permission_denied')
  assert.equal(writtenPackets.some(p => p.name === 'abilities' && p.params.flags === 2), false)

  // flyToNearChest should fail cleanly with flight_permission_denied instead of flying illegally
  await assert.rejects(
    () => flyToNearChest(bot, { x: 108, y: 64, z: 200 }, { hopDelayMs: 0 }),
    err => err.code === 'flight_permission_denied'
  )
})

test('flyToNearChest ensures active hover when already within interactRadius in mid-air', async () => {
  const { bot, writtenPackets } = createOpenWorldBot({ x: 107.5, y: 66, z: 200.5 })
  bot.entity.onGround = true // even if onGround wasn't updated yet, block below feet at y=65 is air
  bot._abilitiesState = {
    observed: true,
    epoch: 0,
    flags: 0x04,
    isFlying: false,
    allowFlying: true,
    flyingSpeed: 0.05,
    walkingSpeed: 0.1
  }
  assert.equal(isBotAirborne(bot), true)

  const res = await flyToNearChest(bot, { x: 108, y: 64, z: 200 }, { interactRadius: 4.5, hopDelayMs: 0 })
  assert.equal(res.arrived, true)
  assert.equal(res.moved, false)
  assert.ok(writtenPackets.some(p => p.name === 'abilities' && p.params.flags === 2))
  assert.equal(bot._abilitiesState.isFlying, true)
  assert.equal(bot.entity.onGround, false)
})
