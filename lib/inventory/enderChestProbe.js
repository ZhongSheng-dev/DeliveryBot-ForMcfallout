'use strict'

const { Vec3 } = require('vec3')
const { ensureWindowClosed } = require('../connection/shardTravel')
const {
  isPassableBlock,
  isBotAirborne,
  ensureFlightCapability
} = require('../connection/flightNavigator')

const AIRBORNE_STRATEGIES = Object.freeze([
  'airborne_shift_descend_left_click_air',
  'airborne_shift_descend_left_click_block',
  'airborne_shift_descend_left_click_any_block',
  'look_up_hold_sneak_arm_animation',
  'look_up_hold_sneak_use_item'
])

const DEFAULT_STRATEGIES = Object.freeze([
  'look_up_hold_sneak_arm_animation',
  'look_up_hold_sneak_unfly_arm_animation',
  'look_up_hold_sneak_use_item',
  'hold_sneak_unfly_arm_animation',
  'hold_sneak_arm_animation',
  'hold_sneak_use_item'
])

const LEGACY_STRATEGIES = Object.freeze([
  'hold_sneak_unfly_use_item',
  'hold_sneak_left_click_block',
  'hold_sneak_unfly_left_click_block',
  'sneak_arm_animation',
  'sneak_player_input_arm_animation',
  'sneak_use_item',
  'sneak_left_click_block'
])

const ALL_STRATEGIES = Object.freeze([
  ...new Set([
    ...AIRBORNE_STRATEGIES,
    ...DEFAULT_STRATEGIES,
    'hold_sneak_left_click_any_block',
    ...LEGACY_STRATEGIES
  ])
])

const NON_CONTAINER_BLOCKS = new Set([
  'air',
  'cave_air',
  'void_air',
  'water',
  'lava',
  'chest',
  'trapped_chest',
  'ender_chest',
  'barrel',
  'hopper',
  'dispenser',
  'dropper',
  'furnace',
  'blast_furnace',
  'smoker',
  'brewing_stand',
  'crafter',
  'shulker_box'
])

const LIQUID_OR_AIR_BLOCKS = new Set([
  'air',
  'cave_air',
  'void_air',
  'water',
  'lava'
])

const TO_DEG = 180 / Math.PI
const toNotchianYaw = yaw => (Math.PI - (Number.isFinite(yaw) ? yaw : 0)) * TO_DEG
const toNotchianPitch = pitch => -(Number.isFinite(pitch) ? pitch : 0) * TO_DEG

function findEnderChestSlot (bot) {
  const slots = bot?.inventory?.slots
  if (!Array.isArray(slots)) return null

  for (let slot = 36; slot <= 44; slot++) {
    const item = slots[slot]
    if (item?.name === 'ender_chest') {
      return { slot, item, inHotbar: true }
    }
  }
  for (let slot = 9; slot <= 35; slot++) {
    const item = slots[slot]
    if (item?.name === 'ender_chest') {
      return { slot, item, inHotbar: false }
    }
  }
  return null
}

async function equipEnderChest (bot, found, options = {}) {
  if (!found || !found.item) throw Object.assign(new Error('ender_chest_not_found'), { code: 'ender_chest_not_found' })
  const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const equipDelayMs = Number.isSafeInteger(options.equipDelayMs) && options.equipDelayMs >= 0 ? options.equipDelayMs : 80

  if (found.inHotbar) {
    if (typeof bot.setQuickBarSlot === 'function') {
      bot.setQuickBarSlot(found.slot - 36)
    }
    if (equipDelayMs > 0) await sleep(equipDelayMs)
  } else if (typeof bot.equip === 'function') {
    await bot.equip(found.item, 'hand')
    if (equipDelayMs > 0) await sleep(equipDelayMs)
  } else {
    throw Object.assign(new Error('equip_unavailable'), { code: 'equip_unavailable' })
  }

  if (bot.heldItem?.name !== 'ender_chest') {
    throw Object.assign(new Error('ender_chest_equip_failed'), {
      code: 'ender_chest_equip_failed',
      heldItemName: bot.heldItem?.name || null
    })
  }
  return bot.heldItem.slot ?? found.slot
}

