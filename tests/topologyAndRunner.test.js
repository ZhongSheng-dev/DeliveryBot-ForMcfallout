'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')

const { createTopologyPlanner } = require('../lib/scheduler/topologyPlanner')
const { createDeliveryRunner } = require('../lib/scheduler/deliveryRunner')
const { setDefaultAccount } = require('../lib/config/settingsStore')

test('topologyPlanner rotates immediately when source empties or target fills and enforces target_count', () => {
  const planner = createTopologyPlanner({
    topology: 'many_to_many',
    mode: 'target_count',
    quantity: { unit: 'items', rawAmount: 5 },
    hopperOptions: { sourceEmptyConfirmCount: 2, targetFullConfirmCount: 2, maxTargetFullWaitMs: 5000 },
    sources: [{ shard: '10', chests: ['100 64 200', '104 64 200'] }],
    targets: [{ shard: '10', chests: ['200 70 300', '204 70 300'] }]
  })

  // Exact truncation on final trip
  assert.equal(planner.computeTripBudget({ freeMainSlots: 34, freeEnderSlots: 27, deliveredCount: 3, carriedCount: 0 }), 2)

  // When source #0 is emptied with tookCount>0, cursor advances immediately to #1
  planner.recordSourceObservation(0, { matchingCount: 0, tookCount: 10 })
  assert.equal(planner.getNextSourceNode().index, 1)

  // Source #1 empty confirmation requires 2 consecutive empty reads with 0 took
  planner.recordSourceObservation(1, { matchingCount: 0, tookCount: 0 })
  assert.equal(planner.areAllSourcesConfirmedEmpty(), false)
  planner.recordSourceObservation(1, { matchingCount: 0, tookCount: 0 })
  assert.equal(planner.sourceNodes[1].confirmedEmpty, true)

  // fill_target stops when all target chests are confirmed full
  const fillPlanner = createTopologyPlanner({
    topology: 'many_to_many',
    mode: 'fill_target',
    hopperOptions: { targetFullConfirmCount: 1 },
    sources: [{ shard: '108', chests: ['1 64 1', '2 64 1'] }],
    targets: [{ shard: '108', chests: ['10 64 10', '11 64 10'] }]
  })
  fillPlanner.recordTargetObservation(0, { emptySlots: 0, depositedCount: 0 })
  assert.equal(fillPlanner.getNextTargetNode().index, 1)
  fillPlanner.recordTargetObservation(1, { emptySlots: 0, depositedCount: 0 })
  const done = fillPlanner.evaluateCompletion({ deliveredCount: 54, carriedCount: 0 })
  assert.equal(done.done, true)
  assert.equal(done.outcome, 'completed_target_full')
})

