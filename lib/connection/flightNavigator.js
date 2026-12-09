'use strict'

const { Vec3 } = require('vec3')

const PASSABLE_NAMES = new Set([
  'air',
  'cave_air',
  'void_air',
  'light',
  'water',
  'tripwire',
  'tripwire_hook',
  'kelp_plant',
  'kelp',
  'wheat',
  'potatoes',
  'carrots',
  'beetroots',
  'torch',
  'wall_torch',
  'soul_torch',
  'soul_wall_torch',
  'redstone_torch',
  'redstone_wall_torch',
  'lever',
  'redstone_wire',
  'repeater',
  'comparator',
  'rail',
  'powered_rail',
  'detector_rail',
  'activator_rail',
  'ladder',
  'vine',
  'glow_lichen',
  'scaffolding',
  'cobweb',
  'oak_wall_sign',
  'spruce_wall_sign',
  'birch_wall_sign',
  'jungle_wall_sign',
  'acacia_wall_sign',
  'dark_oak_wall_sign',
  'crimson_wall_sign',
  'warped_wall_sign'
])

const PASSABLE_SUFFIXES = Object.freeze([
  '_carpet',
  '_sign',
  '_hanging_sign',
  '_banner',
  '_button',
  '_pressure_plate'
])

const CARDINAL_OFFSETS = Object.freeze([
  { dx: 1, dy: 0, dz: 0 },
  { dx: -1, dy: 0, dz: 0 },
  { dx: 0, dy: 0, dz: 1 },
  { dx: 0, dy: 0, dz: -1 }
])

const MOVE_DIRS = Object.freeze([
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1]
])

const navError = (code, extra = {}) => {
  const { message, ...rest } = extra || {}
  return Object.assign(new Error(typeof message === 'string' && message ? message : code), { code, ...rest })
}

const FLIGHT_DENIED_RE = /沒有權限|權限不足|no permission|don't have permission|cannot fly|unable to fly|無法飛行|禁止飛行/i

function writeTickEndSafe (bot) {
  try {
    bot?._client?.write?.('tick_end', {})
  } catch {}
}

function isBotAirborne (bot) {
  if (!bot?.entity) return false
  if (bot._abilitiesState?.observed && bot._abilitiesState.isFlying === true) return true
  if (bot.entity.onGround === false) return true
  const pos = bot.entity.position
  if (typeof bot.blockAt === 'function' && pos && ['x', 'y', 'z'].every(axis => Number.isFinite(pos[axis]))) {
    try {
      const below = bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y - 0.1), Math.floor(pos.z)))
      if (below && isPassableBlock(below)) return true
    } catch {}
  }
  return false
}