function safeTitleString (title) {
  if (typeof title === 'string') return title
  if (title && typeof title === 'object') {
    if (typeof title.toString === 'function' && title.toString !== Object.prototype.toString) {
      try {
        return String(title.toString())
      } catch {}
    }
    try {
      return JSON.stringify(title).slice(0, 200)
    } catch {}
  }
  return ''
}

function summarizeWindow (window) {
  if (!window || typeof window !== 'object') return null
  const inventoryStart = Number.isSafeInteger(window.inventoryStart) ? window.inventoryStart : null
  const inventoryEnd = Number.isSafeInteger(window.inventoryEnd) ? window.inventoryEnd : null
  const slots = Array.isArray(window.slots) ? window.slots : []
  let nonEmptyContainerSlots = 0
  if (inventoryStart !== null && inventoryStart > 0) {
    for (let i = 0; i < Math.min(inventoryStart, slots.length); i++) {
      if (slots[i] !== null && slots[i] !== undefined) nonEmptyContainerSlots++
    }
  }
  const type = typeof window.type === 'string' ? window.type : ''
  return {
    id: window.id ?? null,
    type,
    title: safeTitleString(window.title),
    inventoryStart,
    inventoryEnd,
    totalSlots: slots.length,
    nonEmptyContainerSlots,
    looksLikeEnderChest: inventoryStart === 27 && /generic_9x3|ender_chest/i.test(type)
  }
}

function scanNearbyBlocks (bot, skipSet) {
  if (typeof bot?.blockAt !== 'function' || !bot?.entity?.position) return null
  const pos = bot.entity.position
  const bx = Math.floor(pos.x)
  const by = Math.floor(pos.y)
  const bz = Math.floor(pos.z)
  const eyeY = pos.y + (Number.isFinite(bot.entity.eyeHeight) ? bot.entity.eyeHeight : 1.62)

  const candidates = []
  for (let dx = -3; dx <= 3; dx++) {
    for (let dy = -3; dy <= 2; dy++) {
      for (let dz = -3; dz <= 3; dz++) {
        const x = bx + dx
        const y = by + dy
        const z = bz + dz
        const dist = Math.hypot((x + 0.5) - pos.x, (y + 0.5) - eyeY, (z + 0.5) - pos.z)
        if (dist > 4.5) continue
        let block = null
        try {
          block = bot.blockAt(new Vec3(x, y, z))
        } catch {
          continue
        }
        if (!block || !block.name) continue
        if (skipSet.has(block.name)) continue
        if (skipSet === NON_CONTAINER_BLOCKS && block.name.endsWith('_shulker_box')) continue
        if (block.boundingBox === 'empty') continue
        const vx = pos.x - (x + 0.5)
        const vy = eyeY - (y + 0.5)
        const vz = pos.z - (z + 0.5)
        let face = 1
        if (Math.abs(vy) >= Math.abs(vx) && Math.abs(vy) >= Math.abs(vz)) {
          face = vy >= 0 ? 1 : 0
        } else if (Math.abs(vx) >= Math.abs(vz)) {
          face = vx >= 0 ? 5 : 4
        } else {
          face = vz >= 0 ? 3 : 2
        }
        candidates.push({
          dist,
          location: block.position || new Vec3(x, y, z),
          face,
          blockName: block.name
        })
      }
    }
  }
  candidates.sort((a, b) => a.dist - b.dist)
  return candidates[0] || null
}

function findSafeNearbySolidBlock (bot) {
  return scanNearbyBlocks(bot, NON_CONTAINER_BLOCKS)
}

function findNearestClickableBlock (bot) {
  return scanNearbyBlocks(bot, LIQUID_OR_AIR_BLOCKS)
}

