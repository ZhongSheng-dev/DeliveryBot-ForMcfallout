'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')

const {
  shardFromTabHeader,
  validateEndpoint,
  ensureWindowClosed,
  createBotSession
} = require('../lib/connection/shardTravel')

function createMockBot () {
  const client = new EventEmitter()
  client.state = 'play'
  client.write = () => {}

  const bot = new EventEmitter()
  bot._client = client
  bot.entity = { position: { x: 0, y: 64, z: 0 }, yaw: 0, pitch: 0 }
  bot.game = { dimension: 'minecraft:overworld' }
  bot.tablist = { header: undefined }
  bot.currentWindow = null
  bot.chatMessages = []
  bot.chat = msg => {
    bot.chatMessages.push(msg)
    bot.emit('mockChat', msg)
  }
  bot.closeWindow = () => {
    bot.currentWindow = null
  }
  bot.quit = () => {
    bot.emit('end')
  }
  return bot
}

function createFakePrismarineChat () {
  return () => ({
    fromNotch (header) {
      return header
    }
  })
}

test('shardFromTabHeader extracts unique shard and rejects invalid or ambiguous headers', () => {
  assert.equal(shardFromTabHeader('§aMcFallout 分流 13 §7線上'), '13')
  assert.equal(shardFromTabHeader({ text: '歡迎 ', extra: [{ text: '分流7' }] }), '7')
  assert.equal(shardFromTabHeader('分流 1 和 分流 2'), null)
  assert.equal(shardFromTabHeader('沒有分流資訊'), null)

  let deep = { text: '分流 1' }
  for (let i = 0; i < 30; i++) deep = { text: '', extra: [deep] }
  assert.equal(shardFromTabHeader(deep), null)
})

test('validateEndpoint applies default start/end targets and rejects invalid fields', () => {
  const src = validateEndpoint({
    shard: 1,
    chests: [{ x: -120.4, y: 64.9, z: 350.1 }]
  }, { defaultRole: 'source' })
  assert.equal(src.shard, '1')
  assert.equal(src.travelType, 'homes')
  assert.equal(src.travelTarget, 'start')
  assert.equal(src.dimension, 'overworld')
  assert.deepEqual(src.chests, [{ x: -121, y: 64, z: 350 }])

  const tgt = validateEndpoint({
    shard: '13',
    travelType: 'warp',
    travelTarget: 'my_storage',
    dimension: 'minecraft:the_nether',
    chests: [{ x: 10, y: 70, z: 20 }]
  }, { defaultRole: 'target' })
  assert.equal(tgt.dimension, 'the_nether')
  assert.equal(tgt.travelTarget, 'my_storage')

  assert.throws(() => validateEndpoint({ shard: '999', chests: [{ x: 0, y: 0, z: 0 }] }), err => err.code === 'invalid_endpoint')
  assert.throws(() => validateEndpoint({ shard: '1', chests: [] }), err => err.code === 'invalid_endpoint')
})

test('ensureWindowClosed closes open window and throws on timeout if stuck', async () => {
  const bot = createMockBot()
  assert.deepEqual(await ensureWindowClosed(bot), { closed: true, wasOpen: false })

  bot.currentWindow = { id: 1 }
  assert.deepEqual(await ensureWindowClosed(bot), { closed: true, wasOpen: true })

  bot.currentWindow = { id: 2 }
  bot.closeWindow = () => {}
  await assert.rejects(
    () => ensureWindowClosed(bot, { timeoutMs: 40, pollIntervalMs: 10 }),
    err => err.code === 'window_close_timeout'
  )
})

