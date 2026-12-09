'use strict'

const { computeTargetItemCount } = require('../config/taskConfig')
const { isShulkerBoxName, inspectShulkerBox, isShulkerMatchingRule } = require('./shulkerInspector')

const DEFAULT_PROTECTED_ITEMS = new Set([
  'ender_chest',
  'bone',
  'debug_stick',
  'diamond_pickaxe',
  'netherite_pickaxe',
  'iron_pickaxe',
  'golden_pickaxe',
  'stone_pickaxe',
  'wooden_pickaxe',
  'diamond_shovel',
  'netherite_shovel',
  'iron_shovel',
  'diamond_axe',
  'netherite_axe',
  'iron_axe',
  'diamond_sword',
  'netherite_sword',
  'iron_sword'
])

function formatQuantitySummary (itemCount) {
  const items = Number.isSafeInteger(itemCount) && itemCount > 0 ? itemCount : 0
  const doubleChests = Math.floor(items / 54)
  const remainderBoxes = items % 54
  const estimatedTripsWithEnder = items > 0 ? Math.ceil(items / 61) : 0
  const estimatedTripsWithoutEnder = items > 0 ? Math.ceil(items / 34) : 0
  return {
    items,
    doubleChests,
    remainderBoxes,
    estimatedTripsWithEnder,
    estimatedTripsWithoutEnder
  }
}

function normalizeItemName (name) {
  return typeof name === 'string' ? name.trim().toLowerCase().replace(/^minecraft:/, '') : ''
}

function matchesItemFilter (item, itemFilter = { mode: 'filled_shulker_box', shulkerRule: 'non_empty', customItemIds: [] }, options = {}) {
  if (!item || typeof item.name !== 'string') return false
  if (options.reservedSlots && options.slotIndex !== undefined && options.reservedSlots.has(options.slotIndex)) {
    return false
  }
  const normalizedName = normalizeItemName(item.name)
  if (options.protectDefaults !== false && normalizedName === 'ender_chest' && itemFilter?.mode !== 'custom_items') {
    return false
  }

  if (itemFilter?.mode === 'custom_items') {
    const allowed = Array.isArray(itemFilter.customItemIds) ? itemFilter.customItemIds : []
    return allowed.includes(normalizedName)
  }

  if (!isShulkerBoxName(normalizedName)) return false
  const inspection = inspectShulkerBox(item, { mcData: options.mcData })
  if (inspection.parseWarning && typeof options.onParseWarning === 'function') {
    options.onParseWarning(inspection, item)
  }
  return isShulkerMatchingRule(inspection, itemFilter?.shulkerRule || 'non_empty')
}

function getRoutingItemKey (item, { mcData = null } = {}) {
  if (!item || typeof item.name !== 'string') return null
  const name = normalizeItemName(item.name)
  if (isShulkerBoxName(name)) {
    const inspection = inspectShulkerBox(item, { mcData })
    if (inspection.primaryItem) return inspection.primaryItem
  }
  return name
}

module.exports = {
  DEFAULT_PROTECTED_ITEMS,
  computeTargetItemCount,
  formatQuantitySummary,
  normalizeItemName,
  matchesItemFilter,
  getRoutingItemKey
}