function nextSequence (bot, counter) {
  if (typeof bot?._nextSequence === 'function') return bot._nextSequence()
  counter.value += 1
  return counter.value
}

function writeTickEnd (bot) {
  try {
    bot?._client?.write?.('tick_end', {})
  } catch {}
}

function findOpenAirLookDirection (bot, { maxRange = 5.5 } = {}) {
  const prevYaw = Number.isFinite(bot?.entity?.yaw) ? bot.entity.yaw : 0
  const skyPitch = 1.45
  const pos = bot?.entity?.position
  if (typeof bot?.blockAt !== 'function' || !pos || !['x', 'y', 'z'].every(axis => Number.isFinite(pos[axis]))) {
    return { yaw: prevYaw, pitch: skyPitch, clear: true }
  }

  const eyeHeight = Number.isFinite(bot.entity.eyeHeight) ? bot.entity.eyeHeight : 1.62
  const eyeX = pos.x
  const eyeY = pos.y + eyeHeight
  const eyeZ = pos.z

  const candidates = [{ yaw: prevYaw, pitch: skyPitch }]
  const pitchLevels = [0.78, 0.35, 0]
  const yawOffsets = [0, Math.PI / 2, Math.PI, -Math.PI / 2]
  for (const pitch of pitchLevels) {
    for (const dyaw of yawOffsets) {
      candidates.push({ yaw: prevYaw + dyaw, pitch })
    }
  }

  for (const cand of candidates) {
    const cosPitch = Math.cos(cand.pitch)
    const dx = -Math.sin(cand.yaw) * cosPitch
    const dy = Math.sin(cand.pitch)
    const dz = -Math.cos(cand.yaw) * cosPitch
    let blocked = false
    for (let t = 0.5; t <= maxRange; t += 0.5) {
      const bx = Math.floor(eyeX + dx * t)
      const by = Math.floor(eyeY + dy * t)
      const bz = Math.floor(eyeZ + dz * t)
      let blk = null
      try {
        blk = bot.blockAt(new Vec3(bx, by, bz))
      } catch {
        blk = null
      }
      if (blk && !isPassableBlock(blk)) {
        blocked = true
        break
      }
    }
    if (!blocked) {
      return { yaw: cand.yaw, pitch: cand.pitch, clear: true }
    }
  }

  return { yaw: prevYaw, pitch: skyPitch, clear: false }
}

async function lookAtDirection (bot, targetYaw, targetPitch, { sleep, delayMs = 150 } = {}) {
  const prevYaw = Number.isFinite(bot?.entity?.yaw) ? bot.entity.yaw : 0
  const prevPitch = Number.isFinite(bot?.entity?.pitch) ? bot.entity.pitch : 0
  const onGround = Boolean(bot?.entity?.onGround)

  if (typeof bot?.look === 'function') {
    try {
      await bot.look(targetYaw, targetPitch, true)
    } catch {}
  }
  if (bot?.entity) {
    bot.entity.yaw = targetYaw
    bot.entity.pitch = targetPitch
  }
  try {
    bot?._client?.write?.('look', {
      yaw: toNotchianYaw(targetYaw),
      pitch: toNotchianPitch(targetPitch),
      onGround,
      flags: { onGround, hasHorizontalCollision: false }
    })
  } catch {}
  writeTickEnd(bot)
  if (delayMs > 0 && sleep) await sleep(delayMs)

  return () => {
    const restoreGround = Boolean(bot?.entity?.onGround)
    if (typeof bot?.look === 'function') {
      try {
        Promise.resolve(bot.look(prevYaw, prevPitch, true)).catch(() => {})
      } catch {}
    }
    if (bot?.entity) {
      bot.entity.yaw = prevYaw
      bot.entity.pitch = prevPitch
    }
    try {
      bot?._client?.write?.('look', {
        yaw: toNotchianYaw(prevYaw),
        pitch: toNotchianPitch(prevPitch),
        onGround: restoreGround,
        flags: { onGround: restoreGround, hasHorizontalCollision: false }
      })
    } catch {}
    writeTickEnd(bot)
  }
}

