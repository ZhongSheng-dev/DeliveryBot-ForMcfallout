'use strict'

const fs = require('node:fs')
const path = require('node:path')
const {
  DEFAULT_RUNTIME_ROOT,
  listAccounts,
  resolveAccountConnection,
  acquireAccountLock
} = require('../lib/auth/accountManager')
const { createBotSession } = require('../lib/connection/shardTravel')
const { isBotAirborne } = require('../lib/connection/flightNavigator')
const {
  ALL_STRATEGIES,
  toNotchianPitch,
  findSafeNearbySolidBlock,
  findNearestClickableBlock,
  probeEnderChestOpen
} = require('../lib/inventory/enderChestProbe')

function printHelp () {
  process.stdout.write(`DeliveryBot - McFallout Ender Chest Sneak+Left-Click Probe

Usage:
  node scripts/probe-enderchest-open.js [options]

Options:
  --account <id|name>       Account selector ('default', 64-hex id, or game name; default: 'default')
  --list-accounts           List available cached accounts and exit
  --shard <1..109>          Target shard to switch to via /ts before probing
  --home <name>             Travel to /homes <name> after shard check
  --warp <name>             Travel to /warp <name> after shard check
  --dimension <dim>         Expected dimension (default: overworld)
  --host <host>             Override server host
  --port <port>             Override server port
  --strategy <name|all>     Strategy: all | ${ALL_STRATEGIES.join(' | ')}
  --allow-block-click       Include hold_sneak_left_click_block when --strategy is all
  --wait-ms <ms>            Wait time per strategy in ms (default: 2500)
  --force                   Bypass DeliveryBot account lock check
  --help, -h                Show this help
`)
}

