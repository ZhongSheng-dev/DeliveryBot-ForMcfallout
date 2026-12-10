'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')

const queueStore = require('../lib/config/queueStore')
const { createDeliveryRunner } = require('../lib/scheduler/deliveryRunner')
const { sendDiscordNotification } = require('../lib/notifications/discordWebhook')

function makeItems (name, count) {
  return Array.from({ length: count }, () => ({ name, count: 1 }))
}

function createMultiJobHarness (t, { chests, capacities, connectFailOnce = false, onOpenChest = null }) {
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deliverybot-queue-'))
  t.after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }))

  const bot = new EventEmitter()
  bot.entity = { position: { x: 100, y: 64, z: 200 } }
  bot.game = { dimension: 'overworld' }
  bot.inventory = { slots: new Array(45).fill(null) }
  bot.inventory.slots[36] = { name: 'ender_chest', count: 1 }

  const enderItems = []
  let connectCount = 0
  let kickOnceDone = false
  const notifications = []

  const matches = (item, filter) => {
    if (!item || item.name === 'ender_chest') return false
    if (!filter || filter.mode === 'filled_shulker_box') {
      return item.name === 'shulker_box' || item.name.endsWith('_shulker_box')
    }
    return (filter.customItemIds || []).includes(item.name)
  }

  const runner = createDeliveryRunner({
    runtimeRoot,
    sleep: async () => {},
    getMcDataFn: () => ({}),
    sendNotificationFn: async (type, details) => {
      notifications.push({ type, details })
      return { sent: true }
    },
    resolveAccountConnectionFn: () => ({
      account: { id: 'default', name: 'PlayerOne' },
      connection: { host: 'localhost', port: 25565 }
    }),
    acquireAccountLockFn: async () => ({ release: () => true }),
    createBotSessionFn: () => ({
      connect: async () => {
        connectCount++
        return bot
      },
      disconnect: async () => {},
      getBot: () => bot,
      getShardObservation: () => ({ shard: '10', confirmed: true }),
      travelToEndpoint: async () => {}
    }),
    openChestWindowFn: async (_bot, chestPos, opts) => {
      const key = `${chestPos.x},${chestPos.y},${chestPos.z}`
      if (connectFailOnce && !kickOnceDone) {
        kickOnceDone = true
        throw Object.assign(new Error('kicked: temp_disconnect'), { code: 'kicked', kickReasonText: 'temp_disconnect' })
      }
      if (onOpenChest) await onOpenChest(key, opts)
      return { chestKey: key }
    },
    closeWindowSafelyFn: async () => {},
    inspectContainerLiveFn: (win, { itemFilter }) => {
      const list = chests.get(win.chestKey) || []
      const cap = capacities.get(win.chestKey) ?? 54
      const matchingCount = list.filter(it => matches(it, itemFilter)).length
      return { matchingCount, emptySlots: Math.max(0, cap - list.length) }
    },
    countMatchingInPlayerInventoryFn: (_bot, itemFilter) => {
      const matchingSlots = []
      let freeSlots = 0
      for (let s = 9; s <= 44; s++) {
        if (s === 36) continue
        const it = bot.inventory.slots[s]
        if (!it) freeSlots++
        else if (matches(it, itemFilter)) matchingSlots.push({ slot: s, name: it.name, count: 1 })
      }
      return { matchingItems: matchingSlots.length, matchingSlots, freeSlots, occupiedSlots: 35 - freeSlots }
    },
    withdrawFromContainerFn: async (_bot, win, { itemFilter, maxItems }) => {
      const list = chests.get(win.chestKey) || []
      let took = 0
      for (let i = 0; i < list.length && took < maxItems;) {
        if (!matches(list[i], itemFilter)) { i++; continue }
        const free = bot.inventory.slots.findIndex((v, idx) => idx >= 9 && idx <= 44 && idx !== 36 && !v)
        if (free === -1) break
        bot.inventory.slots[free] = list.splice(i, 1)[0]
        took++
      }
      return { transferred: took, noSpace: false, containerEmpty: list.length === 0 }
    },
    depositToContainerFn: async (_bot, win, { itemFilter }) => {
      const list = chests.get(win.chestKey) || []
      const cap = capacities.get(win.chestKey) ?? 54
      let put = 0
      for (let s = 9; s <= 44; s++) {
        if (s === 36) continue
        const it = bot.inventory.slots[s]
        if (!it || !matches(it, itemFilter)) continue
        if (list.length >= cap) break
        list.push(it)
        bot.inventory.slots[s] = null
        put++
      }
      return { transferred: put, containerFull: list.length >= cap, playerRemainingMatching: 0 }
    },
    locateReservedEnderChestFn: () => ({ slot: 36, item: bot.inventory.slots[36], inHotbar: true }),
    stashToEnderChestFn: async (_bot, { itemFilter, maxItems }) => {
      let stashed = 0
      for (let s = 9; s <= 44 && stashed < maxItems && enderItems.length < 27; s++) {
        if (s === 36) continue
        const it = bot.inventory.slots[s]
        if (!it || !matches(it, itemFilter)) continue
        enderItems.push(it)
        bot.inventory.slots[s] = null
        stashed++
      }
      const matchingInEnder = enderItems.filter(it => matches(it, itemFilter)).length
      return { ok: true, stashed, enderFull: enderItems.length >= 27, enderMatchingCount: matchingInEnder, enderEmptySlots: 27 - enderItems.length }
    },
    retrieveFromEnderChestFn: async (_bot, { itemFilter, maxItems }) => {
      let retrieved = 0
      for (let i = 0; i < enderItems.length && retrieved < maxItems;) {
        if (!matches(enderItems[i], itemFilter)) { i++; continue }
        const free = bot.inventory.slots.findIndex((v, idx) => idx >= 9 && idx <= 44 && idx !== 36 && !v)
        if (free === -1) break
        bot.inventory.slots[free] = enderItems.splice(i, 1)[0]
        retrieved++
      }
      const remaining = enderItems.filter(it => matches(it, itemFilter)).length
      return { ok: true, retrieved, enderRemainingMatching: remaining, enderEmptySlots: 27 - enderItems.length }
    }
  })

  return {
    runtimeRoot,
    bot,
    enderItems,
    runner,
    notifications,
    getConnectCount: () => connectCount
  }
}