async function lookAtBlock (bot, target, { sleep, delayMs = 100 } = {}) {
  const pos = bot?.entity?.position
  const loc = target?.location
  if (!pos || !loc) return () => {}
  const eyeHeight = Number.isFinite(bot.entity.eyeHeight) ? bot.entity.eyeHeight : 1.62
  const dx = (loc.x + 0.5) - pos.x
  const dy = (loc.y + 0.5) - (pos.y + eyeHeight)
  const dz = (loc.z + 0.5) - pos.z
  const horiz = Math.hypot(dx, dz)
  const targetYaw = Math.atan2(-dx, -dz)
  const targetPitch = Math.atan2(dy, horiz)
  return lookAtDirection(bot, targetYaw, targetPitch, { sleep, delayMs })
}

async function lookUpToSky (bot, { sleep, delayMs = 150, preferOpenAir = true } = {}) {
  const prevYaw = Number.isFinite(bot?.entity?.yaw) ? bot.entity.yaw : 0
  const dir = preferOpenAir
    ? findOpenAirLookDirection(bot)
    : { yaw: prevYaw, pitch: 1.45, clear: true }
  return lookAtDirection(bot, dir.yaw, dir.pitch, { sleep, delayMs })
}

function selectEnderStrategies (bot, options = {}) {
  const airborne = isBotAirborne(bot)
  if (Array.isArray(options.strategies) && options.strategies.length > 0) {
    return options.strategies.filter(s => ALL_STRATEGIES.includes(s))
  }
  if (typeof options.strategy === 'string' && options.strategy !== 'all') {
    return ALL_STRATEGIES.includes(options.strategy) ? [options.strategy] : []
  }

  if (airborne) {
    const openAir = findOpenAirLookDirection(bot)
    const base = openAir.clear
      ? [...AIRBORNE_STRATEGIES]
      : [
          'airborne_shift_descend_left_click_block',
          'airborne_shift_descend_left_click_air',
          'airborne_shift_descend_left_click_any_block',
          'look_up_hold_sneak_arm_animation',
          'look_up_hold_sneak_use_item'
        ]
    const pref = options.preferredStrategy
    if (pref && pref.startsWith('airborne_') && base.includes(pref)) {
      return [pref, ...base.filter(s => s !== pref)]
    }
    return base
  }

  const base = options.allowBlockClick
    ? [...DEFAULT_STRATEGIES, 'hold_sneak_left_click_any_block']
    : [...DEFAULT_STRATEGIES]
  const pref = options.preferredStrategy
  if (pref && ALL_STRATEGIES.includes(pref) && !pref.startsWith('airborne_')) {
    return [pref, ...base.filter(s => s !== pref)]
  }
  return base
}