async function ensureFlightCapability (bot, options = {}) {
  if (!bot) throw navError('bot_unavailable')
  const engageFlight = options.engageFlight === true
  const enableViaCommand = options.enableViaCommand !== false
  const waitAbilitiesMs = Number.isSafeInteger(options.waitAbilitiesMs) && options.waitAbilitiesMs >= 0
    ? options.waitAbilitiesMs
    : 1500
  const commandWaitMs = Number.isSafeInteger(options.commandWaitMs) && options.commandWaitMs >= 0
    ? options.commandWaitMs
    : 2500
  const pollIntervalMs = Number.isSafeInteger(options.pollIntervalMs) && options.pollIntervalMs > 0
    ? options.pollIntervalMs
    : 50
  const signal = options.signal || null
  const now = options.now || (() => Date.now())
  const customSleep = options.sleep || null
  const log = typeof options.log === 'function' ? options.log : null

  if (signal?.aborted) throw navError('flight_cancelled')

  const state = bot._abilitiesState || null
  const applyEngageFlight = () => {
    if (!engageFlight) return
    bot._client?.write?.('abilities', { flags: 2 })
    writeTickEndSafe(bot)
    if (bot.entity) bot.entity.onGround = false
    if (state) {
      state.isFlying = true
      if (Number.isInteger(state.flags)) state.flags |= 0x02
    }
  }

  // Legacy/mock bots without server abilities tracking
  if (!state) {
    applyEngageFlight()
    return {
      ok: true,
      allowFlying: true,
      isFlying: Boolean(engageFlight || bot.entity?.onGround === false),
      observed: false,
      assumed: true,
      toggledFly: false
    }
  }

  if (!state.observed && waitAbilitiesMs > 0) {
    const waitDeadline = now() + waitAbilitiesMs
    while (!state.observed && now() < waitDeadline) {
      if (signal?.aborted) throw navError('flight_cancelled')
      await cancellableNavSleep(Math.min(pollIntervalMs, Math.max(1, waitDeadline - now())), signal, customSleep)
    }
  }
  if (signal?.aborted) throw navError('flight_cancelled')

  let toggledFly = false
  let deniedChatText = null

  if (state.observed && !state.allowFlying && enableViaCommand && typeof bot.chat === 'function') {
    const onMessage = message => {
      try {
        const text = message?.toString?.().slice(0, 300).replace(/§[0-9a-fk-or]/gi, '').trim()
        if (text && FLIGHT_DENIED_RE.test(text)) {
          deniedChatText = text
        }
      } catch {}
    }
    bot.on?.('message', onMessage)
    try {
      log?.('偵測到尚未開啟飛行能力，執行 /fly 啟用飛行')
      bot.chat('/fly')
      const cmdDeadline = now() + commandWaitMs
      while (!state.allowFlying && !deniedChatText && now() < cmdDeadline) {
        if (signal?.aborted) throw navError('flight_cancelled')
        await cancellableNavSleep(Math.min(pollIntervalMs, Math.max(1, cmdDeadline - now())), signal, customSleep)
      }
      if (state.allowFlying) {
        toggledFly = true
        log?.('已透過 /fly 開啟飛行能力')
      }
    } finally {
      bot.off?.('message', onMessage)
    }
  }

  if (signal?.aborted) throw navError('flight_cancelled')

  if (state.observed && !state.allowFlying) {
    return {
      ok: false,
      allowFlying: false,
      isFlying: false,
      observed: true,
      assumed: false,
      toggledFly: false,
      reason: deniedChatText ? 'flight_permission_denied' : 'flight_not_allowed',
      chatHint: deniedChatText
    }
  }

  applyEngageFlight()
  return {
    ok: true,
    allowFlying: state.observed ? state.allowFlying : true,
    isFlying: Boolean(state.isFlying || engageFlight),
    observed: state.observed,
    assumed: !state.observed,
    toggledFly
  }
}