function buildMockRunnerHarness (t, { chests, targetCapacities, travelFn }) {
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deliverybot-run-'))
  t.after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }))

  const bot = new EventEmitter()
  bot.entity = { position: { x: 100, y: 64, z: 200 } }
  bot.game = { dimension: 'overworld' }
  bot.inventory = { slots: new Array(45).fill(null) }
  bot.inventory.slots[36] = { name: 'ender_chest', count: 1 }

  const enderItems = []
  const actions = []

  const runner = createDeliveryRunner({
    runtimeRoot,
    sleep: async () => {},
    getMcDataFn: () => ({}),
    resolveAccountConnectionFn: () => ({
      account: { id: 'default', name: 'PlayerOne' },
      connection: { host: 'localhost', port: 25565 }
    }),
    acquireAccountLockFn: async () => ({ release: () => true }),
    createBotSessionFn: () => ({
      connect: async () => bot,
      disconnect: async () => {},
      getBot: () => bot,
      getShardObservation: () => ({ shard: '108', confirmed: true }),
      travelToEndpoint: async ep => {
        actions.push({ type: 'travel', target: `${ep.shard}:${ep.travelTarget}` })
        travelFn?.(ep)
      }
    }),
    openChestWindowFn: async (_bot, chestPos) => ({ chestKey: `${chestPos.x},${chestPos.y},${chestPos.z}` }),
    closeWindowSafelyFn: async () => {},
    inspectContainerLiveFn: win => {
      const list = chests.get(win.chestKey) || []
      const cap = targetCapacities.get(win.chestKey)
      return {
        matchingCount: list.length,
        emptySlots: cap !== undefined ? Math.max(0, cap - list.length) : Math.max(0, 54 - list.length)
      }
    },
    countMatchingInPlayerInventoryFn: () => {
      const matchingSlots = []
      let freeSlots = 0
      for (let s = 9; s <= 44; s++) {
        if (s === 36) continue
        if (!bot.inventory.slots[s]) freeSlots++
        else if (bot.inventory.slots[s].name === 'shulker_box') matchingSlots.push({ slot: s, name: 'shulker_box', count: 1 })
      }
      return { matchingItems: matchingSlots.length, matchingSlots, freeSlots, occupiedSlots: matchingSlots.length }
    },
    withdrawFromContainerFn: async (_bot, win, { maxItems }) => {
      const list = chests.get(win.chestKey) || []
      let took = 0
      while (took < maxItems && list.length > 0) {
        const free = bot.inventory.slots.findIndex((v, i) => i >= 9 && i <= 44 && i !== 36 && !v)
        if (free === -1) break
        bot.inventory.slots[free] = list.shift()
        took++
      }
      actions.push({ type: 'withdraw', chestKey: win.chestKey, count: took })
      return { transferred: took, noSpace: false, containerEmpty: list.length === 0 }
    },
    depositToContainerFn: async (_bot, win, { maxItems = Infinity } = {}) => {
      const list = chests.get(win.chestKey) || []
      const cap = targetCapacities.get(win.chestKey) ?? 54
      let put = 0
      for (let s = 9; s <= 44 && put < maxItems; s++) {
        if (s === 36 || !bot.inventory.slots[s]) continue
        if (bot.inventory.slots[s].name !== 'shulker_box') continue
        if (list.length >= cap) break
        list.push(bot.inventory.slots[s])
        bot.inventory.slots[s] = null
        put++
      }
      actions.push({ type: 'deposit', chestKey: win.chestKey, count: put })
      return { transferred: put, containerFull: list.length >= cap, playerRemainingMatching: 0 }
    },
    locateReservedEnderChestFn: () => ({ slot: 36, item: bot.inventory.slots[36], inHotbar: true }),
    stashToEnderChestFn: async (_bot, { maxItems = Infinity } = {}) => {
      let stashed = 0
      for (let s = 9; s <= 44 && stashed < maxItems && enderItems.length < 27; s++) {
        if (s === 36 || !bot.inventory.slots[s]) continue
        if (bot.inventory.slots[s].name !== 'shulker_box') continue
        enderItems.push(bot.inventory.slots[s])
        bot.inventory.slots[s] = null
        stashed++
      }
      actions.push({ type: 'stash_ender', count: stashed, enderCount: enderItems.length })
      return {
        ok: true,
        stashed,
        enderFull: enderItems.length >= 27,
        enderMatchingCount: enderItems.length,
        enderEmptySlots: 27 - enderItems.length,
        strategy: 'look_up_hold_sneak_arm_animation'
      }
    },
    retrieveFromEnderChestFn: async (_bot, { maxItems }) => {
      let retrieved = 0
      while (retrieved < maxItems && enderItems.length > 0) {
        const free = bot.inventory.slots.findIndex((v, i) => i >= 9 && i <= 44 && i !== 36 && !v)
        if (free === -1) break
        bot.inventory.slots[free] = enderItems.shift()
        retrieved++
      }
      actions.push({ type: 'retrieve_ender', count: retrieved, enderRemaining: enderItems.length })
      return {
        ok: true,
        retrieved,
        enderRemainingMatching: enderItems.length,
        enderEmptySlots: 27 - enderItems.length
      }
    }
  })

  return { runtimeRoot, bot, enderItems, actions, runner }
}

