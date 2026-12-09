'use strict'

const { validateEndpoint } = require('../connection/shardTravel')

const VALID_TOPOLOGIES = Object.freeze(['one_to_one', 'many_to_one', 'one_to_many', 'many_to_many'])
const VALID_MODES = Object.freeze(['drain_once', 'fill_target', 'target_count', 'continuous_watch', 'keep_stock'])
const MODE_LABELS = Object.freeze({
  drain_once: '清空來源箱',
  fill_target: '塞滿目標箱',
  target_count: '搬運固定數量',
  continuous_watch: '有貨就搬（長期掛機）',
  keep_stock: '目標補貨（低水位才搬）'
})
const TOPOLOGY_LABELS = Object.freeze({
  one_to_one: '1對1',
  many_to_one: '多對1',
  one_to_many: '1對多',
  many_to_many: '多對多'
})
const VALID_ITEM_FILTER_MODES = Object.freeze(['filled_shulker_box', 'custom_items'])
const VALID_SHULKER_RULES = Object.freeze(['non_empty', 'strict_full_27'])
const VALID_QUANTITY_UNITS = Object.freeze(['double_chests', 'items', 'stacks'])
const VALID_SOURCE_STRATEGIES = Object.freeze(['drain_sequential', 'round_robin'])
const VALID_TARGET_ROUTING = Object.freeze(['fill_sequential', 'route_by_item'])
const VALID_ENDER_FAILURE_POLICIES = Object.freeze(['fallback_inventory_only', 'strict_required'])
const VALID_LEFTOVER_POLICIES = Object.freeze([
  'return_last_emptied_source',
  'dump_endpoint',
  'return_any_source',
  'push_to_targets',
  'keep_if_next_job_same_filter',
  'stop_and_alert'
])
const LEFTOVER_POLICY_LABELS = Object.freeze({
  return_last_emptied_source: '放回最後拿空的來源箱',
  dump_endpoint: '放回指定殘留暫放箱',
  return_any_source: '依序放回有空位的來源箱',
  push_to_targets: '繼續塞入本工作目標箱',
  keep_if_next_job_same_filter: '下一工作相同篩選時保留',
  stop_and_alert: '停機告警由人工處理'
})

const MODE_ALIASES = Object.freeze({
  drain_once: 'drain_once',
  '搬到完': 'drain_once',
  '清空來源箱': 'drain_once',
  fill_target: 'fill_target',
  '目標滿箱': 'fill_target',
  '塞滿目標箱': 'fill_target',
  '滿箱': 'fill_target',
  target_count: 'target_count',
  '搬指定數量': 'target_count',
  '搬運固定數量': 'target_count',
  continuous_watch: 'continuous_watch',
  '持續守候': 'continuous_watch',
  '有貨就搬（長期掛機）': 'continuous_watch',
  '有貨就搬': 'continuous_watch',
  keep_stock: 'keep_stock',
  '維持水位': 'keep_stock',
  '目標補貨（低水位才搬）': 'keep_stock',
  '目標補貨': 'keep_stock'
})

const configError = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra })

function normalizeMode (value, fallback = 'drain_once') {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value !== 'string') throw configError('invalid_task_config', { reason: 'invalid_mode', mode: value })
  const key = value.trim()
  const lower = key.toLowerCase()
  const resolved = MODE_ALIASES[key] || MODE_ALIASES[lower]
  if (!resolved || !VALID_MODES.includes(resolved)) {
    throw configError('invalid_task_config', { reason: 'invalid_mode', mode: value })
  }
  return resolved
}

function parseChestCoord (input, defaultLabel = '') {
  if (typeof input === 'string') {
    const tokens = input.trim().replaceAll(',', ' ').split(/\s+/).filter(Boolean)
    if (tokens.length !== 3 || tokens.some(t => !/^-?\d+$/.test(t))) {
      throw configError('invalid_chest_coord', { input })
    }
    return {
      x: Number(tokens[0]),
      y: Number(tokens[1]),
      z: Number(tokens[2]),
      ...(defaultLabel ? { label: defaultLabel } : {})
    }
  }
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    if (!['x', 'y', 'z'].every(axis => Number.isFinite(input[axis]))) {
      throw configError('invalid_chest_coord', { input })
    }
    const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim() : defaultLabel
    return {
      x: Math.floor(input.x),
      y: Math.floor(input.y),
      z: Math.floor(input.z),
      ...(label ? { label } : {})
    }
  }
  throw configError('invalid_chest_coord', { input })
}

