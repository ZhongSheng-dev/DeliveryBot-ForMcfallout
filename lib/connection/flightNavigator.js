'use strict'

const { Vec3 } = require('vec3')

const PASSABLE_NAMES = new Set([
  'air',
  'cave_air',
  'void_air',
  'light',
  'water',
  'tripwire',
  'kelp_plant',
  'kelp',
  'wheat',
  'potatoes',
  'carrots',
  'beetroots',
  'oak_wall_sign',
  'spruce_wall_sign',
  'birch_wall_sign',
  'jungle_wall_sign',
  'acacia_wall_sign',
  'dark_oak_wall_sign',
  'crimson_wall_sign',
  'warped_wall_sign'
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

const navError = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra })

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
  if (PASSABLE_NAMES.has(block.name)) return true
  if (block.boundingBox === 'empty') return true
  if (block.name === 'snow' && Array.isArray(block.shapes) && block.shapes.length === 0) {
    try {
      return String(block.getProperties?.().layers) === '1'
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

function canStandAt (bot, x, y, z) {
  if (typeof bot?.blockAt !== 'function') return true
  const feet = bot.blockAt(new Vec3(x, y, z))
  const head = bot.blockAt(new Vec3(x, y + 1, z))
  if (!isPassableBlock(feet) || !isPassableBlock(head)) return false
  const below = bot.blockAt(new Vec3(x, y - 1, z))
  const belowName = below?.name || ''
  if (belowName.includes('wall') || belowName.includes('fence')) return false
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

function findApproachSpot (bot, chestPos, { interactRadius = 4.5 } = {}) {
  const botPos = bot?.entity?.position
  const cx = Math.floor(chestPos.x)
  const cy = Math.floor(chestPos.y)
  const cz = Math.floor(chestPos.z)
  const maxReach = Math.max(1.5, interactRadius - 0.5)

  const candidates = []
  for (let dx = -3; dx <= 3; dx++) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dz = -3; dz <= 3; dz++) {
        if (dx === 0 && dy === 0 && dz === 0) continue
        const x = cx + dx
        const y = cy + dy
        const z = cz + dz
        const eyeDist = distanceToChestEye({ x: x + 0.5, y, z: z + 0.5 }, chestPos)
        if (eyeDist > maxReach) continue
        if (!canStandAt(bot, x, y, z)) continue
        const fromBot = botPos
          ? Math.hypot((x + 0.5) - botPos.x, y - botPos.y, (z + 0.5) - botPos.z)
          : eyeDist
        candidates.push({ x: x + 0.5, y, z: z + 0.5, score: fromBot + eyeDist * 0.2 })
      }
    }
  }
  candidates.sort((a, b) => a.score - b.score)
  return candidates[0] ? { x: candidates[0].x, y: candidates[0].y, z: candidates[0].z } : null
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
  if (isWithinInteractRadius(bot.entity.position, chestPos, interactRadius)) {
    return { moved: false, arrived: true, position: { ...bot.entity.position } }
  }

  let forcedMoved = false
  const onForcedMove = () => {
    forcedMoved = true
  }
  bot.on?.('forcedMove', onForcedMove)

  const deadline = now() + timeoutMs
  let totalWaypoints = 0
  try {
    for (let attempt = 0; attempt <= maxForcedMoveRetries; attempt++) {
      if (signal?.aborted) throw navError('flight_cancelled')
      if (isWithinInteractRadius(bot.entity.position, chestPos, interactRadius)) {
        return { moved: totalWaypoints > 0, arrived: true, position: { ...bot.entity.position }, waypoints: totalWaypoints }
      }

      const spot = findApproachSpot(bot, chestPos, { interactRadius })
      if (!spot) {
        throw navError('chest_approach_blocked', { chestPos })
      }

      const path = find3DPath(bot, bot.entity.position, spot)
      if (!path || path.length === 0) {
        throw navError('chest_path_not_found', { chestPos, spot })
      }

      const waypoints = compressWaypoints(path, stepDistance)
      forcedMoved = false
      bot._client?.write?.('abilities', { flags: 2 })
      if (bot.entity) bot.entity.onGround = false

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

      if (!isWithinInteractRadius(bot.entity.position, chestPos, interactRadius)) {
        throw navError('chest_out_of_reach_after_flight', {
          distance: distanceToChestEye(bot.entity.position, chestPos),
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
  distanceToChestEye,
  isWithinInteractRadius,
  findDoubleChestHalves,
  findApproachSpot,
  find3DPath,
  flyToNearChest
}