test('deliveryRunner executes exact 6-stage pickup/unload flow (35 main -> 27 ender -> +27 main -> unload 35 -> retrieve 27 -> unload 27) in 1 trip', async t => {
  const mkShulkers = n => Array.from({ length: n }, () => ({ name: 'shulker_box', filled: true }))
  const chests = new Map([
    ['100,64,200', mkShulkers(40)],
    ['104,64,200', mkShulkers(22)], // total = 62 shulkers = 35 main + 27 ender
    ['200,70,300', []],
    ['204,70,300', []]
  ])
  const targetCapacities = new Map([
    ['200,70,300', 50],
    ['204,70,300', 50]
  ])

  const { runtimeRoot, bot, enderItems, actions, runner } = buildMockRunnerHarness(t, { chests, targetCapacities })

  await runner.start({
    account: 'PlayerOne',
    topology: 'many_to_many',
    mode: 'drain_once',
    hopperOptions: { sourceEmptyConfirmCount: 1, targetFullConfirmCount: 1, sourceRefillWaitMs: 1, targetDrainWaitMs: 1 },
    sources: [{ shard: '10', chests: ['100 64 200', '104 64 200'] }],
    targets: [{ shard: '10', chests: ['200 70 300', '204 70 300'] }]
  })

  for (let i = 0; i < 100 && runner.isRunning(); i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  const snap = runner.getSnapshot()
  assert.equal(snap.status, 'completed')
  assert.equal(snap.lastOutcome, 'completed_drained')
  assert.equal(snap.tripsCompleted, 1)
  assert.equal(snap.deliveredCount, 62)
  assert.equal(enderItems.length, 0)
  assert.equal(bot.inventory.slots[36].name, 'ender_chest')
  assert.equal(chests.get('200,70,300').length, 50)
  assert.equal(chests.get('204,70,300').length, 12)
  assert.equal(fs.existsSync(path.join(runtimeRoot, 'state.json')), true)

  // Verify exact sequence of dual-storage actions
  const seq = actions.filter(a => ['withdraw', 'stash_ender', 'deposit', 'retrieve_ender'].includes(a.type))
  assert.deepEqual(seq, [
    // Step A: 拿到身上滿 (35 from src 1)
    { type: 'withdraw', chestKey: '100,64,200', count: 35 },
    // Step B: 把 27 格物品放入終界箱
    { type: 'stash_ender', count: 27, enderCount: 27 },
    // Step C: 再拿到身上滿 (remaining 5 from src 1 + 22 from src 2 = 27)
    { type: 'withdraw', chestKey: '100,64,200', count: 5 },
    { type: 'withdraw', chestKey: '104,64,200', count: 22 },
    // Unload Step 1: 身上先放 (35 into target 1)
    { type: 'deposit', chestKey: '200,70,300', count: 35 },
    // Unload Step 2: 打開終界箱拿出 27 格物品
    { type: 'retrieve_ender', count: 27, enderRemaining: 0 },
    // Unload Step 3: 把物品再放入箱子 (15 fills target 1 to 50, 12 goes into target 2)
    { type: 'deposit', chestKey: '200,70,300', count: 15 },
    { type: 'deposit', chestKey: '204,70,300', count: 12 },
    // Final empty confirmation reads on both sources (took=0 -> confirmedEmpty)
    { type: 'withdraw', chestKey: '100,64,200', count: 0 },
    { type: 'withdraw', chestKey: '104,64,200', count: 0 }
  ])
})

test('deliveryRunner skips ender chest when target_count fits in main inventory', async t => {
  const mkShulkers = n => Array.from({ length: n }, () => ({ name: 'shulker_box', filled: true }))
  const chests = new Map([
    ['100,64,200', mkShulkers(30)],
    ['200,70,300', []]
  ])
  const targetCapacities = new Map([['200,70,300', 54]])

  const { actions, runner } = buildMockRunnerHarness(t, { chests, targetCapacities })

  await runner.start({
    account: 'PlayerOne',
    topology: 'one_to_one',
    mode: 'target_count',
    quantity: { unit: 'items', rawAmount: 10 },
    hopperOptions: { sourceEmptyConfirmCount: 1, targetFullConfirmCount: 1, sourceRefillWaitMs: 1, targetDrainWaitMs: 1 },
    sources: [{ shard: '10', chests: ['100 64 200'] }],
    targets: [{ shard: '10', chests: ['200 70 300'] }]
  })

  for (let i = 0; i < 100 && runner.isRunning(); i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  const snap = runner.getSnapshot()
  assert.equal(snap.status, 'completed')
  assert.equal(snap.lastOutcome, 'completed_target_count')
  assert.equal(snap.deliveredCount, 10)
  assert.equal(actions.some(a => a.type === 'stash_ender'), false)
  assert.equal(actions.some(a => a.type === 'retrieve_ender'), false)
})

test('deliveryRunner safeStop aborts long watch_sleep wait immediately without error', async t => {
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deliverybot-stop-sleep-'))
  t.after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }))

  const bot = new EventEmitter()
  bot.entity = { position: { x: 100, y: 64, z: 200 } }
  bot.game = { dimension: 'overworld' }
  bot.inventory = { slots: new Array(45).fill(null) }

  let disconnected = false
  let resolvedWhenSleeping = null
  const enteredSleep = new Promise(resolve => { resolvedWhenSleeping = resolve })

  const runner = createDeliveryRunner({
    runtimeRoot,
    getMcDataFn: () => ({}),
    resolveAccountConnectionFn: () => ({
      account: { id: 'default', name: 'PlayerTwo' },
      connection: { host: 'localhost', port: 25565 }
    }),
    acquireAccountLockFn: async () => ({ release: () => true }),
    createBotSessionFn: () => ({
      connect: async () => bot,
      disconnect: async () => { disconnected = true },
      getBot: () => bot,
      getShardObservation: () => ({ shard: '108', confirmed: true }),
      travelToEndpoint: async () => {}
    }),
    openChestWindowFn: async () => ({ chestKey: 'empty' }),
    closeWindowSafelyFn: async () => {},
    inspectContainerLiveFn: () => ({ matchingCount: 0, emptySlots: 54 }),
    countMatchingInPlayerInventoryFn: () => ({ matchingItems: 0, matchingSlots: [], freeSlots: 36, occupiedSlots: 0 }),
    withdrawFromContainerFn: async () => ({ transferred: 0, noSpace: false, containerEmpty: true }),
    depositToContainerFn: async () => ({ transferred: 0, containerFull: false, playerRemainingMatching: 0 }),
    locateReservedEnderChestFn: () => null
  })

  runner.on('state', snap => {
    if (snap.phase === 'watch_sleep') resolvedWhenSleeping()
  })

  await runner.start({
    account: 'PlayerTwo',
    topology: 'one_to_one',
    mode: 'continuous_watch',
    enderChest: { enabled: false },
    hopperOptions: { sourceEmptyConfirmCount: 1, sourceRefillWaitMs: 15000, targetDrainWaitMs: 15000 },
    sources: [{ shard: '10', chests: ['100 64 200'] }],
    targets: [{ shard: '10', chests: ['200 70 300'] }]
  }, { watchIntervalMs: 15000 })

  await enteredSleep

  const t0 = Date.now()
  const stopped = await runner.safeStop()
  const elapsedMs = Date.now() - t0

  assert.ok(elapsedMs < 500, `expected safeStop < 500ms, got ${elapsedMs}ms`)
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.phase, 'idle')
  assert.equal(stopped.lastError, null)
  assert.equal(disconnected, true)
  assert.equal(runner.isRunning(), false)
})

