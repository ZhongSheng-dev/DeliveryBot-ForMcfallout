'use strict'

function isShulkerBoxName (name) {
  return typeof name === 'string' && (name === 'shulker_box' || name.endsWith('_shulker_box'))
}

function getContainerComponent (item) {
  if (Array.isArray(item.components)) {
    return item.components.find(c => c && c.type === 'container') || null
  }
  if (item.componentMap && typeof item.componentMap.get === 'function') {
    return item.componentMap.get('container') || null
  }
  return null
}

function parseSlotEntry (entry, mcData) {
  if (entry === null || entry === undefined) return { empty: true }
  if (typeof entry !== 'object') return { error: 'invalid_slot_entry_type' }

  // Raw 1.21.11 protocol Slot format: { itemCount, itemId? }
  if (Object.hasOwn(entry, 'itemCount')) {
    const count = Number(entry.itemCount)
    if (!Number.isFinite(count) || count < 0) return { error: 'invalid_item_count' }
    if (count === 0) return { empty: true }
    const itemId = entry.itemId
    const meta = Number.isSafeInteger(itemId) ? mcData?.items?.[itemId] : null
    const name = typeof entry.name === 'string' && entry.name
      ? entry.name
      : (meta?.name || (Number.isSafeInteger(itemId) ? `item#${itemId}` : null))
    if (!name) return { error: 'missing_item_id' }
    const stackSize = Number.isSafeInteger(entry.stackSize) && entry.stackSize > 0
      ? entry.stackSize
      : (meta?.stackSize || 64)
    return { empty: false, name, count, stackSize }
  }

  // Prismarine-item or simplified object format: { name / type, count }
  if (Object.hasOwn(entry, 'count') || Object.hasOwn(entry, 'name') || Object.hasOwn(entry, 'type')) {
    const count = Number(entry.count ?? 1)
    if (!Number.isFinite(count) || count < 0) return { error: 'invalid_item_count' }
    if (count === 0) return { empty: true }
    const metaByName = typeof entry.name === 'string' ? mcData?.itemsByName?.[entry.name] : null
    const metaByType = Number.isSafeInteger(entry.type) ? mcData?.items?.[entry.type] : null
    const name = typeof entry.name === 'string' && entry.name ? entry.name : metaByType?.name
    if (!name) return { error: 'missing_item_name' }
    const stackSize = Number.isSafeInteger(entry.stackSize) && entry.stackSize > 0
      ? entry.stackSize
      : (metaByName?.stackSize || metaByType?.stackSize || 64)
    return { empty: false, name, count, stackSize }
  }

  return { error: 'unrecognized_container_slot_entry' }
}

function parseNbtEntry (entry, mcData) {
  if (!entry || typeof entry !== 'object') return { error: 'invalid_nbt_entry' }
  const rawId = entry.id?.value ?? entry.id
  const rawCount = entry.Count?.value ?? entry.count?.value ?? entry.Count ?? entry.count
  const count = Number(rawCount)
  if (typeof rawId !== 'string' || !rawId.trim() || !Number.isFinite(count) || count < 0) {
    return { error: 'invalid_nbt_item_fields' }
  }
  if (count === 0) return { empty: true }
  const name = rawId.trim().toLowerCase().replace(/^minecraft:/, '')
  const stackSize = mcData?.itemsByName?.[name]?.stackSize || 64
  return { empty: false, name, count, stackSize }
}

function summarizeEntries (parsedItems) {
  const countsByName = new Map()
  let filledSlots = 0
  let fullSlots = 0
  let totalItemCount = 0

  for (const item of parsedItems) {
    filledSlots++
    totalItemCount += item.count
    if (item.count >= item.stackSize) fullSlots++
    countsByName.set(item.name, (countsByName.get(item.name) || 0) + item.count)
  }

  let primaryItem = null
  let maxCount = -1
  for (const [name, qty] of countsByName.entries()) {
    if (qty > maxCount) {
      maxCount = qty
      primaryItem = name
    }
  }

  let status = 'empty'
  if (filledSlots > 0) {
    status = filledSlots >= 27 && fullSlots >= 27 ? 'strict_full_27' : 'non_empty'
  }

  return {
    isShulker: true,
    status,
    filledSlots,
    fullSlots,
    totalSlots: 27,
    totalItemCount,
    primaryItem,
    items: parsedItems,
    parseWarning: null
  }
}

