'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  parseChestCoord,
  normalizeMode,
  inferTopology,
  computeTargetItemCount,
  validateTaskConfig
} = require('../lib/config/taskConfig')

const {
  listPresets,
  getPreset,
  findPresets,
  savePreset,
  setActiveConfig,
  applyPreset,
  getActiveConfig,
  deletePreset
} = require('../lib/config/presetStore')

function createTempRuntime (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deliverybot-preset-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeShulkerSampleConfig (overrides = {}) {
  return {
    topology: 'many_to_many',
    mode: 'drain_once',
    sources: [
      {
        id: 'src-1',
        shard: '10',
        travelType: 'homes',
        travelTarget: 'start',
        dimension: 'overworld',
        chests: ['100 64 200', '104  64 200', '108  64 200']
      }
    ],
    targets: [
      {
        id: 'tgt-1',
        shard: '10',
        travelType: 'homes',
        travelTarget: 'end',
        dimension: 'overworld',
        chests: ['200 70 300', '201 70 300', '201 70 301', '200 70 301']
      }
    ],
    ...overrides
  }
}

test('parseChestCoord and normalizeMode handle whitespace, negative coords, and Chinese mode aliases', () => {
  assert.deepEqual(parseChestCoord('104  -10 200'), { x: 104, y: -10, z: 200 })
  assert.deepEqual(parseChestCoord('200,70,300', 'box-1'), { x: 200, y: 70, z: 300, label: 'box-1' })
  assert.throws(() => parseChestCoord('10 20'), err => err.code === 'invalid_chest_coord')

  assert.equal(normalizeMode('搬到完'), 'drain_once')
  assert.equal(normalizeMode('目標滿箱'), 'fill_target')
  assert.equal(normalizeMode('fill_target'), 'fill_target')
  assert.throws(() => normalizeMode('unknown_mode'), err => err.code === 'invalid_task_config')
})

test('validateTaskConfig supports all 4 topologies including many_to_many and fill_target mode', () => {
  assert.equal(inferTopology([{ chests: [1] }], [{ chests: [1] }]), 'one_to_one')
  assert.equal(inferTopology([{ chests: [1, 2] }], [{ chests: [1] }]), 'many_to_one')
  assert.equal(inferTopology([{ chests: [1] }], [{ chests: [1, 2] }]), 'one_to_many')
  assert.equal(inferTopology([{ chests: [1, 2, 3] }], [{ chests: [1, 2, 3, 4] }]), 'many_to_many')

  const validated = validateTaskConfig(makeShulkerSampleConfig({ mode: '目標滿箱' }))
  assert.equal(validated.topology, 'many_to_many')
  assert.equal(validated.mode, 'fill_target')
  assert.equal(validated.itemFilter.mode, 'filled_shulker_box')
  assert.equal(validated.itemFilter.shulkerRule, 'non_empty')
  assert.deepEqual(validated.sources[0].chests, [
    { x: 100, y: 64, z: 200, label: 'source-1' },
    { x: 104, y: 64, z: 200, label: 'source-2' },
    { x: 108, y: 64, z: 200, label: 'source-3' }
  ])
  assert.deepEqual(validated.targets[0].chests, [
    { x: 200, y: 70, z: 300, label: 'target-1' },
    { x: 201, y: 70, z: 300, label: 'target-2' },
    { x: 201, y: 70, z: 301, label: 'target-3' },
    { x: 200, y: 70, z: 301, label: 'target-4' }
  ])

  assert.throws(
    () => validateTaskConfig(makeShulkerSampleConfig({ topology: 'one_to_one' })),
    err => err.code === 'invalid_task_config' && err.reason === 'topology_chest_count_mismatch'
  )

  assert.equal(computeTargetItemCount('double_chests', 30), 1620)
  assert.equal(computeTargetItemCount('stacks', 10), 640)

  const custom = validateTaskConfig({
    mode: 'target_count',
    itemFilter: { customItemIds: ['minecraft:stone', 'deepslate', 'stone'] },
    quantity: { unit: 'double_chests', rawAmount: 30 },
    sources: [{ shard: '1', chests: ['0 64 0'] }],
    targets: [{ shard: '2', chests: ['10 64 10'] }]
  })
  assert.equal(custom.topology, 'one_to_one')
  assert.equal(custom.itemFilter.mode, 'custom_items')
  assert.deepEqual(custom.itemFilter.customItemIds, ['stone', 'deepslate'])
  assert.equal(custom.quantity.targetItemCount, 1620)
})

test('presetStore saves, searches, applies (with mode choice), and deletes presets cleanly', t => {
  const runtimeRoot = createTempRuntime(t)

  const saved = savePreset(
    {
      name: '搬運界符盒',
      description: '分流10 多對多搬運有貨界伏盒',
      tags: ['分流10', '多對多', '界伏盒', '界符盒'],
      config: makeShulkerSampleConfig()
    },
    { runtimeRoot }
  )
  assert.equal(saved.name, '搬運界符盒')
  assert.equal(saved.config.topology, 'many_to_many')

  assert.throws(
    () => savePreset({ name: '搬運界符盒', config: makeShulkerSampleConfig() }, { runtimeRoot }),
    err => err.code === 'preset_already_exists'
  )

  const updated = savePreset(
    {
      name: '搬運界符盒',
      description: '已更新說明',
      tags: ['分流10'],
      config: makeShulkerSampleConfig({ mode: 'fill_target' }),
      overwrite: true
    },
    { runtimeRoot }
  )
  assert.equal(updated.id, saved.id)
  assert.equal(updated.config.mode, 'fill_target')

  assert.equal(listPresets({ runtimeRoot }).length, 1)
  assert.equal(findPresets('界伏盒', { runtimeRoot }).length, 1)
  assert.equal(findPresets('界符盒', { runtimeRoot }).length, 1)
  assert.equal(findPresets('10 多對多', { runtimeRoot }).length, 1)
  assert.equal(findPresets('999', { runtimeRoot }).length, 0)

  const applied = applyPreset('搬運界符盒', { runtimeRoot, modeOverride: '搬到完' })
  assert.equal(applied.activeState.appliedPresetId, saved.id)
  assert.equal(applied.activeState.config.mode, 'drain_once')
  assert.equal(getActiveConfig({ runtimeRoot }).appliedPresetName, '搬運界符盒')

  const del = deletePreset('搬運界符盒', { runtimeRoot })
  assert.equal(del.deleted, true)
  assert.equal(getPreset('搬運界符盒', { runtimeRoot }), null)
  assert.equal(listPresets({ runtimeRoot }).length, 0)
  // Active config stays intact, with appliedPresetId cleared
  const activeAfterDelete = getActiveConfig({ runtimeRoot })
  assert.equal(activeAfterDelete.appliedPresetId, null)
  assert.equal(activeAfterDelete.config.topology, 'many_to_many')

  // Direct active config without saving a preset
  const direct = setActiveConfig(makeShulkerSampleConfig({ mode: 'fill_target' }), { runtimeRoot })
  assert.equal(direct.appliedPresetId, null)
  assert.equal(direct.config.mode, 'fill_target')
})