function holdSneakLoop (bot, {
  unfly = false,
  descend = false,
  abilitiesState = null,
  tickIntervalMs = 50,
  descendStep = 0.12,
  maxDescend = 0.36
} = {}) {
  let released = false
  let timer = null
  const effectiveAbilities = abilitiesState || bot?._abilitiesState || null
  const prevFlags = Number.isInteger(effectiveAbilities?.flags) ? effectiveAbilities.flags : null
  const flyingSpeed = Number.isFinite(effectiveAbilities?.flyingSpeed) ? effectiveAbilities.flyingSpeed : 0.05
  const walkingSpeed = Number.isFinite(effectiveAbilities?.walkingSpeed) ? effectiveAbilities.walkingSpeed : 0.1
  const startY = Number.isFinite(bot?.entity?.position?.y) ? bot.entity.position.y : null
  let descended = 0

  const setBotY = nextY => {
    const pos = bot?.entity?.position
    if (!pos) return
    if (typeof pos.set === 'function') {
      pos.set(pos.x, nextY, pos.z)
    } else {
      pos.y = nextY
    }
  }

  const stepDescend = () => {
    if (!descend || startY === null || descended >= maxDescend - 1e-6) return false
    const pos = bot?.entity?.position
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return false
    const nextY = Math.max(startY - maxDescend, pos.y - descendStep)
    if (nextY >= pos.y - 1e-6) return false
    if (typeof bot.blockAt === 'function') {
      try {
        const below = bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(nextY - 0.05), Math.floor(pos.z)))
        if (below && !isPassableBlock(below)) return false
      } catch {}
    }
    setBotY(nextY)
    if (bot.entity) bot.entity.onGround = false
    descended = startY - nextY
    try {
      bot._client?.write?.('position', {
        x: pos.x,
        y: nextY,
        z: pos.z,
        onGround: false,
        flags: { onGround: false, hasHorizontalCollision: false }
      })
    } catch {}
    return true
  }

  if (descend) {
    // Airborne crouch-descend: keep flying active and never send unfly (flags: 0)
    if (effectiveAbilities?.observed !== true || effectiveAbilities.allowFlying !== false) {
      try {
        bot._client?.write?.('abilities', { flags: 2 })
      } catch {}
      if (bot?.entity) bot.entity.onGround = false
      if (effectiveAbilities) effectiveAbilities.isFlying = true
    }
  } else if (unfly) {
    try {
      bot._client?.write?.('abilities', {
        flags: 0,
        flyingSpeed,
        walkingSpeed
      })
    } catch {}
  }

  try { bot.setControlState?.('sneak', true) } catch {}
  try { bot._client?.write?.('player_input', { inputs: { shift: true } }) } catch {}
  if (descend) stepDescend()
  writeTickEnd(bot)

  if (tickIntervalMs > 0) {
    timer = setInterval(() => {
      if (released) return
      if (descend) stepDescend()
      try { bot._client?.write?.('player_input', { inputs: { shift: true } }) } catch {}
      writeTickEnd(bot)
    }, tickIntervalMs)
    timer.unref?.()
  }

  return {
    getDescended () {
      return descended
    },
    release () {
      if (released) return
      released = true
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
      try { bot.setControlState?.('sneak', false) } catch {}
      try { bot._client?.write?.('player_input', { inputs: { shift: false } }) } catch {}
      if (descend && startY !== null && descended > 0.001 && bot?.entity?.position) {
        const pos = bot.entity.position
        setBotY(startY)
        bot.entity.onGround = false
        try {
          bot._client?.write?.('position', {
            x: pos.x,
            y: startY,
            z: pos.z,
            onGround: false,
            flags: { onGround: false, hasHorizontalCollision: false }
          })
        } catch {}
      }
      writeTickEnd(bot)
      const restoreFlags = prevFlags !== null
        ? prevFlags
        : (bot?.entity && bot.entity.onGround === false ? 2 : null)
      if (!descend && unfly && restoreFlags !== null) {
        try {
          bot._client?.write?.('abilities', {
            flags: restoreFlags,
            flyingSpeed,
            walkingSpeed
          })
        } catch {}
      }
    }
  }
}