test('ensureShard switches shard via /ts across configuration -> play -> header', async () => {
  const bot = createMockBot()
  bot.on('mockChat', msg => {
    if (msg === '/ts 13') {
      setTimeout(() => {
        bot._client.emit('state', 'configuration')
        bot._client.state = 'configuration'
      }, 5)
      setTimeout(() => {
        bot._client.state = 'play'
        bot._client.emit('state', 'play')
        bot.tablist.header = { text: 'McFallout 分流 13' }
        bot._client.emit('playerlist_header', { header: { text: 'McFallout 分流 13' } })
      }, 15)
    }
  })

  const session = createBotSession(
    { host: 'localhost', port: 25565, username: 'tester', auth: 'offline', version: '1.21.11' },
    { mineflayer: { createBot: () => bot }, prismarineChat: createFakePrismarineChat }
  )

  const connectPromise = session.connect()
  bot.tablist.header = { text: 'McFallout 分流 1' }
  bot.emit('login')
  bot.emit('spawn')
  await connectPromise

  const receipt = await session.ensureShard('13', { timeoutMs: 2000, attemptTimeoutMs: 500, backoffMs: 50 })
  assert.equal(receipt.confirmed, true)
  assert.equal(receipt.initialShard, '1')
  assert.equal(receipt.targetShard, '13')
  assert.equal(receipt.attempts, 1)
  assert.deepEqual(bot.chatMessages, ['/ts 13'])

  await session.disconnect()
})

test('travelToEndpoint sends /ts before /homes start and verifies shard, dimension, and stable position', async () => {
  const bot = createMockBot()
  bot.on('mockChat', msg => {
    if (msg === '/ts 2') {
      setTimeout(() => {
        bot._client.emit('state', 'configuration')
        bot._client.state = 'configuration'
      }, 5)
      setTimeout(() => {
        bot._client.state = 'play'
        bot._client.emit('state', 'play')
        bot.tablist.header = { text: '分流 2' }
        bot._client.emit('playerlist_header', { header: { text: '分流 2' } })
        bot.emit('message', '[系統] 讀取人物成功')
      }, 15)
    } else if (msg === '/homes start') {
      setTimeout(() => {
        bot.entity.position = { x: -120.5, y: 64, z: 350.5 }
        bot._client.emit('position')
      }, 10)
    }
  })

  const session = createBotSession(
    { host: 'localhost', port: 25565, username: 'tester', auth: 'offline', version: '1.21.11' },
    { mineflayer: { createBot: () => bot }, prismarineChat: createFakePrismarineChat }
  )

  const connectPromise = session.connect()
  bot.tablist.header = { text: '分流 1' }
  bot.emit('login')
  bot.emit('spawn')
  await connectPromise

  const receipt = await session.travelToEndpoint(
    {
      id: 'src-1',
      shard: '2',
      travelType: 'homes',
      travelTarget: 'start',
      dimension: 'overworld',
      chests: [{ x: -120, y: 64, z: 350 }]
    },
    { pollIntervalMs: 10, travelTimeoutMs: 2000 }
  )

  assert.equal(receipt.shard, '2')
  assert.equal(receipt.positionConfirmed, true)
  assert.deepEqual(receipt.position, { x: -120.5, y: 64, z: 350.5 })
  assert.deepEqual(bot.chatMessages, ['/ts 2', '/homes start'])

  await session.disconnect()
})

test('travelToEndpoint recovers once from shard bounce and fails closed on unrecoverable mismatch or wrong dimension', async () => {
  const bot = createMockBot()
  let warpCount = 0
  bot.on('mockChat', msg => {
    if (msg === '/ts 5') {
      setTimeout(() => {
        bot.tablist.header = { text: '分流 5' }
        bot._client.emit('playerlist_header', { header: { text: '分流 5' } })
        bot.emit('message', '[系統] 讀取人物成功')
      }, 5)
    } else if (msg === '/warp shop') {
      warpCount++
      if (warpCount === 1) {
        setTimeout(() => {
          bot.tablist.header = { text: '分流 1' }
          bot._client.emit('playerlist_header', { header: { text: '分流 1' } })
        }, 5)
      } else {
        setTimeout(() => {
          bot.entity.position = { x: 50, y: 70, z: 50 }
          bot._client.emit('position')
        }, 10)
      }
    }
  })

  const session = createBotSession(
    { host: 'localhost', port: 25565, username: 'tester', auth: 'offline', version: '1.21.11' },
    { mineflayer: { createBot: () => bot }, prismarineChat: createFakePrismarineChat }
  )

  const connectPromise = session.connect()
  bot.tablist.header = { text: '分流 5' }
  bot.emit('login')
  bot.emit('spawn')
  await connectPromise

  const receipt = await session.travelToEndpoint(
    {
      id: 'warp-1',
      shard: '5',
      travelType: 'warp',
      travelTarget: 'shop',
      dimension: 'overworld',
      chests: [{ x: 50, y: 70, z: 50 }]
    },
    { pollIntervalMs: 10, travelTimeoutMs: 5000, requireProfileReady: false }
  )
  assert.equal(receipt.bounceRecoveries, 1)
  assert.equal(receipt.positionConfirmed, true)

  // Now test dimension_mismatch when skip is allowed at nearby chest
  bot.game.dimension = 'minecraft:the_nether'
  await assert.rejects(
    () => session.travelToEndpoint(
      {
        id: 'warp-dim',
        shard: '5',
        travelType: 'none',
        dimension: 'overworld',
        chests: [{ x: 50, y: 70, z: 50 }]
      },
      { allowSkipWhenNear: true }
    ),
    err => err.code === 'dimension_mismatch'
  )

  await session.disconnect()
})