async function cancellableNavSleep (ms, signal, sleepFn = null) {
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

function isPassableBlock (block) {
  if (!block) return false
  const name = typeof block.name === 'string' ? block.name : ''
  if (PASSABLE_NAMES.has(name)) return true
  if (block.boundingBox === 'empty') return true
  if (PASSABLE_SUFFIXES.some(suffix => name.endsWith(suffix))) return true
  if (name === 'moss_carpet' || name === 'pale_moss_carpet') return true
  if (name.endsWith('_trapdoor') || name.endsWith('_fence_gate') || name.endsWith('_door')) {
    try {
      const props = block.getProperties?.() || {}
      if (props.open === true || props.open === 'true') return true
    } catch {}
  }
  if (name === 'snow') {
    if (Array.isArray(block.shapes) && block.shapes.length === 0) return true
    try {
      const layers = Number(block.getProperties?.().layers)
      if (Number.isFinite(layers) && layers <= 2) return true
    } catch {
      return false
    }
  }
  return false
}

function toVec3 (p) {
  return new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
}

function distanceToChestEye (botPos, chestPos) {
  if (!botPos || !chestPos) return Infinity
  const dx = botPos.x - (Math.floor(chestPos.x) + 0.5)
  const dy = (botPos.y + 1.62) - (Math.floor(chestPos.y) + 0.5)
  const dz = botPos.z - (Math.floor(chestPos.z) + 0.5)
  return Math.sqrt(dx * dx + dy * dy + dz * dz)
}

function isWithinInteractRadius (botPos, chestPos, radius = 4.5) {
  return distanceToChestEye(botPos, chestPos) <= radius
}

function isAboveFenceOrWall (bot, x, y, z) {
  if (typeof bot?.blockAt !== 'function') return false
  const below = bot.blockAt(new Vec3(x, y - 1, z))
  const belowName = below?.name || ''
  return belowName.includes('wall') || (belowName.includes('fence') && !belowName.includes('fence_gate'))
}

function canStandAt (bot, x, y, z, { allowOverFence = false } = {}) {
  if (typeof bot?.blockAt !== 'function') return true
  const feet = bot.blockAt(new Vec3(x, y, z))
  const head = bot.blockAt(new Vec3(x, y + 1, z))
  if (!isPassableBlock(feet) || !isPassableBlock(head)) return false
  if (!allowOverFence && isAboveFenceOrWall(bot, x, y, z)) return false
  return true
}

function findDoubleChestHalves (bot, chestPos) {
  const base = { x: Math.floor(chestPos.x), y: Math.floor(chestPos.y), z: Math.floor(chestPos.z) }
  const halves = [base]
  if (typeof bot?.blockAt !== 'function') return halves

  const primaryBlock = bot.blockAt(new Vec3(base.x, base.y, base.z))
  const name = primaryBlock?.name
  if (name !== 'chest' && name !== 'trapped_chest') return halves

  let facing = null
  let type = null
  try {
    const props = primaryBlock.getProperties?.() || {}
    facing = props.facing || null
    type = props.type || null
  } catch {}
  if (type === 'single') return halves

  for (const off of CARDINAL_OFFSETS) {
    const nx = base.x + off.dx
    const ny = base.y + off.dy
    const nz = base.z + off.dz
    const neighbor = bot.blockAt(new Vec3(nx, ny, nz))
    if (neighbor?.name !== name) continue
    try {
      const nProps = neighbor.getProperties?.() || {}
      if (nProps.type === 'single') continue
      if (facing && nProps.facing && nProps.facing !== facing) continue
    } catch {}
    halves.push({ x: nx, y: ny, z: nz })
    break
  }
  return halves
}

function minDistanceToHalvesEye (botPos, halves) {
  let best = Infinity
  for (const h of halves) {
    const d = distanceToChestEye(botPos, h)
    if (d < best) best = d
  }
  return best
}

function findApproachSpots (bot, chestPos, { interactRadius = 4.5, maxCandidates = 24 } = {}) {
  const botPos = bot?.entity?.position
  const halves = findDoubleChestHalves(bot, chestPos)
  const cx = Math.floor(chestPos.x)
  const cy = Math.floor(chestPos.y)
  const cz = Math.floor(chestPos.z)
  const maxReach = Math.max(1.5, interactRadius - 0.35)

  const seen = new Set()
  const candidates = []
  for (const allowOverFence of [false, true]) {
    if (candidates.length > 0 && allowOverFence) break
    for (let dx = -4; dx <= 4; dx++) {
      for (let dy = -4; dy <= 3; dy++) {
        for (let dz = -4; dz <= 4; dz++) {
          if (dx === 0 && dy === 0 && dz === 0) continue
          const x = cx + dx
          const y = cy + dy
          const z = cz + dz
          const k = `${x},${y},${z}`
          if (seen.has(k)) continue
          const spotPos = { x: x + 0.5, y, z: z + 0.5 }
          const eyeDist = minDistanceToHalvesEye(spotPos, halves)
          if (eyeDist > maxReach) continue
          if (!canStandAt(bot, x, y, z, { allowOverFence })) continue
          seen.add(k)
          const fromBot = botPos
            ? Math.hypot(spotPos.x - botPos.x, spotPos.y - botPos.y, spotPos.z - botPos.z)
            : eyeDist
          const fencePenalty = allowOverFence && isAboveFenceOrWall(bot, x, y, z) ? 5 : 0
          candidates.push({ x: spotPos.x, y: spotPos.y, z: spotPos.z, score: fromBot + eyeDist * 0.2 + fencePenalty })
        }
      }
    }
  }
  candidates.sort((a, b) => a.score - b.score)
  return candidates.slice(0, maxCandidates).map(c => ({ x: c.x, y: c.y, z: c.z }))
}

function findApproachSpot (bot, chestPos, options = {}) {
  const spots = findApproachSpots(bot, chestPos, { ...options, maxCandidates: 1 })
  return spots[0] || null
}

async function waitForChunksLoaded (bot, chestPos, { timeoutMs = 5000, pollMs = 150, signal = null, now = () => Date.now(), sleep = null } = {}) {
  if (typeof bot?.blockAt !== 'function') return { loaded: true, chestBlock: null }
  const chestVec = toVec3(chestPos)
  const check = () => {
    const chestBlock = bot.blockAt(chestVec)
    const botPos = bot?.entity?.position
    const botBlock = botPos ? bot.blockAt(toVec3(botPos)) : chestBlock
    return { loaded: Boolean(chestBlock && botBlock), chestBlock }
  }
  let res = check()
  if (res.loaded) return res
  const deadline = now() + Math.max(0, timeoutMs)
  while (!res.loaded && now() < deadline && !signal?.aborted) {
    await cancellableNavSleep(Math.min(pollMs, Math.max(1, deadline - now())), signal, sleep)
    res = check()
  }
  return res
}

function find3DPath (bot, start, goal, { maxExpanded = 2500, maxRange = 48 } = {}) {
  const sx = Math.floor(start.x)
  const sy = Math.floor(start.y)
  const sz = Math.floor(start.z)
  const gx = Math.floor(goal.x)
  const gy = Math.floor(goal.y)
  const gz = Math.floor(goal.z)

  const key = (x, y, z) => `${x},${y},${z}`
  const heuristic = (x, y, z) => Math.abs(x - gx) + Math.abs(y - gy) + Math.abs(z - gz)

  const startKey = key(sx, sy, sz)
  const goalKey = key(gx, gy, gz)
  if (startKey === goalKey) return [new Vec3(gx + 0.5, gy, gz + 0.5)]

  const open = [{ x: sx, y: sy, z: sz, k: startKey, g: 0, f: heuristic(sx, sy, sz) }]
  const gScore = new Map([[startKey, 0]])
  const cameFrom = new Map()
  const closed = new Set()

  let expanded = 0
  while (open.length > 0 && expanded < maxExpanded) {
    let bestIdx = 0
    for (let i = 1; i < open.length; i++) {
      if (open[i].f < open[bestIdx].f) bestIdx = i
    }
    const cur = open.splice(bestIdx, 1)[0]
    if (cur.k === goalKey) {
      const path = []
      let trace = goalKey
      while (trace && trace !== startKey) {
        const [px, py, pz] = trace.split(',').map(Number)
        path.push(new Vec3(px + 0.5, py, pz + 0.5))
        trace = cameFrom.get(trace)
      }
      path.reverse()
      return path
    }
    closed.add(cur.k)
    expanded++

    for (const [dx, dy, dz] of MOVE_DIRS) {
      const nx = cur.x + dx
      const ny = cur.y + dy
      const nz = cur.z + dz
      if (Math.abs(nx - sx) > maxRange || Math.abs(ny - sy) > maxRange || Math.abs(nz - sz) > maxRange) continue
      const nk = key(nx, ny, nz)
      if (closed.has(nk)) continue
      if (!canStandAt(bot, nx, ny, nz)) continue

      const ng = cur.g + 1
      if (ng < (gScore.get(nk) ?? Infinity)) {
        gScore.set(nk, ng)
        cameFrom.set(nk, cur.k)
        const existing = open.find(item => item.k === nk)
        const f = ng + heuristic(nx, ny, nz)
        if (existing) {
          existing.g = ng
          existing.f = f
        } else {
          open.push({ x: nx, y: ny, z: nz, k: nk, g: ng, f })
        }
      }
    }
  }
  return null
}

function compressWaypoints (path, stepDistance = 1.0) {
  if (!Array.isArray(path) || path.length === 0) return []
  const out = []
  let anchor = path[0]
  out.push(anchor)
  for (let i = 1; i < path.length; i++) {
    const pt = path[i]
    const dist = Math.hypot(pt.x - anchor.x, pt.y - anchor.y, pt.z - anchor.z)
    if (dist >= stepDistance || i === path.length - 1) {
      out.push(pt)
      anchor = pt
    }
  }
  return out
}

async function flyToNearChest (bot, chestPos, options = {}) {
  if (!bot?.entity?.position) throw navError('bot_position_unavailable')
  const interactRadius = Number.isFinite(options.interactRadius) ? options.interactRadius : 4.5
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 15000
  const stepDistance = Number.isFinite(options.stepDistance) && options.stepDistance > 0 ? options.stepDistance : 1.0
  const hopDelayMs = Number.isSafeInteger(options.hopDelayMs) && options.hopDelayMs >= 0 ? options.hopDelayMs : 60
  const maxForcedMoveRetries = Number.isSafeInteger(options.maxForcedMoveRetries) && options.maxForcedMoveRetries >= 0
    ? options.maxForcedMoveRetries
    : 2
  const customSleep = options.sleep
  const now = options.now || (() => Date.now())
  const signal = options.signal || null

  if (signal?.aborted) throw navError('flight_cancelled')
  const initialHalves = findDoubleChestHalves(bot, chestPos)
  if (minDistanceToHalvesEye(bot.entity.position, initialHalves) <= interactRadius) {
    if (isBotAirborne(bot)) {
      const flightRes = await ensureFlightCapability(bot, {
        engageFlight: true,
        signal,
        now,
        sleep: customSleep,
        log: options.log
      })
      if (!flightRes.ok) {
        throw navError(flightRes.reason || 'flight_not_allowed', {
          message: flightRes.chatHint ? `${flightRes.reason}: ${flightRes.chatHint}` : (flightRes.reason || 'flight_not_allowed'),
          chatHint: flightRes.chatHint || null
        })
      }
    }
    return { moved: false, arrived: true, position: { ...bot.entity.position } }
  }

  let forcedMoved = false
  const onForcedMove = () => {
    forcedMoved = true
  }
  bot.on?.('forcedMove', onForcedMove)

  const chunkWaitMs = Number.isSafeInteger(options.chunkWaitMs) && options.chunkWaitMs >= 0 ? options.chunkWaitMs : 5000
  const deadline = now() + timeoutMs
  let totalWaypoints = 0
  try {
    const chunkState = await waitForChunksLoaded(bot, chestPos, {
      timeoutMs: Math.min(chunkWaitMs, Math.max(0, deadline - now())),
      signal,
      now,
      sleep: customSleep
    })
    if (signal?.aborted) throw navError('flight_cancelled')

    for (let attempt = 0; attempt <= maxForcedMoveRetries; attempt++) {
      if (signal?.aborted) throw navError('flight_cancelled')
      const currentHalves = findDoubleChestHalves(bot, chestPos)
      if (minDistanceToHalvesEye(bot.entity.position, currentHalves) <= interactRadius) {
        return { moved: totalWaypoints > 0, arrived: true, position: { ...bot.entity.position }, waypoints: totalWaypoints }
      }

      const spots = findApproachSpots(bot, chestPos, { interactRadius, maxCandidates: 16 })
      if (spots.length === 0) {
        const bp = bot.entity.position
        const detail = `chunkLoaded=${chunkState.loaded}, chest=(${Math.floor(chestPos.x)},${Math.floor(chestPos.y)},${Math.floor(chestPos.z)},block=${chunkState.chestBlock?.name || 'null'}), bot=(${bp.x.toFixed(1)},${bp.y.toFixed(1)},${bp.z.toFixed(1)})`
        throw navError('chest_approach_blocked', {
          message: `chest_approach_blocked (${detail})`,
          chestPos,
          chunkLoaded: chunkState.loaded,
          chestBlock: chunkState.chestBlock?.name || null
        })
      }

      let chosenSpot = null
      let path = null
      for (const candidate of spots.slice(0, 8)) {
        const foundPath = find3DPath(bot, bot.entity.position, candidate)
        if (foundPath && foundPath.length > 0) {
          chosenSpot = candidate
          path = foundPath
          break
        }
      }
      if (!path || path.length === 0) {
        const bp = bot.entity.position
        throw navError('chest_path_not_found', {
          message: `chest_path_not_found (chest=${Math.floor(chestPos.x)},${Math.floor(chestPos.y)},${Math.floor(chestPos.z)} bot=${bp.x.toFixed(1)},${bp.y.toFixed(1)},${bp.z.toFixed(1)} spots=${spots.length})`,
          chestPos,
          spot: chosenSpot || spots[0]
        })
      }

      const waypoints = compressWaypoints(path, stepDistance)
      forcedMoved = false
      const flightRes = await ensureFlightCapability(bot, {
        engageFlight: true,
        signal,
        now,
        sleep: customSleep,
        log: options.log
      })
      if (!flightRes.ok) {
        throw navError(flightRes.reason || 'flight_not_allowed', {
          message: flightRes.chatHint ? `${flightRes.reason}: ${flightRes.chatHint}` : (flightRes.reason || 'flight_not_allowed'),
          chatHint: flightRes.chatHint || null
        })
      }

      let restartedByForcedMove = false
      for (const wp of waypoints) {
        if (signal?.aborted) throw navError('flight_cancelled')
        if (forcedMoved) {
          restartedByForcedMove = true
          break
        }
        if (now() >= deadline) throw navError('flight_timeout')

        if (typeof bot.entity.position.set === 'function') {
          bot.entity.position.set(wp.x, wp.y, wp.z)
        } else {
          bot.entity.position.x = wp.x
          bot.entity.position.y = wp.y
          bot.entity.position.z = wp.z
        }
        bot._client?.write?.('position', {
          x: wp.x,
          y: wp.y,
          z: wp.z,
          onGround: false,
          flags: { onGround: false, hasHorizontalCollision: false }
        })
        totalWaypoints++
        if (hopDelayMs > 0) {
          await cancellableNavSleep(Math.min(hopDelayMs, Math.max(1, deadline - now())), signal, customSleep)
          if (signal?.aborted) throw navError('flight_cancelled')
        }
        if (forcedMoved) {
          restartedByForcedMove = true
          break
        }
      }

      if (restartedByForcedMove) {
        if (attempt < maxForcedMoveRetries && now() < deadline) {
          await cancellableNavSleep(Math.min(200, Math.max(1, deadline - now())), signal, customSleep)
          continue
        }
        throw navError('flight_forced_move')
      }

      const finalHalves = findDoubleChestHalves(bot, chestPos)
      const finalDist = minDistanceToHalvesEye(bot.entity.position, finalHalves)
      if (finalDist > interactRadius) {
        throw navError('chest_out_of_reach_after_flight', {
          distance: finalDist,
          interactRadius
        })
      }

      return { moved: true, arrived: true, position: { ...bot.entity.position }, waypoints: totalWaypoints }
    }

    throw navError('flight_forced_move')
  } finally {
    bot.off?.('forcedMove', onForcedMove)
  }
}

module.exports = {
  isPassableBlock,
  isBotAirborne,
  ensureFlightCapability,
  distanceToChestEye,
  isWithinInteractRadius,
  findDoubleChestHalves,
  findApproachSpots,
  findApproachSpot,
  waitForChunksLoaded,
  find3DPath,
  flyToNearChest
}