test('deliveryRunner safeStop aborts blocked openChestWindow immediately without error', async t => {
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deliverybot-stop-open-'))
  t.after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }))

  const bot = new EventEmitter()
  bot.entity = { position: { x: 100, y: 64, z: 200 } }
  bot.game = { dimension: 'overworld' }
  bot.inventory = { slots: new Array(45).fill(null) }

  let resolveOpening = null
  const enteredLoading = new Promise(resolve => { resolveOpening = resolve })

  const runner = createDeliveryRunner({
    runtimeRoot,
    getMcDataFn: () => ({}),
    resolveAccountConnectionFn: () => ({
      account: { id: 'default', name: 'PlayerTwo' },
      connection: { host: 'localhost', port: 25565 }
    }),
    acquireAccountLockFn: async () => ({ release: () => true }),
    createBotSessionFn: () => ({
      connect: async () => bot,
      disconnect: async () => {},
      getBot: () => bot,
      getShardObservation: () => ({ shard: '108', confirmed: true }),
      travelToEndpoint: async () => {}
    }),
    openChestWindowFn: (_bot, _chestPos, opts = {}) => {
      resolveOpening()
      return new Promise((_resolve, reject) => {
        const abortErr = () => Object.assign(new Error('operation_aborted'), { code: 'operation_aborted' })
        if (opts.signal?.aborted) return reject(abortErr())
        opts.signal?.addEventListener('abort', () => reject(abortErr()), { once: true })
      })
    },
    closeWindowSafelyFn: async () => {},
    countMatchingInPlayerInventoryFn: () => ({ matchingItems: 0, matchingSlots: [], freeSlots: 36, occupiedSlots: 0 }),
    locateReservedEnderChestFn: () => null
  })

  await runner.start({
    account: 'PlayerTwo',
    topology: 'one_to_one',
    mode: 'drain_once',
    enderChest: { enabled: false },
    sources: [{ shard: '10', chests: ['100 64 200'] }],
    targets: [{ shard: '10', chests: ['200 70 300'] }]
  })

  await enteredLoading

  const t0 = Date.now()
  const stopped = await runner.safeStop()
  const elapsedMs = Date.now() - t0

  assert.ok(elapsedMs < 500, `expected safeStop < 500ms, got ${elapsedMs}ms`)
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.lastError, null)
  assert.equal(runner.isRunning(), false)
})