async function runSingleStrategy (bot, strategy, options = {}) {
  const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const now = options.now || (() => Date.now())
  const sneakDelayMs = Number.isSafeInteger(options.sneakDelayMs) && options.sneakDelayMs >= 0 ? options.sneakDelayMs : 350
  const lookDelayMs = Number.isSafeInteger(options.lookDelayMs) && options.lookDelayMs >= 0 ? options.lookDelayMs : 150
  const waitMs = Number.isSafeInteger(options.waitMs) && options.waitMs > 0 ? options.waitMs : 2500
  const tickIntervalMs = Number.isSafeInteger(options.tickIntervalMs) && options.tickIntervalMs >= 0 ? options.tickIntervalMs : 50
  const seqCounter = options.seqCounter || { value: 1 }

  const rawPackets = []
  const chatMessages = []
  let openedWindowObj = null
  let windowOpened = false
  let sneakHold = null
  let restoreLook = null
  let sentPlayerInputDirectly = false
  let sentBlockDigStart = null

  const onWindowOpen = window => {
    if (!windowOpened) {
      windowOpened = true
      openedWindowObj = window
    }
  }
  const onRawOpenWindow = packet => {
    rawPackets.push({
      windowId: packet?.windowId ?? null,
      inventoryType: packet?.inventoryType ?? null,
      windowTitle: safeTitleString(packet?.windowTitle)
    })
  }
  const captureMsg = kind => message => {
    try {
      const txt = message?.toString?.().slice(0, 300).replace(/§[0-9a-fk-or]/gi, '').trim()
      if (txt) chatMessages.push(`[${kind}] ${txt}`)
    } catch {}
  }
  const onMessage = captureMsg('chat')
  const onActionBar = captureMsg('actionbar')

  bot.on?.('windowOpen', onWindowOpen)
  bot._client?.on?.('open_window', onRawOpenWindow)
  bot.on?.('message', onMessage)
  bot.on?.('actionBar', onActionBar)

  const startedAt = now()
  let errorCode = null
  try {
    if (!bot._client || typeof bot._client.write !== 'function') {
      throw Object.assign(new Error('client_write_unavailable'), { code: 'client_write_unavailable' })
    }

    const isAirborneDescend = strategy.startsWith('airborne_shift_descend_')
    const isLookUp = strategy.startsWith('look_up_')
    const baseStrategy = isLookUp ? strategy.slice('look_up_'.length) : strategy
    const isHold = baseStrategy.startsWith('hold_sneak_')
    const isUnfly = baseStrategy.includes('_unfly_')

    if (isAirborneDescend) {
      if (strategy === 'airborne_shift_descend_left_click_air') {
        restoreLook = await lookUpToSky(bot, { sleep, delayMs: lookDelayMs, preferOpenAir: true })
        sneakHold = holdSneakLoop(bot, {
          descend: true,
          unfly: false,
          abilitiesState: options.abilitiesState,
          tickIntervalMs
        })
        if (sneakDelayMs > 0) await sleep(sneakDelayMs)
        bot._client.write('arm_animation', { hand: 0 })
        writeTickEnd(bot)
      } else if (strategy === 'airborne_shift_descend_left_click_block' || strategy === 'airborne_shift_descend_left_click_any_block') {
        const target = strategy === 'airborne_shift_descend_left_click_any_block'
          ? findNearestClickableBlock(bot)
          : findSafeNearbySolidBlock(bot)
        if (!target) {
          errorCode = 'no_safe_block_for_left_click'
        } else {
          sentBlockDigStart = target
          restoreLook = await lookAtBlock(bot, target, { sleep, delayMs: lookDelayMs })
          sneakHold = holdSneakLoop(bot, {
            descend: true,
            unfly: false,
            abilitiesState: options.abilitiesState,
            tickIntervalMs
          })
          if (sneakDelayMs > 0) await sleep(sneakDelayMs)
          bot._client.write('block_dig', {
            status: 0,
            location: target.location,
            face: target.face,
            sequence: nextSequence(bot, seqCounter)
          })
          bot._client.write('arm_animation', { hand: 0 })
          writeTickEnd(bot)
          await sleep(Math.min(100, waitMs))
          if (!windowOpened) {
            bot._client.write('block_dig', {
              status: 1,
              location: target.location,
              face: target.face,
              sequence: 0
            })
          }
        }
      } else {
        errorCode = 'unknown_strategy'
      }
    } else if (isHold) {
      if (isLookUp) {
        restoreLook = await lookUpToSky(bot, { sleep, delayMs: lookDelayMs, preferOpenAir: true })
      }
      if (baseStrategy.endsWith('_left_click_any_block') || baseStrategy.endsWith('_left_click_block')) {
        const target = baseStrategy.endsWith('_left_click_any_block')
          ? findNearestClickableBlock(bot)
          : findSafeNearbySolidBlock(bot)
        if (!target) {
          errorCode = 'no_safe_block_for_left_click'
        } else {
          sentBlockDigStart = target
          if (!restoreLook) restoreLook = await lookAtBlock(bot, target, { sleep, delayMs: lookDelayMs })
          sneakHold = holdSneakLoop(bot, {
            unfly: isUnfly,
            abilitiesState: options.abilitiesState,
            tickIntervalMs
          })
          if (sneakDelayMs > 0) await sleep(sneakDelayMs)
          bot._client.write('block_dig', {
            status: 0,
            location: target.location,
            face: target.face,
            sequence: nextSequence(bot, seqCounter)
          })
          bot._client.write('arm_animation', { hand: 0 })
          writeTickEnd(bot)
          await sleep(Math.min(100, waitMs))
          if (!windowOpened) {
            bot._client.write('block_dig', {
              status: 1,
              location: target.location,
              face: target.face,
              sequence: 0
            })
          }
        }
      } else {
        sneakHold = holdSneakLoop(bot, {
          unfly: isUnfly,
          abilitiesState: options.abilitiesState,
          tickIntervalMs
        })
        if (sneakDelayMs > 0) await sleep(sneakDelayMs)

        if (baseStrategy.endsWith('_arm_animation')) {
          bot._client.write('arm_animation', { hand: 0 })
          writeTickEnd(bot)
        } else if (baseStrategy.endsWith('_use_item')) {
          bot._client.write('use_item', {
            hand: 0,
            sequence: nextSequence(bot, seqCounter),
            rotation: {
              x: toNotchianYaw(bot.entity?.yaw),
              y: toNotchianPitch(bot.entity?.pitch)
            }
          })
          writeTickEnd(bot)
        } else {
          errorCode = 'unknown_strategy'
        }
      }
    } else if (strategy === 'sneak_arm_animation') {
      bot.setControlState?.('sneak', true)
      if (sneakDelayMs > 0) await sleep(sneakDelayMs)
      bot._client.write('arm_animation', { hand: 0 })
    } else if (strategy === 'sneak_player_input_arm_animation') {
      sentPlayerInputDirectly = true
      bot._client.write('player_input', { inputs: { shift: true } })
      if (sneakDelayMs > 0) await sleep(sneakDelayMs)
      bot._client.write('arm_animation', { hand: 0 })
    } else if (strategy === 'sneak_use_item') {
      bot.setControlState?.('sneak', true)
      if (sneakDelayMs > 0) await sleep(sneakDelayMs)
      bot._client.write('use_item', {
        hand: 0,
        sequence: nextSequence(bot, seqCounter),
        rotation: {
          x: toNotchianYaw(bot.entity?.yaw),
          y: toNotchianPitch(bot.entity?.pitch)
        }
      })
    } else if (strategy === 'sneak_left_click_block') {
      const target = findSafeNearbySolidBlock(bot)
      if (!target) {
        errorCode = 'no_safe_block_for_left_click'
      } else {
        sentBlockDigStart = target
        bot.setControlState?.('sneak', true)
        if (sneakDelayMs > 0) await sleep(sneakDelayMs)
        bot._client.write('block_dig', {
          status: 0,
          location: target.location,
          face: target.face,
          sequence: nextSequence(bot, seqCounter)
        })
        bot._client.write('arm_animation', { hand: 0 })
        await sleep(Math.min(100, waitMs))
        if (!windowOpened) {
          bot._client.write('block_dig', {
            status: 1,
            location: target.location,
            face: target.face,
            sequence: 0
          })
        }
      }
    } else {
      errorCode = 'unknown_strategy'
    }

    if (!errorCode) {
      const deadline = now() + waitMs
      while (!windowOpened && now() < deadline) {
        await sleep(Math.min(25, Math.max(1, deadline - now())))
      }
    }
  } catch (error) {
    errorCode = error.code || 'probe_strategy_error'
  } finally {
    bot.off?.('windowOpen', onWindowOpen)
    bot._client?.off?.('open_window', onRawOpenWindow)
    bot.off?.('message', onMessage)
    bot.off?.('actionBar', onActionBar)
    if (sneakHold) {
      sneakHold.release()
    } else {
      try { bot.setControlState?.('sneak', false) } catch {}
      if (sentPlayerInputDirectly) {
        try { bot._client?.write?.('player_input', { inputs: { shift: false } }) } catch {}
      }
    }
    if (restoreLook) restoreLook()
  }

  const windowSummary = openedWindowObj ? summarizeWindow(openedWindowObj) : null
  if (windowOpened && bot.currentWindow) {
    try {
      await ensureWindowClosed(bot, { timeoutMs: 3000, now, sleep })
    } catch {}
  }

  return {
    strategy,
    opened: windowOpened,
    errorCode,
    elapsedMs: Math.max(0, Math.floor(now() - startedAt)),
    rawOpenWindowPackets: rawPackets,
    chatMessages,
    window: windowSummary,
    ...(sentBlockDigStart ? { targetBlock: sentBlockDigStart.blockName } : {})
  }
}