function countTotalChests (endpoints) {
  if (!Array.isArray(endpoints)) return 0
  return endpoints.reduce((sum, ep) => sum + (Array.isArray(ep?.chests) ? ep.chests.length : 0), 0)
}

function inferTopology (sources, targets) {
  const srcCount = countTotalChests(sources)
  const tgtCount = countTotalChests(targets)
  if (srcCount > 1 && tgtCount > 1) return 'many_to_many'
  if (srcCount > 1) return 'many_to_one'
  if (tgtCount > 1) return 'one_to_many'
  return 'one_to_one'
}

function computeTargetItemCount (unit, rawAmount) {
  if (!VALID_QUANTITY_UNITS.includes(unit)) {
    throw configError('invalid_task_config', { reason: 'invalid_quantity_unit', unit })
  }
  if (!Number.isSafeInteger(rawAmount) || rawAmount < 0) {
    throw configError('invalid_task_config', { reason: 'invalid_quantity_amount', rawAmount })
  }
  if (unit === 'double_chests') return rawAmount * 54
  if (unit === 'stacks') return rawAmount * 64
  return rawAmount
}

function normalizeEndpointForConfig (endpoint, defaultRole) {
  if (!endpoint || typeof endpoint !== 'object' || Array.isArray(endpoint)) {
    throw configError('invalid_task_config', { reason: 'invalid_endpoint_object', role: defaultRole })
  }
  const normalizedChests = Array.isArray(endpoint.chests)
    ? endpoint.chests.map((c, idx) => parseChestCoord(c, typeof c?.label === 'string' ? c.label : `${defaultRole}-${idx + 1}`))
    : []
  return validateEndpoint({ ...endpoint, chests: normalizedChests }, { defaultRole })
}

function normalizeLeftoverConfig (rawLeftover) {
  const input = rawLeftover && typeof rawLeftover === 'object' && !Array.isArray(rawLeftover) ? rawLeftover : {}
  let dumpEndpoint = null
  if (input.dumpEndpoint && typeof input.dumpEndpoint === 'object' && Array.isArray(input.dumpEndpoint.chests) && input.dumpEndpoint.chests.length > 0) {
    dumpEndpoint = normalizeEndpointForConfig(input.dumpEndpoint, 'leftover')
  }

  let policy = typeof input.policy === 'string' && input.policy.trim() ? input.policy.trim() : null
  if (!policy || policy === 'auto') {
    policy = dumpEndpoint ? 'dump_endpoint' : 'return_last_emptied_source'
  }
  if (!VALID_LEFTOVER_POLICIES.includes(policy)) {
    throw configError('invalid_task_config', { reason: 'invalid_leftover_policy', policy })
  }
  if (policy === 'dump_endpoint' && !dumpEndpoint) {
    throw configError('invalid_task_config', { reason: 'dump_endpoint_required' })
  }

  const defaultChain = policy === 'dump_endpoint'
    ? ['return_last_emptied_source', 'return_any_source', 'stop_and_alert']
    : dumpEndpoint
      ? ['return_any_source', 'dump_endpoint', 'stop_and_alert']
      : ['return_any_source', 'stop_and_alert']

  const rawChain = Array.isArray(input.fallbackChain) ? input.fallbackChain : defaultChain
  const normalizedChain = []
  for (const step of rawChain) {
    const s = String(step || '').trim()
    if (!VALID_LEFTOVER_POLICIES.includes(s)) continue
    if (s === policy || normalizedChain.includes(s)) continue
    if (s === 'dump_endpoint' && !dumpEndpoint) continue
    normalizedChain.push(s)
  }
  if (policy !== 'stop_and_alert' && !normalizedChain.includes('stop_and_alert')) {
    normalizedChain.push('stop_and_alert')
  }

  return {
    policy,
    dumpEndpoint,
    fallbackChain: normalizedChain
  }
}

function normalizeLimitsConfig (rawLimits) {
  const input = rawLimits && typeof rawLimits === 'object' && !Array.isArray(rawLimits) ? rawLimits : {}
  const parseOptPosInt = (val, field) => {
    if (val === undefined || val === null || val === '') return null
    const n = Number(val)
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw configError('invalid_task_config', { reason: `invalid_${field}`, value: val })
    }
    return n
  }
  return {
    maxTrips: parseOptPosInt(input.maxTrips, 'max_trips'),
    maxDurationMinutes: parseOptPosInt(input.maxDurationMinutes, 'max_duration_minutes')
  }
}