test('queue runs Job 1 -> Job 2 sequentially on ONE connection and returns leftover to last emptied source chest', async t => {
  // Job 1: fill_target (target capacity = 5). Source 1 has 10 shulkers -> empties? No, let's make Source 1 have 4 (emptied!) and Source 2 have 6 -> bot picks 10, fills target (5), leftover 5 MUST return to Source 1 (last emptied)!
  // Job 2: custom_items stone (3 items) from separate coords -> zero mixing!
  const chests = new Map([
    ['100,64,200', makeItems('shulker_box', 4)], // Job 1 src 1 -> will be emptied first
    ['104,64,200', makeItems('shulker_box', 6)], // Job 1 src 2 -> will be emptied second (lastEmptied!)
    ['200,70,300', []], // Job 1 target (cap 5)
    ['300,64,400', makeItems('stone', 3)], // Job 2 src
    ['310,64,400', []] // Job 2 target
  ])
  const capacities = new Map([
    ['100,64,200', 54],
    ['104,64,200', 54],
    ['200,70,300', 5],
    ['300,64,400', 54],
    ['310,64,400', 54]
  ])

  const h = createMultiJobHarness(t, { chests, capacities })

  queueStore.addJob({
    name: '工作1 界伏盒',
    config: {
      account: 'PlayerOne',
      topology: 'many_to_one',
      mode: 'fill_target',
      enderChest: { enabled: false },
      hopperOptions: { sourceEmptyConfirmCount: 1, targetFullConfirmCount: 1, sourceRefillWaitMs: 1, targetDrainWaitMs: 1, maxTargetFullWaitMs: 5 },
      sources: [{ shard: '10', chests: ['100 64 200', '104 64 200'] }],
      targets: [{ shard: '10', chests: ['200 70 300'] }]
    }
  }, { runtimeRoot: h.runtimeRoot })

  queueStore.addJob({
    name: '工作2 石頭',
    config: {
      account: 'PlayerOne',
      topology: 'one_to_one',
      mode: 'drain_once',
      itemFilter: { mode: 'custom_items', customItemIds: ['stone'] },
      enderChest: { enabled: false },
      hopperOptions: { sourceEmptyConfirmCount: 1, targetFullConfirmCount: 1, sourceRefillWaitMs: 1, targetDrainWaitMs: 1 },
      sources: [{ shard: '10', chests: ['300 64 400'] }],
      targets: [{ shard: '10', chests: ['310 64 400'] }]
    }
  }, { runtimeRoot: h.runtimeRoot })

  await h.runner.startQueue()
  for (let i = 0; i < 200 && h.runner.isRunning(); i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  const snap = h.runner.getSnapshot()
  assert.equal(snap.status, 'completed')
  assert.equal(snap.lastOutcome, 'queue_completed')
  // Single connection reused across Job 1 and Job 2!
  assert.equal(h.getConnectCount(), 1)
  // Job 1 target full (5), leftover 5 returned to last emptied source chest (104,64,200)!
  assert.equal(chests.get('200,70,300').length, 5)
  assert.equal(chests.get('104,64,200').length, 5)
  assert.equal(chests.get('100,64,200').length, 0)
  // Job 2 moved all 3 stone cleanly without mixing
  assert.equal(chests.get('310,64,400').length, 3)
  assert.equal(chests.get('300,64,400').length, 0)
  // Queue statuses persisted as completed
  const q = queueStore.getQueue({ runtimeRoot: h.runtimeRoot })
  assert.equal(q.jobs[0].status, 'completed')
  assert.equal(q.jobs[1].status, 'completed')
  assert.ok(h.notifications.some(n => n.type === 'queue_completed'))
})

test('custom dumpEndpoint receives leftover from BOTH main inventory and ender chest', async t => {
  // Source has 45 shulkers -> bot picks 35 main + stashes 27 to ender + refills 10 main = 45 total.
  // Target only fits 10 -> 0 main left after unloading 10? Wait: 18 main left + 27 ender = 45 - 10 = 35 leftover!
  // User specified dumpEndpoint at 500,64,500 -> all 35 (both main & ender) must be deposited into dumpEndpoint!
  const chests = new Map([
    ['100,64,200', makeItems('shulker_box', 45)],
    ['200,70,300', []],
    ['500,64,500', []]
  ])
  const capacities = new Map([
    ['100,64,200', 54],
    ['200,70,300', 10],
    ['500,64,500', 54]
  ])

  const h = createMultiJobHarness(t, { chests, capacities })

  queueStore.addJob({
    name: '指定暫放箱收尾測試',
    config: {
      account: 'PlayerOne',
      topology: 'one_to_one',
      mode: 'fill_target',
      enderChest: { enabled: true },
      hopperOptions: { sourceEmptyConfirmCount: 1, targetFullConfirmCount: 1, sourceRefillWaitMs: 1, targetDrainWaitMs: 1, maxTargetFullWaitMs: 5 },
      leftover: {
        policy: 'auto',
        dumpEndpoint: { shard: '10', travelType: 'homes', travelTarget: 'dump', chests: ['500 64 500'] }
      },
      sources: [{ shard: '10', chests: ['100 64 200'] }],
      targets: [{ shard: '10', chests: ['200 70 300'] }]
    }
  }, { runtimeRoot: h.runtimeRoot })

  await h.runner.startQueue()
  for (let i = 0; i < 200 && h.runner.isRunning(); i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  const snap = h.runner.getSnapshot()
  assert.equal(snap.status, 'completed')
  assert.equal(chests.get('200,70,300').length, 10)
  assert.equal(chests.get('500,64,500').length, 35)
  assert.equal(h.enderItems.length, 0)
  assert.equal(snap.carriedMainCount, 0)
  assert.equal(snap.carriedEnderCount, 0)
})

test('preflight mixing guard stops queue when unknown matching items are already in inventory', async t => {
  const chests = new Map([
    ['100,64,200', makeItems('stone', 5)],
    ['200,70,300', []]
  ])
  const capacities = new Map([['100,64,200', 54], ['200,70,300', 54]])
  const h = createMultiJobHarness(t, { chests, capacities })

  // Pre-seed unexpected stone in player inventory before queue starts!
  h.bot.inventory.slots[9] = { name: 'stone', count: 1 }

  queueStore.addJob({
    name: '混料防護測試',
    config: {
      account: 'PlayerOne',
      topology: 'one_to_one',
      mode: 'drain_once',
      itemFilter: { mode: 'custom_items', customItemIds: ['stone'] },
      enderChest: { enabled: false },
      sources: [{ shard: '10', chests: ['100 64 200'] }],
      targets: [{ shard: '10', chests: ['200 70 300'] }]
    }
  }, { runtimeRoot: h.runtimeRoot })

  await h.runner.startQueue()
  for (let i = 0; i < 200 && h.runner.isRunning(); i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  const snap = h.runner.getSnapshot()
  assert.equal(snap.status, 'error')
  assert.equal(snap.lastError.code, 'preflight_mixing_risk')
  assert.equal(chests.get('200,70,300').length, 0)
})

test('auto-reconnect recovers from transient kick and completes task, plus dryRun inspects without transferring', async t => {
  const chests = new Map([
    ['100,64,200', makeItems('shulker_box', 4)],
    ['200,70,300', []]
  ])
  const capacities = new Map([['100,64,200', 54], ['200,70,300', 54]])
  const h = createMultiJobHarness(t, { chests, capacities, connectFailOnce: true })

  const cfg = {
    account: 'PlayerOne',
    topology: 'one_to_one',
    mode: 'drain_once',
    enderChest: { enabled: false },
    hopperOptions: { sourceEmptyConfirmCount: 1, targetFullConfirmCount: 1, sourceRefillWaitMs: 1, targetDrainWaitMs: 1 },
    sources: [{ shard: '10', chests: ['100 64 200'] }],
    targets: [{ shard: '10', chests: ['200 70 300'] }]
  }

  await h.runner.start(cfg, {
    autoReconnect: { enabled: true, maxRetries: 2, delaysMs: [5, 10] }
  })
  for (let i = 0; i < 200 && h.runner.isRunning(); i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  const snap = h.runner.getSnapshot()
  assert.equal(snap.status, 'completed')
  assert.equal(snap.deliveredCount, 4)
  assert.equal(h.getConnectCount(), 2) // 1 initial + 1 auto-reconnect

  // Dry-run inspects chests without moving items
  const chestsDry = new Map([
    ['100,64,200', makeItems('shulker_box', 7)],
    ['200,70,300', makeItems('shulker_box', 2)]
  ])
  const hDry = createMultiJobHarness(t, { chests: chestsDry, capacities })
  const report = await hDry.runner.dryRun(cfg)
  assert.equal(report.ok, true)
  assert.equal(report.sources[0].matchingCount, 7)
  assert.equal(report.targets[0].emptySlots, 52)
  // Zero items moved during dry-run
  assert.equal(chestsDry.get('100,64,200').length, 7)
  assert.equal(chestsDry.get('200,70,300').length, 2)
})

test('queueStore detects endless mode ordering error and adjacent filter overlap warning, and Discord webhook posts payload', async t => {
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deliverybot-qwarn-'))
  t.after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }))

  queueStore.addJob({
    name: '長期掛機工作',
    config: {
      topology: 'one_to_one',
      mode: 'continuous_watch',
      sources: [{ shard: '10', chests: ['100 64 200'] }],
      targets: [{ shard: '10', chests: ['200 70 300'] }]
    }
  }, { runtimeRoot })
  queueStore.addJob({
    name: '第二個界伏盒工作',
    config: {
      topology: 'one_to_one',
      mode: 'drain_once',
      sources: [{ shard: '10', chests: ['110 64 200'] }],
      targets: [{ shard: '10', chests: ['210 70 300'] }]
    }
  }, { runtimeRoot })

  const q = queueStore.getQueue({ runtimeRoot })
  const warnings = queueStore.analyzeQueueWarnings(q)
  assert.ok(warnings.some(w => w.code === 'endless_mode_blocks_next_job' && w.severity === 'error'))
  assert.ok(warnings.some(w => w.code === 'adjacent_filter_overlap' && w.severity === 'warn'))

  // Discord Webhook mock test
  let sentBody = null
  const webhookRes = await sendDiscordNotification('queue_completed', {
    accountName: 'PlayerOne',
    deliveredCount: 108,
    tripsCompleted: 2,
    outcome: 'queue_completed'
  }, {
    webhookUrl: 'https://discord.com/api/webhooks/123/abc',
    fetchFn: async (_url, init) => {
      sentBody = JSON.parse(init.body)
      return { ok: true, status: 204 }
    }
  })
  assert.equal(webhookRes.sent, true)
  assert.equal(sentBody.username, 'DeliveryBot')
  assert.equal(sentBody.embeds[0].title, '工作佇列全部完成')
})

test('stopAfterHandoff returns carried items cleanly before disconnecting', async t => {
  const chests = new Map([
    ['100,64,200', makeItems('shulker_box', 10)],
    ['200,70,300', []],
    ['500,64,500', []]
  ])
  const capacities = new Map([
    ['100,64,200', 54],
    ['200,70,300', 54],
    ['500,64,500', 54]
  ])

  let triggered = false
  let triggerStop = null
  const readyToStop = new Promise(resolve => { triggerStop = resolve })
  const h = createMultiJobHarness(t, {
    chests,
    capacities,
    onOpenChest: async (key, opts) => {
      if (key === '200,70,300' && !triggered) {
        triggered = true
        triggerStop()
        await new Promise((_resolve, reject) => {
          const abortErr = () => Object.assign(new Error('operation_aborted'), { code: 'operation_aborted' })
          if (opts?.signal?.aborted) return reject(abortErr())
          opts?.signal?.addEventListener?.('abort', () => reject(abortErr()), { once: true })
        })
      }
    }
  })

  await h.runner.start({
    account: 'PlayerOne',
    topology: 'one_to_one',
    mode: 'drain_once',
    enderChest: { enabled: false },
    leftover: {
      policy: 'auto',
      dumpEndpoint: { shard: '10', travelType: 'homes', travelTarget: 'dump', chests: ['500 64 500'] }
    },
    sources: [{ shard: '10', chests: ['100 64 200'] }],
    targets: [{ shard: '10', chests: ['200 70 300'] }]
  })

  await readyToStop
  const snap = await h.runner.stopAfterHandoff()
  assert.equal(snap.status, 'stopped')
  assert.equal(snap.lastError, null)
  assert.equal(snap.carriedMainCount, 0)
  // All 10 carried shulkers were returned to dumpEndpoint before disconnect!
  assert.equal(chests.get('500,64,500').length, 10)
  assert.equal(chests.get('200,70,300').length, 0)
})

test('starting a new task clears logs from the previous run', async t => {
  const chests = new Map([
    ['100,64,200', makeItems('shulker_box', 2)],
    ['200,70,300', []]
  ])
  const capacities = new Map([['100,64,200', 54], ['200,70,300', 54]])
  const h = createMultiJobHarness(t, { chests, capacities })

  const cfg = {
    account: 'PlayerOne',
    topology: 'one_to_one',
    mode: 'drain_once',
    enderChest: { enabled: false },
    hopperOptions: { sourceEmptyConfirmCount: 1, targetFullConfirmCount: 1, sourceRefillWaitMs: 1, targetDrainWaitMs: 1 },
    sources: [{ shard: '10', chests: ['100 64 200'] }],
    targets: [{ shard: '10', chests: ['200 70 300'] }]
  }

  await h.runner.start(cfg)
  for (let i = 0; i < 100 && h.runner.isRunning(); i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const run1Logs = h.runner.getSnapshot().logs
  assert.ok(run1Logs.some(l => l.message.includes('來源箱 #1 取得 2 單位')))

  // Start second run with empty source -> old run's log entries must NOT remain!
  await h.runner.start(cfg)
  for (let i = 0; i < 100 && h.runner.isRunning(); i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const run2Logs = h.runner.getSnapshot().logs
  assert.equal(run2Logs.some(l => l.message.includes('來源箱 #1 取得 2 單位')), false)
  assert.ok(run2Logs.some(l => l.message.includes('準備啟動任務')))
})

test('completed_target_full with unreturnable leftover stays completed (not error) when last job in queue', async t => {
  // Source starts with 10 shulkers; capacity 10. Simulate hopper refilling source back to full before handoff!
  const chests = new Map([
    ['100,64,200', makeItems('shulker_box', 10)],
    ['200,70,300', []]
  ])
  const capacities = new Map([
    ['100,64,200', 10],
    ['200,70,300', 4]
  ])

  let refilledSource = false
  const h = createMultiJobHarness(t, {
    chests,
    capacities,
    onOpenChest: async key => {
      // Once bot arrives at target chest, hoppers refill source chest completely full!
      if (key === '200,70,300' && !refilledSource) {
        refilledSource = true
        chests.set('100,64,200', makeItems('shulker_box', 10))
      }
    }
  })

  queueStore.addJob({
    name: '滿箱但來源回補滿',
    config: {
      account: 'PlayerOne',
      topology: 'one_to_one',
      mode: 'fill_target',
      enderChest: { enabled: false },
      hopperOptions: { sourceEmptyConfirmCount: 1, targetFullConfirmCount: 1, sourceRefillWaitMs: 1, targetDrainWaitMs: 1, maxTargetFullWaitMs: 5 },
      leftover: {
        policy: 'keep_if_next_job_same_filter',
        fallbackChain: ['return_any_source', 'stop_and_alert']
      },
      sources: [{ shard: '10', chests: ['100 64 200'] }],
      targets: [{ shard: '10', chests: ['200 70 300'] }]
    }
  }, { runtimeRoot: h.runtimeRoot })

  await h.runner.startQueue()
  for (let i = 0; i < 200 && h.runner.isRunning(); i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  const snap = h.runner.getSnapshot()
  assert.equal(snap.status, 'completed')
  assert.equal(snap.lastOutcome, 'queue_completed')
  assert.equal(snap.lastError, null)
  assert.ok(snap.lastWarning && snap.lastWarning.includes('主背包 6'))
  assert.equal(chests.get('200,70,300').length, 4)

  const q = queueStore.getQueue({ runtimeRoot: h.runtimeRoot })
  assert.equal(q.jobs[0].status, 'completed')
  assert.equal(q.jobs[0].stats.outcome, 'completed_target_full')
  assert.equal(q.jobs[0].stats.error, null)
  assert.ok(q.jobs[0].stats.warning && q.jobs[0].stats.warning.includes('主背包 6'))
  assert.ok(h.notifications.some(n => n.type === 'queue_completed'))
  assert.equal(h.notifications.some(n => n.type === 'task_error'), false)
})

test('completed_target_full with unreturnable leftover marks job completed and pauses queue before next job to prevent mixing', async t => {
  const chests = new Map([
    ['100,64,200', makeItems('shulker_box', 10)],
    ['200,70,300', []],
    ['300,64,400', makeItems('stone', 3)],
    ['310,64,400', []]
  ])
  const capacities = new Map([
    ['100,64,200', 10],
    ['200,70,300', 4],
    ['300,64,400', 54],
    ['310,64,400', 54]
  ])

  let refilledSource = false
  const h = createMultiJobHarness(t, {
    chests,
    capacities,
    onOpenChest: async key => {
      if (key === '200,70,300' && !refilledSource) {
        refilledSource = true
        chests.set('100,64,200', makeItems('shulker_box', 10))
      }
    }
  })

  queueStore.addJob({
    name: '工作1 滿箱殘留',
    config: {
      account: 'PlayerOne',
      topology: 'one_to_one',
      mode: 'fill_target',
      enderChest: { enabled: false },
      hopperOptions: { sourceEmptyConfirmCount: 1, targetFullConfirmCount: 1, sourceRefillWaitMs: 1, targetDrainWaitMs: 1, maxTargetFullWaitMs: 5 },
      sources: [{ shard: '10', chests: ['100 64 200'] }],
      targets: [{ shard: '10', chests: ['200 70 300'] }]
    }
  }, { runtimeRoot: h.runtimeRoot })

  queueStore.addJob({
    name: '工作2 後續任務',
    config: {
      account: 'PlayerOne',
      topology: 'one_to_one',
      mode: 'drain_once',
      itemFilter: { mode: 'custom_items', customItemIds: ['stone'] },
      enderChest: { enabled: false },
      sources: [{ shard: '10', chests: ['300 64 400'] }],
      targets: [{ shard: '10', chests: ['310 64 400'] }]
    }
  }, { runtimeRoot: h.runtimeRoot })

  await h.runner.startQueue()
  for (let i = 0; i < 200 && h.runner.isRunning(); i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  const snap = h.runner.getSnapshot()
  assert.equal(snap.status, 'stopped')
  assert.equal(snap.lastOutcome, 'stopped_leftover_remaining')
  assert.equal(snap.lastError, null)
  assert.ok(snap.lastWarning && snap.lastWarning.includes('主背包 6'))

  const q = queueStore.getQueue({ runtimeRoot: h.runtimeRoot })
  assert.equal(q.jobs[0].status, 'completed')
  assert.equal(q.jobs[0].stats.outcome, 'completed_target_full')
  assert.equal(q.jobs[0].stats.error, null)
  assert.equal(q.jobs[1].status, 'pending')
  assert.equal(chests.get('310,64,400').length, 0)
  assert.ok(h.notifications.some(n => n.type === 'handoff_alert'))
  assert.equal(h.notifications.some(n => n.type === 'task_error'), false)
})
