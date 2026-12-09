'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const {
  isShulkerBoxName,
  inspectShulkerBox,
  isShulkerMatchingRule
} = require('../lib/inventory/shulkerInspector')
const {
  formatQuantitySummary,
  matchesItemFilter,
  getRoutingItemKey
} = require('../lib/inventory/itemFilter')

const fakeMcData = {
  items: {
    1: { name: 'stone', stackSize: 64 },
    2: { name: 'diamond_pickaxe', stackSize: 1 }
  },
  itemsByName: {
    stone: { name: 'stone', stackSize: 64 },
    diamond_pickaxe: { name: 'diamond_pickaxe', stackSize: 1 }
  }
}

test('shulkerInspector handles 1.21.11 Data Components, legacy NBT, empty boxes, and corrupt payloads', () => {
  assert.equal(isShulkerBoxName('shulker_box'), true)
  assert.equal(isShulkerBoxName('blue_shulker_box'), true)
  assert.equal(isShulkerBoxName('chest'), false)

  // Empty shulker box
  const emptyBox = { name: 'shulker_box', count: 1 }
  const emptyRes = inspectShulkerBox(emptyBox, { mcData: fakeMcData })
  assert.equal(emptyRes.status, 'empty')
  assert.equal(isShulkerMatchingRule(emptyRes, 'non_empty'), false)

  // 1.21.11 Data Component non-empty shulker box
  const partialBox = {
    name: 'white_shulker_box',
    count: 1,
    components: [
      {
        type: 'container',
        data: {
          contents: [
            { itemCount: 64, itemId: 1 },
            { itemCount: 0 }
          ]
        }
      }
    ]
  }
  const partialRes = inspectShulkerBox(partialBox, { mcData: fakeMcData })
  assert.equal(partialRes.status, 'non_empty')
  assert.equal(partialRes.filledSlots, 1)
  assert.equal(partialRes.primaryItem, 'stone')
  assert.equal(isShulkerMatchingRule(partialRes, 'non_empty'), true)
  assert.equal(isShulkerMatchingRule(partialRes, 'strict_full_27'), false)

  // Strict full 27 slots (including unstackable stackSize=1)
  const fullContents = Array.from({ length: 26 }, () => ({ itemCount: 64, itemId: 1 }))
  fullContents.push({ itemCount: 1, itemId: 2 })
  const fullBox = {
    name: 'shulker_box',
    count: 1,
    components: [{ type: 'container', data: fullContents }]
  }
  const fullRes = inspectShulkerBox(fullBox, { mcData: fakeMcData })
  assert.equal(fullRes.status, 'strict_full_27')
  assert.equal(fullRes.fullSlots, 27)
  assert.equal(isShulkerMatchingRule(fullRes, 'strict_full_27'), true)

  // Legacy NBT fallback
  const nbtBox = {
    name: 'lime_shulker_box',
    count: 1,
    nbt: {
      value: {
        BlockEntityTag: {
          value: {
            Items: {
              value: {
                value: [{ id: { value: 'minecraft:stone' }, Count: { value: 32 } }]
              }
            }
          }
        }
      }
    }
  }
  const nbtRes = inspectShulkerBox(nbtBox, { mcData: fakeMcData })
  assert.equal(nbtRes.status, 'non_empty')
  assert.equal(nbtRes.totalItemCount, 32)

  // Corrupt container component -> unknown, never misclassified
  const corruptBox = {
    name: 'red_shulker_box',
    count: 1,
    components: [{ type: 'container', data: 'bad_payload' }]
  }
  const corruptRes = inspectShulkerBox(corruptBox, { mcData: fakeMcData })
  assert.equal(corruptRes.status, 'unknown')
  assert.equal(corruptRes.parseWarning, 'malformed_container_component')
  assert.equal(isShulkerMatchingRule(corruptRes, 'non_empty'), false)
})

test('itemFilter matches filled shulkers vs custom items, protects ender_chest, and formats double chest summaries', () => {
  const filledShulker = {
    name: 'blue_shulker_box',
    count: 1,
    components: [{ type: 'container', data: [{ itemCount: 64, itemId: 1 }] }]
  }
  const emptyShulker = { name: 'blue_shulker_box', count: 1 }
  const enderChest = { name: 'ender_chest', count: 1 }

  const defaultFilter = { mode: 'filled_shulker_box', shulkerRule: 'non_empty', customItemIds: [] }
  assert.equal(matchesItemFilter(filledShulker, defaultFilter, { mcData: fakeMcData }), true)
  assert.equal(matchesItemFilter(emptyShulker, defaultFilter, { mcData: fakeMcData }), false)
  assert.equal(matchesItemFilter(enderChest, defaultFilter, { mcData: fakeMcData }), false)
  assert.equal(matchesItemFilter(filledShulker, defaultFilter, { mcData: fakeMcData, reservedSlots: new Set([36]), slotIndex: 36 }), false)

  const customFilter = { mode: 'custom_items', shulkerRule: 'non_empty', customItemIds: ['blue_shulker_box', 'stone'] }
  assert.equal(matchesItemFilter(emptyShulker, customFilter, { mcData: fakeMcData }), true)
  assert.equal(getRoutingItemKey(filledShulker, { mcData: fakeMcData }), 'stone')

  const summary = formatQuantitySummary(1620)
  assert.equal(summary.doubleChests, 30)
  assert.equal(summary.remainderBoxes, 0)
  assert.equal(summary.estimatedTripsWithEnder, 27)
})