test('deliveryRunner resolves account: default to user-configured defaultAccount', async t => {
  const mkShulkers = n => Array.from({ length: n }, () => ({ name: 'shulker_box', filled: true }))
  const chests = new Map([
    ['100,64,200', mkShulkers(1)],
    ['200,70,300', []]
  ])
  const targetCapacities = new Map([['200,70,300', 54]])
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deliverybot-defacct-'))
  t.after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }))

  setDefaultAccount('PlayerTwo', { runtimeRoot })

  let seenSelector = null
  const bot = new EventEmitter()
  bot.entity = { position: { x: 100, y: 64, z: 200 } }
  bot.game = { dimension: 'overworld' }
  bot.inventory = { slots: new Array(45).fill(null) }

  const runner = createDeliveryRunner({
    runtimeRoot,
    sleep: async () => {},
    getMcDataFn: () => ({}),
    resolveAccountConnectionFn: selector => {
      seenSelector = selector
      return {
        account: { id: 'default', name: selector },
        connection: { host: 'localhost', port: 25565 }
      }
    },
    acquireAccountLockFn: async () => ({ release: () => true }),
    createBotSessionFn: () => ({
      connect: async () => bot,
      disconnect: async () => {},
      getBot: () => bot,
      getShardObservation: () => ({ shard: '108', confirmed: true }),
      travelToEndpoint: async () => {}
    }),
    openChestWindowFn: async (_bot, chestPos) => ({ chestKey: `${chestPos.x},${chestPos.y},${chestPos.z}` }),
    closeWindowSafelyFn: async () => {},
    inspectContainerLiveFn: win => ({
      matchingCount: (chests.get(win.chestKey) || []).length,
      emptySlots: Math.max(0, (targetCapacities.get(win.chestKey) ?? 54) - (chests.get(win.chestKey) || []).length)
    }),
    countMatchingInPlayerInventoryFn: () => {
      const matchingSlots = []
      let freeSlots = 0
      for (let s = 9; s <= 44; s++) {
        if (!bot.inventory.slots[s]) freeSlots++
        else matchingSlots.push({ slot: s, name: 'shulker_box', count: 1 })
      }
      return { matchingItems: matchingSlots.length, matchingSlots, freeSlots, occupiedSlots: matchingSlots.length }
    },
    withdrawFromContainerFn: async (_bot, win) => {
      const list = chests.get(win.chestKey) || []
      let took = 0
      while (list.length > 0) {
        const free = bot.inventory.slots.findIndex((v, i) => i >= 9 && i <= 44 && !v)
        if (free === -1) break
        bot.inventory.slots[free] = list.shift()
        took++
      }
      return { transferred: took, noSpace: false, containerEmpty: list.length === 0 }
    },
    depositToContainerFn: async (_bot, win) => {
      const list = chests.get(win.chestKey) || []
      let put = 0
      for (let s = 9; s <= 44; s++) {
        if (!bot.inventory.slots[s]) continue
        list.push(bot.inventory.slots[s])
        bot.inventory.slots[s] = null
        put++
      }
      return { transferred: put, containerFull: false, playerRemainingMatching: 0 }
    },
    locateReservedEnderChestFn: () => null
  })

  await runner.start({
    account: 'default',
    topology: 'one_to_one',
    mode: 'drain_once',
    enderChest: { enabled: false },
    hopperOptions: { sourceEmptyConfirmCount: 1, sourceRefillWaitMs: 1, targetDrainWaitMs: 1 },
    sources: [{ shard: '10', chests: ['100 64 200'] }],
    targets: [{ shard: '10', chests: ['200 70 300'] }]
  })

  for (let i = 0; i < 100 && runner.isRunning(); i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  const snap = runner.getSnapshot()
  assert.equal(snap.status, 'completed')
  assert.equal(seenSelector, 'PlayerTwo')
  assert.equal(snap.accountName, 'PlayerTwo')
})