function filtersMayOverlap (filterA, filterB) {
  if (!filterA || !filterB) return false
  const modeA = filterA.mode || 'filled_shulker_box'
  const modeB = filterB.mode || 'filled_shulker_box'
  if (modeA === 'filled_shulker_box' && modeB === 'filled_shulker_box') return true
  const isShulkerId = id => id === 'shulker_box' || String(id).endsWith('_shulker_box')
  const idsA = Array.isArray(filterA.customItemIds) ? filterA.customItemIds : []
  const idsB = Array.isArray(filterB.customItemIds) ? filterB.customItemIds : []
  if (modeA === 'filled_shulker_box' && modeB === 'custom_items') {
    return idsB.some(isShulkerId)
  }
  if (modeB === 'filled_shulker_box' && modeA === 'custom_items') {
    return idsA.some(isShulkerId)
  }
  const setA = new Set(idsA)
  return idsB.some(id => setA.has(id))
}

function validateTaskConfig (rawConfig) {
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    throw configError('invalid_task_config', { reason: 'config_not_object' })
  }

  const rawSources = Array.isArray(rawConfig.sources) ? rawConfig.sources : []
  const rawTargets = Array.isArray(rawConfig.targets) ? rawConfig.targets : []
  if (rawSources.length === 0) throw configError('invalid_task_config', { reason: 'sources_empty' })
  if (rawTargets.length === 0) throw configError('invalid_task_config', { reason: 'targets_empty' })

  const sources = rawSources.map(ep => normalizeEndpointForConfig(ep, 'source'))
  const targets = rawTargets.map(ep => normalizeEndpointForConfig(ep, 'target'))

  const srcChestCount = countTotalChests(sources)
  const tgtChestCount = countTotalChests(targets)
  const topology = rawConfig.topology ? String(rawConfig.topology).trim() : inferTopology(sources, targets)
  if (!VALID_TOPOLOGIES.includes(topology)) {
    throw configError('invalid_task_config', { reason: 'invalid_topology', topology })
  }

  if (topology === 'one_to_one' && (srcChestCount !== 1 || tgtChestCount !== 1)) {
    throw configError('invalid_task_config', { reason: 'topology_chest_count_mismatch', topology, srcChestCount, tgtChestCount })
  }
  if (topology === 'many_to_one' && tgtChestCount !== 1) {
    throw configError('invalid_task_config', { reason: 'topology_chest_count_mismatch', topology, srcChestCount, tgtChestCount })
  }
  if (topology === 'one_to_many' && srcChestCount !== 1) {
    throw configError('invalid_task_config', { reason: 'topology_chest_count_mismatch', topology, srcChestCount, tgtChestCount })
  }

  const mode = normalizeMode(rawConfig.mode, 'drain_once')
  const account = typeof rawConfig.account === 'string' && rawConfig.account.trim() ? rawConfig.account.trim() : 'default'

  const sourceStrategy = rawConfig.sourceStrategy ? String(rawConfig.sourceStrategy).trim() : 'drain_sequential'
  if (!VALID_SOURCE_STRATEGIES.includes(sourceStrategy)) {
    throw configError('invalid_task_config', { reason: 'invalid_source_strategy', sourceStrategy })
  }

  const targetRouting = rawConfig.targetRouting ? String(rawConfig.targetRouting).trim() : 'fill_sequential'
  if (!VALID_TARGET_ROUTING.includes(targetRouting)) {
    throw configError('invalid_task_config', { reason: 'invalid_target_routing', targetRouting })
  }

  const rawFilter = rawConfig.itemFilter || {}
  const rawIds = Array.isArray(rawFilter.customItemIds)
    ? rawFilter.customItemIds
    : (typeof rawFilter.customItemIds === 'string' ? rawFilter.customItemIds.split(',') : [])
  const customItemIds = [...new Set(
    rawIds
      .map(id => String(id || '').trim().toLowerCase().replace(/^minecraft:/, ''))
      .filter(Boolean)
  )]
  const filterMode = rawFilter.mode
    ? String(rawFilter.mode).trim()
    : (customItemIds.length > 0 ? 'custom_items' : 'filled_shulker_box')
  if (!VALID_ITEM_FILTER_MODES.includes(filterMode)) {
    throw configError('invalid_task_config', { reason: 'invalid_item_filter_mode', filterMode })
  }
  const shulkerRule = rawFilter.shulkerRule ? String(rawFilter.shulkerRule).trim() : 'non_empty'
  if (!VALID_SHULKER_RULES.includes(shulkerRule)) {
    throw configError('invalid_task_config', { reason: 'invalid_shulker_rule', shulkerRule })
  }
  if (filterMode === 'custom_items' && customItemIds.length === 0) {
    throw configError('invalid_task_config', { reason: 'custom_item_ids_empty' })
  }

  const rawQty = rawConfig.quantity || {}
  const unit = rawQty.unit ? String(rawQty.unit).trim() : 'items'
  const rawAmount = rawQty.rawAmount !== undefined && rawQty.rawAmount !== null ? Number(rawQty.rawAmount) : 0
  if (mode === 'target_count' && (!Number.isSafeInteger(rawAmount) || rawAmount <= 0)) {
    throw configError('invalid_task_config', { reason: 'target_count_requires_positive_amount', rawAmount })
  }
  const targetItemCount = computeTargetItemCount(unit, Number.isSafeInteger(rawAmount) ? rawAmount : 0)

  const rawEnder = rawConfig.enderChest || {}
  const enderPolicy = rawEnder.onFailure ? String(rawEnder.onFailure).trim() : 'fallback_inventory_only'
  if (!VALID_ENDER_FAILURE_POLICIES.includes(enderPolicy)) {
    throw configError('invalid_task_config', { reason: 'invalid_ender_policy', enderPolicy })
  }

  const rawHopper = rawConfig.hopperOptions || {}
  const positiveInt = (val, def, max = 3600000) => {
    if (val === undefined || val === null) return def
    const n = Number(val)
    if (!Number.isSafeInteger(n) || n < 1 || n > max) {
      throw configError('invalid_task_config', { reason: 'invalid_hopper_option', value: val })
    }
    return n
  }
  const radiusVal = rawHopper.interactRadius === undefined || rawHopper.interactRadius === null
    ? 4.5
    : Number(rawHopper.interactRadius)
  if (!Number.isFinite(radiusVal) || radiusVal < 1 || radiusVal > 6) {
    throw configError('invalid_task_config', { reason: 'invalid_interact_radius', interactRadius: rawHopper.interactRadius })
  }
  const skipTravelWithinBlocks = rawHopper.skipTravelWithinBlocks === undefined || rawHopper.skipTravelWithinBlocks === null
    ? 12
    : Number(rawHopper.skipTravelWithinBlocks)
  if (!Number.isFinite(skipTravelWithinBlocks) || skipTravelWithinBlocks < 0 || skipTravelWithinBlocks > 64) {
    throw configError('invalid_task_config', { reason: 'invalid_skip_travel_distance', skipTravelWithinBlocks: rawHopper.skipTravelWithinBlocks })
  }

  const leftover = normalizeLeftoverConfig(rawConfig.leftover)
  const limits = normalizeLimitsConfig(rawConfig.limits)

  return {
    schemaVersion: '1.0.0',
    account,
    topology,
    mode,
    sourceStrategy,
    targetRouting,
    itemFilter: {
      mode: filterMode,
      shulkerRule,
      customItemIds
    },
    quantity: {
      unit,
      rawAmount: Number.isSafeInteger(rawAmount) ? rawAmount : 0,
      targetItemCount
    },
    enderChest: {
      enabled: rawEnder.enabled !== false,
      onFailure: enderPolicy
    },
    hopperOptions: {
      sourceRefillWaitMs: positiveInt(rawHopper.sourceRefillWaitMs, 4000),
      sourceEmptyConfirmCount: positiveInt(rawHopper.sourceEmptyConfirmCount, 3, 20),
      targetDrainWaitMs: positiveInt(rawHopper.targetDrainWaitMs, 4000),
      targetFullConfirmCount: positiveInt(rawHopper.targetFullConfirmCount, 2, 20),
      maxTargetFullWaitMs: positiveInt(rawHopper.maxTargetFullWaitMs, 120000),
      interactRadius: radiusVal,
      skipTravelWithinBlocks
    },
    leftover,
    limits,
    sources,
    targets
  }
}

module.exports = {
  VALID_TOPOLOGIES,
  VALID_MODES,
  MODE_LABELS,
  TOPOLOGY_LABELS,
  VALID_ITEM_FILTER_MODES,
  VALID_SHULKER_RULES,
  VALID_QUANTITY_UNITS,
  VALID_SOURCE_STRATEGIES,
  VALID_TARGET_ROUTING,
  VALID_ENDER_FAILURE_POLICIES,
  VALID_LEFTOVER_POLICIES,
  LEFTOVER_POLICY_LABELS,
  configError,
  normalizeMode,
  parseChestCoord,
  countTotalChests,
  inferTopology,
  computeTargetItemCount,
  normalizeEndpointForConfig,
  normalizeLeftoverConfig,
  normalizeLimitsConfig,
  filtersMayOverlap,
  validateTaskConfig
}