test('travelToEndpoint only skips command when allowSkipWhenNear is true and within distance on same shard & dimension', async () => {
  const bot = createMockBot()
  bot.entity.position = { x: 100, y: 64, z: 100 }

  const session = createBotSession(
    { host: 'localhost', port: 25565, username: 'tester', auth: 'offline', version: '1.21.11' },
    { mineflayer: { createBot: () => bot }, prismarineChat: createFakePrismarineChat }
  )
  const connectPromise = session.connect()
  bot.tablist.header = { text: '分流 3' }
  bot.emit('login')
  bot.emit('spawn')
  await connectPromise

  const skipped = await session.travelToEndpoint(
    {
      id: 'near',
      shard: '3',
      travelType: 'homes',
      travelTarget: 'end',
      dimension: 'overworld',
      chests: [{ x: 105, y: 64, z: 100 }]
    },
    { allowSkipWhenNear: true, skipIfWithinBlocks: 12 }
  )
  assert.equal(skipped.skipped, true)
  assert.deepEqual(bot.chatMessages, [])

  await session.disconnect()
})

test('createBotSession tracks server abilities across shard switch and activates /fly when allowFlying is false', async () => {
  const bot = createMockBot()
  bot.on('mockChat', msg => {
    if (msg === '/ts 9') {
      setTimeout(() => {
        bot._client.emit('state', 'configuration')
        bot._client.state = 'configuration'
      }, 5)
      setTimeout(() => {
        bot._client.state = 'play'
        bot._client.emit('state', 'play')
        bot._client.emit('abilities', { flags: 0, flyingSpeed: 0.05, walkingSpeed: 0.1 })
        bot.tablist.header = { text: '分流 9' }
        bot._client.emit('playerlist_header', { header: { text: '分流 9' } })
      }, 15)
    } else if (msg === '/fly') {
      setTimeout(() => {
        bot._client.emit('abilities', { flags: 0x04, flyingSpeed: 0.05, walkingSpeed: 0.1 })
      }, 10)
    }
  })

  const session = createBotSession(
    { host: 'localhost', port: 25565, username: 'tester', auth: 'offline', version: '1.21.11' },
    { mineflayer: { createBot: () => bot }, prismarineChat: createFakePrismarineChat }
  )

  const connectPromise = session.connect()
  bot._client.emit('abilities', { flags: 0x06, flyingSpeed: 0.05, walkingSpeed: 0.1 })
  bot.tablist.header = { text: '分流 1' }
  bot.emit('login')
  bot.emit('spawn')
  await connectPromise

  const initialObs = session.getAbilitiesObservation()
  assert.equal(initialObs.observed, true)
  assert.equal(initialObs.allowFlying, true)
  assert.equal(initialObs.isFlying, true)

  await session.ensureShard('9', { timeoutMs: 2000, attemptTimeoutMs: 500, backoffMs: 50 })
  const afterSwitch = session.getAbilitiesObservation()
  assert.equal(afterSwitch.observed, true)
  assert.equal(afterSwitch.allowFlying, false)

  const ensured = await session.ensureFlightCapability({ engageFlight: true, commandWaitMs: 500, pollIntervalMs: 10 })
  assert.equal(ensured.ok, true)
  assert.equal(ensured.toggledFly, true)
  assert.equal(session.getAbilitiesObservation().allowFlying, true)
  assert.equal(session.getAbilitiesObservation().isFlying, true)
  assert.deepEqual(bot.chatMessages, ['/ts 9', '/fly'])

  await session.disconnect()
})