test('deliveryRunner stops at exact 2 double chests (108) with 28 free slots + 27 ender chest in fill_target and target_count without overflow', async t => {
  const mkShulkers = n => Array.from({ length: n }, () => ({ name: 'shulker_box', filled: true }))
  const chests = new Map([
    ['100,64,200', mkShulkers(300)],
    ['200,70,300', []],
    ['204,70,300', []]
  ])
  // Simulate hopper-draining targets that never become full
  const targetCapacities = new Map([
    ['200,70,300', 500],
    ['204,70,300', 500]
  ])

  const { bot, enderItems, runner } = buildMockRunnerHarness(t, { chests, targetCapacities })
  // Occupy 7 hotbar slots with tools/food -> exactly 28 free main slots (+ 27 ender = 55/trip)
  for (let s = 37; s <= 43; s++) {
    bot.inventory.slots[s] = { name: 'cooked_beef', count: 16 }
  }

  await runner.start({
    account: 'PlayerOne',
    topology: 'one_to_many',
    mode: 'fill_target',
    quantity: { unit: 'double_chests', rawAmount: 2 },
    hopperOptions: { sourceEmptyConfirmCount: 1, targetFullConfirmCount: 2, sourceRefillWaitMs: 1, targetDrainWaitMs: 1 },
    sources: [{ shard: '108', chests: ['100 64 200'] }],
    targets: [{ shard: '68', chests: ['200 70 300', '204 70 300'] }]
  })

  for (let i = 0; i < 200 && runner.isRunning(); i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  const snap = runner.getSnapshot()
  assert.equal(snap.status, 'completed')
  assert.equal(snap.lastOutcome, 'completed_target_count')
  assert.equal(snap.deliveredCount, 108)
  assert.equal(snap.tripsCompleted, 2)
  assert.equal(snap.carriedMainCount, 0)
  assert.equal(snap.carriedEnderCount, 0)
  assert.equal(enderItems.length, 0)
  assert.equal(chests.get('200,70,300').length + chests.get('204,70,300').length, 108)
  assert.equal(chests.get('100,64,200').length, 300 - 108)
})

test('deliveryRunner never overflows target_count even if extra matching items already exist in ender chest', async t => {
  const mkShulkers = n => Array.from({ length: n }, () => ({ name: 'shulker_box', filled: true }))
  const chests = new Map([
    ['100,64,200', mkShulkers(100)],
    ['200,70,300', []]
  ])
  const targetCapacities = new Map([['200,70,300', 500]])

  const { enderItems, runner } = buildMockRunnerHarness(t, { chests, targetCapacities })
  // Pre-seed 10 matching shulkers already sitting inside the ender chest before start
  enderItems.push(...mkShulkers(10))

  await runner.start({
    account: 'PlayerOne',
    topology: 'one_to_one',
    mode: 'target_count',
    quantity: { unit: 'items', rawAmount: 40 },
    hopperOptions: { sourceEmptyConfirmCount: 1, targetFullConfirmCount: 1, sourceRefillWaitMs: 1, targetDrainWaitMs: 1 },
    sources: [{ shard: '108', chests: ['100 64 200'] }],
    targets: [{ shard: '68', chests: ['200 70 300'] }]
  })

  for (let i = 0; i < 200 && runner.isRunning(); i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  const snap = runner.getSnapshot()
  assert.equal(snap.status, 'completed')
  assert.equal(snap.lastOutcome, 'completed_target_count')
  assert.equal(snap.deliveredCount, 40)
  assert.equal(chests.get('200,70,300').length, 40)
})