function parseArgs (argv) {
  const opts = {
    account: 'default',
    listAccounts: false,
    shard: null,
    home: null,
    warp: null,
    dimension: 'overworld',
    host: null,
    port: null,
    strategy: 'all',
    allowBlockClick: false,
    waitMs: 2500,
    force: false,
    help: false
  }

  const nextValue = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`)
    return argv[i + 1]
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--list-accounts') opts.listAccounts = true
    else if (arg === '--allow-block-click') opts.allowBlockClick = true
    else if (arg === '--force') opts.force = true
    else if (arg === '--account') opts.account = nextValue(i++, arg)
    else if (arg === '--shard') opts.shard = nextValue(i++, arg)
    else if (arg === '--home') opts.home = nextValue(i++, arg)
    else if (arg === '--warp') opts.warp = nextValue(i++, arg)
    else if (arg === '--dimension') opts.dimension = nextValue(i++, arg)
    else if (arg === '--host') opts.host = nextValue(i++, arg)
    else if (arg === '--port') {
      const p = Number(nextValue(i++, arg))
      if (!Number.isSafeInteger(p) || p < 1 || p > 65535) throw new Error(`Invalid port: ${p}`)
      opts.port = p
    } else if (arg === '--strategy') opts.strategy = nextValue(i++, arg)
    else if (arg === '--wait-ms') {
      const ms = Number(nextValue(i++, arg))
      if (!Number.isSafeInteger(ms) || ms < 100 || ms > 15000) throw new Error(`Invalid wait-ms: ${ms}`)
      opts.waitMs = ms
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return opts
}

function saveReport (report) {
  fs.mkdirSync(DEFAULT_RUNTIME_ROOT, { recursive: true })
  const outPath = path.join(DEFAULT_RUNTIME_ROOT, 'probe-enderchest-result.json')
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
  return outPath
}

async function main () {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }

  if (opts.listAccounts) {
    const accounts = await listAccounts({ runtimeRoot: DEFAULT_RUNTIME_ROOT })
    for (const acc of accounts) {
      const conflict = acc.conflictReason ? ` [conflict: ${acc.conflictReason}]` : ''
      process.stdout.write(`${acc.name} (${acc.id}, source:${acc.source || 'external'})${conflict}\n`)
    }
    return
  }

  const { account, connection } = resolveAccountConnection(opts.account, {
    runtimeRoot: DEFAULT_RUNTIME_ROOT,
    host: opts.host,
    port: opts.port
  })

  process.stdout.write(`Resolved account: ${account.name} (${account.id.slice(0, 12)})\n`)
  process.stdout.write(`Target server: ${connection.host}:${connection.port} (${connection.version})\n`)

  const lockHandle = await acquireAccountLock(account, {
    runtimeRoot: DEFAULT_RUNTIME_ROOT,
    purpose: 'probe_enderchest',
    force: opts.force
  })

  const session = createBotSession(connection, {
    onLog: msg => process.stdout.write(`[travel] ${msg}\n`),
    onDevicePrompt: prompt => {
      if (prompt) {
        process.stdout.write(`Microsoft login URL: ${prompt.verificationUrl} | Code: ${prompt.userCode}\n`)
      }
    }
  })

  let cleanedUp = false
  const cleanup = async () => {
    if (cleanedUp) return
    cleanedUp = true
    try { await session.disconnect() } catch {}
    lockHandle.release()
  }

  const onSigint = () => {
    process.stdout.write('\nInterrupted, disconnecting safely...\n')
    cleanup().finally(() => process.exit(130))
  }
  process.once('SIGINT', onSigint)

  try {
    process.stdout.write('Connecting to server...\n')
    const bot = await session.connect()

    const crouchFlagsObserved = []
    bot._client?.on?.('entity_metadata', pkt => {
      if (bot.entity && pkt?.entityId === bot.entity.id && Array.isArray(pkt.metadata)) {
        for (const entry of pkt.metadata) {
          if (entry?.key === 0 && typeof entry.value === 'number') {
            crouchFlagsObserved.push({
              raw: entry.value,
              crouching: Boolean(entry.value & 0x02)
            })
          }
        }
      }
    })

    const initialShard = await session.waitForShard({ timeoutMs: 15000 }).catch(() => session.getShardObservation())
    process.stdout.write(`Spawned. Initial shard: ${initialShard.shard ?? 'unconfirmed'}\n`)

    // Wait up to 6000ms for BOTH server profile ready AND chunk loaded at bot position
    const readyDeadline = Date.now() + 6000
    while (Date.now() < readyDeadline) {
      const profileReady = session.getServerProfileObservation().ready
      const chunkLoaded = Boolean(bot.entity?.position && bot.blockAt?.(bot.entity.position) !== null)
      if (profileReady && chunkLoaded) break
      await new Promise(resolve => setTimeout(resolve, 100))
    }

    const chunkLoaded = Boolean(bot.entity?.position && bot.blockAt?.(bot.entity.position) !== null)
    const flightRes = await session.ensureFlightCapability({ engageFlight: isBotAirborne(bot) }).catch(() => null)
    const abilitiesState = session.getAbilitiesObservation()
    const isFlying = Boolean(abilitiesState.isFlying)
    process.stdout.write(`Server profile ready: ${session.getServerProfileObservation().ready}, chunkLoaded: ${chunkLoaded}, allowFlying: ${abilitiesState.allowFlying}, isFlying: ${isFlying}, flightCheckOk: ${flightRes?.ok ?? 'unknown'}\n`)

    let travelReceipt = null
    if (opts.home || opts.warp) {
      const targetShard = opts.shard || initialShard.shard
      if (!targetShard) throw new Error('Shard is required when using --home or --warp before tablist shard is confirmed')
      const travelType = opts.home ? 'homes' : 'warp'
      const travelTarget = opts.home || opts.warp
      travelReceipt = await session.travelToEndpoint({
        id: 'probe-target',
        shard: targetShard,
        travelType,
        travelTarget,
        dimension: opts.dimension,
        chests: [{ x: 0, y: 0, z: 0 }]
      })
      process.stdout.write(`Travel verified: shard=${travelReceipt.shard}, dimension=${travelReceipt.dimension}\n`)
    } else if (opts.shard) {
      travelReceipt = await session.ensureShard(opts.shard, { dimension: opts.dimension })
      process.stdout.write(`Shard verified: shard=${travelReceipt.targetShard}\n`)
    }

    const nearbySolidBlock = findSafeNearbySolidBlock(bot)
    const nearestAnyBlock = findNearestClickableBlock(bot)
    const initialCursorBlock = bot.blockAtCursor?.(5)?.name ?? null
    const initialYaw = bot.entity?.yaw ?? null
    const initialPitch = bot.entity?.pitch ?? null

    const latestAbilities = session.getAbilitiesObservation()
    process.stdout.write(`Running ender chest open probe (strategy=${opts.strategy}, waitMs=${opts.waitMs})...\n`)
    const probeResult = await probeEnderChestOpen(bot, {
      strategy: opts.strategy,
      allowBlockClick: opts.allowBlockClick,
      waitMs: opts.waitMs,
      abilitiesState: latestAbilities
    })

    const envDiag = {
      position: bot.entity?.position
        ? { x: Number(bot.entity.position.x.toFixed(2)), y: Number(bot.entity.position.y.toFixed(2)), z: Number(bot.entity.position.z.toFixed(2)) }
        : null,
      yaw: initialYaw,
      pitch: initialPitch,
      notchianPitch: initialPitch !== null ? Number(toNotchianPitch(initialPitch).toFixed(2)) : null,
      cursorBlock: initialCursorBlock,
      onGround: bot.entity?.onGround ?? null,
      airborne: isBotAirborne(bot),
      chunkLoaded,
      abilitiesFlags: latestAbilities?.flags ?? null,
      allowFlying: latestAbilities?.allowFlying ?? null,
      isFlying: latestAbilities?.isFlying ?? null,
      quickBarSlot: bot.quickBarSlot ?? null,
      heldItemName: bot.heldItem?.name ?? null,
      heldItemSlot: bot.heldItem?.slot ?? null,
      crouchMetadataObserved: crouchFlagsObserved.slice(0, 20),
      nearbySolidBlock: nearbySolidBlock
        ? {
            blockName: nearbySolidBlock.blockName,
            face: nearbySolidBlock.face,
            location: { x: nearbySolidBlock.location.x, y: nearbySolidBlock.location.y, z: nearbySolidBlock.location.z }
          }
        : null,
      nearestAnyBlock: nearestAnyBlock
        ? {
            blockName: nearestAnyBlock.blockName,
            face: nearestAnyBlock.face,
            location: { x: nearestAnyBlock.location.x, y: nearestAnyBlock.location.y, z: nearestAnyBlock.location.z }
          }
        : null
    }

    const report = {
      timestamp: new Date().toISOString(),
      accountName: account.name,
      accountId: account.id,
      shard: session.getShardObservation().shard,
      dimension: bot.game?.dimension || null,
      envDiag,
      travelReceipt,
      probeResult
    }
    const reportPath = saveReport(report)

    process.stdout.write(`Probe result: ok=${probeResult.ok}, reason=${probeResult.reason}, winningStrategy=${probeResult.winningStrategy}\n`)
    if (probeResult.openedWindow) {
      process.stdout.write(`Opened window: ${JSON.stringify(probeResult.openedWindow)}\n`)
    }
    process.stdout.write(`Report written to: ${reportPath}\n`)
    if (!probeResult.ok) process.exitCode = 1
  } finally {
    process.removeListener('SIGINT', onSigint)
    await cleanup()
  }
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`Error (${error.code || 'probe_failed'}): ${error.message}\n`)
    process.exitCode = 1
  })
}

module.exports = { parseArgs }