async function probeEnderChestOpen (bot, options = {}) {
  if (!bot) throw Object.assign(new Error('bot_unavailable'), { code: 'bot_unavailable' })

  const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const now = options.now || (() => Date.now())

  await ensureWindowClosed(bot, { timeoutMs: 3000, now, sleep })

  const found = findEnderChestSlot(bot)
  if (!found) {
    return {
      ok: false,
      winningStrategy: null,
      heldSlot: null,
      attempts: [],
      openedWindow: null,
      reason: 'ender_chest_not_in_inventory'
    }
  }

  if (isBotAirborne(bot)) {
    await ensureFlightCapability(bot, { engageFlight: true, sleep, now }).catch(() => {})
  }

  const heldSlot = await equipEnderChest(bot, found, { sleep, equipDelayMs: options.equipDelayMs })
  const strategies = selectEnderStrategies(bot, options)

  if (strategies.length === 0) {
    return {
      ok: false,
      winningStrategy: null,
      heldSlot,
      attempts: [],
      openedWindow: null,
      reason: 'no_valid_strategies'
    }
  }

  const attempts = []
  const seqCounter = { value: 1 }
  let winningAttempt = null

  for (let i = 0; i < strategies.length; i++) {
    if (i > 0) {
      const pauseMs = Number.isSafeInteger(options.betweenStrategyDelayMs) && options.betweenStrategyDelayMs >= 0
        ? options.betweenStrategyDelayMs
        : 250
      if (pauseMs > 0) await sleep(pauseMs)
    }
    const result = await runSingleStrategy(bot, strategies[i], {
      sleep,
      now,
      sneakDelayMs: options.sneakDelayMs,
      lookDelayMs: options.lookDelayMs,
      waitMs: options.waitMs,
      tickIntervalMs: options.tickIntervalMs,
      abilitiesState: options.abilitiesState,
      seqCounter
    })
    attempts.push(result)
    if (result.opened) {
      winningAttempt = result
      break
    }
  }

  return {
    ok: Boolean(winningAttempt),
    winningStrategy: winningAttempt?.strategy || null,
    heldSlot,
    attempts,
    openedWindow: winningAttempt?.window || null,
    reason: winningAttempt ? 'opened' : 'no_strategy_opened_window'
  }
}

module.exports = {
  AIRBORNE_STRATEGIES,
  DEFAULT_STRATEGIES,
  LEGACY_STRATEGIES,
  ALL_STRATEGIES,
  toNotchianYaw,
  toNotchianPitch,
  findEnderChestSlot,
  equipEnderChest,
  summarizeWindow,
  findSafeNearbySolidBlock,
  findNearestClickableBlock,
  findOpenAirLookDirection,
  lookAtDirection,
  lookAtBlock,
  lookUpToSky,
  selectEnderStrategies,
  holdSneakLoop,
  probeEnderChestOpen
}