function inspectShulkerBox (item, { mcData = null } = {}) {
  if (!item || !isShulkerBoxName(item.name)) {
    return {
      isShulker: false,
      status: 'not_shulker',
      filledSlots: 0,
      fullSlots: 0,
      totalSlots: 27,
      totalItemCount: 0,
      primaryItem: null,
      items: [],
      parseWarning: null
    }
  }

  const containerComp = getContainerComponent(item)
  if (containerComp) {
    const rawContents = Array.isArray(containerComp.data)
      ? containerComp.data
      : containerComp.data?.contents
    if (!Array.isArray(rawContents)) {
      return {
        isShulker: true,
        status: 'unknown',
        filledSlots: 0,
        fullSlots: 0,
        totalSlots: 27,
        totalItemCount: 0,
        primaryItem: null,
        items: [],
        parseWarning: 'malformed_container_component'
      }
    }

    const parsed = []
    for (const entry of rawContents) {
      const res = parseSlotEntry(entry, mcData)
      if (res.error) {
        return {
          isShulker: true,
          status: 'unknown',
          filledSlots: 0,
          fullSlots: 0,
          totalSlots: 27,
          totalItemCount: 0,
          primaryItem: null,
          items: [],
          parseWarning: res.error
        }
      }
      if (!res.empty) parsed.push({ name: res.name, count: res.count, stackSize: res.stackSize })
    }
    return summarizeEntries(parsed)
  }

  const blockEntityTag = item.nbt?.value?.BlockEntityTag?.value
  if (blockEntityTag && Object.hasOwn(blockEntityTag, 'Items')) {
    const nbtItems = blockEntityTag.Items?.value?.value
    if (!Array.isArray(nbtItems)) {
      return {
        isShulker: true,
        status: 'unknown',
        filledSlots: 0,
        fullSlots: 0,
        totalSlots: 27,
        totalItemCount: 0,
        primaryItem: null,
        items: [],
        parseWarning: 'unrecognized_nbt_items'
      }
    }
    const parsed = []
    for (const entry of nbtItems) {
      const res = parseNbtEntry(entry, mcData)
      if (res.error) {
        return {
          isShulker: true,
          status: 'unknown',
          filledSlots: 0,
          fullSlots: 0,
          totalSlots: 27,
          totalItemCount: 0,
          primaryItem: null,
          items: [],
          parseWarning: res.error
        }
      }
      if (!res.empty) parsed.push({ name: res.name, count: res.count, stackSize: res.stackSize })
    }
    return summarizeEntries(parsed)
  }

  if (item.components !== undefined && !Array.isArray(item.components)) {
    return {
      isShulker: true,
      status: 'unknown',
      filledSlots: 0,
      fullSlots: 0,
      totalSlots: 27,
      totalItemCount: 0,
      primaryItem: null,
      items: [],
      parseWarning: 'malformed_components_collection'
    }
  }

  return summarizeEntries([])
}

function isShulkerMatchingRule (inspection, rule = 'non_empty') {
  if (!inspection || !inspection.isShulker) return false
  if (inspection.status === 'unknown' || inspection.status === 'empty' || inspection.status === 'not_shulker') {
    return false
  }
  if (rule === 'strict_full_27') {
    return inspection.status === 'strict_full_27'
  }
  return inspection.status === 'non_empty' || inspection.status === 'strict_full_27'
}

module.exports = {
  isShulkerBoxName,
  inspectShulkerBox,
  isShulkerMatchingRule
}
