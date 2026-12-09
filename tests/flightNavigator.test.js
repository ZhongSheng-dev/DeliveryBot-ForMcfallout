'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const mcProtocol = require('minecraft-protocol')
const { Vec3 } = require('vec3')

const { flyToNearChest } = require('../lib/connection/flightNavigator')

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
