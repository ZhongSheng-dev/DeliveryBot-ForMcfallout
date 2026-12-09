'use strict'

const fs = require('node:fs')
const {
  MODE_LABELS,
  TOPOLOGY_LABELS,
  countTotalChests,
  parseChestCoord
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

function printHelp () {
  process.stdout.write(`DeliveryBot - 自訂暫存 (Preset) 管理工具

Usage:
  node scripts/presets.js <command> [options]

Commands:
  list                          列出所有暫存設定
  find <keyword>                搜尋暫存設定（名稱、分流、拓撲、標籤）
  show <id|name>                顯示暫存完整座標與設定
  save [options]                新增或覆寫暫存（可選 --no-save 僅套用）
  apply <id|name> [--mode ...]  套用暫存至 active-config.json（可切換搬到完/目標滿箱）
  active                        檢視目前套用中的設定
  delete <id|name>              刪除指定暫存

Save Options:
  --name <name>                 暫存名稱（save 必填，除非使用 --no-save）
  --description <text>          備註說明
  --tag <tag>                   標籤（可重複指定）
  --from-file <path>            從 JSON 檔載入設定
  --account <id|name>           帳號（預設 default）
  --topology <type>             one_to_one | many_to_one | one_to_many | many_to_many
  --mode <mode>                 drain_once (搬到完) | fill_target (目標滿箱) | target_count | continuous_watch | keep_stock
  --shard <n>                   同時設定來源與目標分流
  --source-shard <n>            來源分流
  --target-shard <n>            目標分流
  --source-home <name>          來源 /homes 名稱（預設 start）
  --target-home <name>          目標 /homes 名稱（預設 end）
  --source-warp <name>          改用 /warp 作為來源傳送
  --target-warp <name>          改用 /warp 作為目標傳送
  --dimension <dim>             維度（預設 overworld）
  --source "<x y z>"            來源箱座標（可重複多次）
  --target "<x y z>"            目標箱座標（可重複多次）
  --item-id <id1,id2>           自訂搬運 item id（未填則預設有貨界伏盒）
  --overwrite                   同名暫存存在時允許覆寫
  --apply                       暫存後立即設為使用中設定
  --no-save                     不建立暫存，直接設為使用中設定
  --help, -h                    顯示說明
`)
}

function parseSaveArgs (argv) {
  const opts = {
    name: null,
    description: '',
    tags: [],
    fromFile: null,
    account: 'default',
    topology: null,
    mode: 'drain_once',
    sourceShard: null,
    targetShard: null,
    sourceHome: 'start',
    targetHome: 'end',
    sourceWarp: null,
    targetWarp: null,
    dimension: 'overworld',
    sources: [],
    targets: [],
    itemIds: [],
    overwrite: false,
    apply: false,
    noSave: false
  }

  const next = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`)
    return argv[i + 1]
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--overwrite') opts.overwrite = true
    else if (arg === '--apply') opts.apply = true
    else if (arg === '--no-save') opts.noSave = true
    else if (arg === '--name') opts.name = next(i++, arg)
    else if (arg === '--description') opts.description = next(i++, arg)
    else if (arg === '--tag') opts.tags.push(next(i++, arg))
    else if (arg === '--from-file') opts.fromFile = next(i++, arg)
    else if (arg === '--account') opts.account = next(i++, arg)
    else if (arg === '--topology') opts.topology = next(i++, arg)
    else if (arg === '--mode') opts.mode = next(i++, arg)
    else if (arg === '--shard') {
      const s = next(i++, arg)
      opts.sourceShard = s
      opts.targetShard = s
    } else if (arg === '--source-shard') opts.sourceShard = next(i++, arg)
    else if (arg === '--target-shard') opts.targetShard = next(i++, arg)
    else if (arg === '--source-home') opts.sourceHome = next(i++, arg)
    else if (arg === '--target-home') opts.targetHome = next(i++, arg)
    else if (arg === '--source-warp') opts.sourceWarp = next(i++, arg)
    else if (arg === '--target-warp') opts.targetWarp = next(i++, arg)
    else if (arg === '--dimension') opts.dimension = next(i++, arg)
    else if (arg === '--source') opts.sources.push(parseChestCoord(next(i++, arg)))
    else if (arg === '--target') opts.targets.push(parseChestCoord(next(i++, arg)))
    else if (arg === '--item-id') opts.itemIds.push(...next(i++, arg).split(',').map(s => s.trim()).filter(Boolean))
    else throw new Error(`Unknown option: ${arg}`)
  }
  return opts
}

function formatPresetLine (preset) {
  const cfg = preset.config
  const topoLabel = TOPOLOGY_LABELS[cfg.topology] || cfg.topology
  const modeLabel = MODE_LABELS[cfg.mode] || cfg.mode
  const srcShards = [...new Set(cfg.sources.map(s => s.shard))].join(',')
  const tgtShards = [...new Set(cfg.targets.map(t => t.shard))].join(',')
  const srcCount = countTotalChests(cfg.sources)
  const tgtCount = countTotalChests(cfg.targets)
  const itemDesc = cfg.itemFilter.mode === 'custom_items'
    ? `自訂(${cfg.itemFilter.customItemIds.join(',')})`
    : `有貨界伏盒(${cfg.itemFilter.shulkerRule})`
  return `- ${preset.name} [${preset.id}] | ${topoLabel} (${cfg.topology}) | 模式: ${modeLabel} (${cfg.mode}) | 分流: ${srcShards} -> ${tgtShards} | 箱數: ${srcCount} -> ${tgtCount} | 物品: ${itemDesc}`
}

function buildConfigFromSaveOpts (opts) {
  if (opts.fromFile) {
    const raw = JSON.parse(fs.readFileSync(opts.fromFile, 'utf8').replace(/^\uFEFF/, ''))
    return raw.config || raw
  }
  return {
    account: opts.account,
    ...(opts.topology ? { topology: opts.topology } : {}),
    mode: opts.mode,
    ...(opts.itemIds.length ? { itemFilter: { mode: 'custom_items', customItemIds: opts.itemIds } } : {}),
    sources: [
      {
        id: 'src-1',
        shard: opts.sourceShard,
        travelType: opts.sourceWarp ? 'warp' : 'homes',
        travelTarget: opts.sourceWarp || opts.sourceHome,
        dimension: opts.dimension,
        chests: opts.sources
      }
    ],
    targets: [
      {
        id: 'tgt-1',
        shard: opts.targetShard,
        travelType: opts.targetWarp ? 'warp' : 'homes',
        travelTarget: opts.targetWarp || opts.targetHome,
        dimension: opts.dimension,
        chests: opts.targets
      }
    ]
  }
}

function main () {
  const argv = process.argv.slice(2)
  const cmd = argv[0]

  if (!cmd || cmd === '--help' || cmd === '-h') {
    printHelp()
    return
  }

  if (cmd === 'list') {
    const presets = listPresets()
    if (!presets.length) {
      process.stdout.write('目前尚無任何自訂暫存。\n')
      return
    }
    for (const p of presets) process.stdout.write(`${formatPresetLine(p)}\n`)
    return
  }

  if (cmd === 'find') {
    const query = argv.slice(1).join(' ')
    const matches = findPresets(query)
    if (!matches.length) {
      process.stdout.write(`找不到符合「${query}」的暫存。\n`)
      return
    }
    for (const p of matches) process.stdout.write(`${formatPresetLine(p)}\n`)
    return
  }

  if (cmd === 'show') {
    const target = argv.slice(1).join(' ')
    const preset = getPreset(target)
    if (!preset) throw Object.assign(new Error(`Preset not found: ${target}`), { code: 'preset_not_found' })
    process.stdout.write(JSON.stringify(preset, null, 2) + '\n')
    return
  }

  if (cmd === 'active') {
    const active = getActiveConfig()
    if (!active) {
      process.stdout.write('目前尚未套用任何任務設定。\n')
      return
    }
    process.stdout.write(JSON.stringify(active, null, 2) + '\n')
    return
  }

  if (cmd === 'apply') {
    const rest = argv.slice(1)
    let modeOverride = null
    const nameParts = []
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--mode') {
        if (i + 1 >= rest.length) throw new Error('Missing value for --mode')
        modeOverride = rest[++i]
      } else {
        nameParts.push(rest[i])
      }
    }
    const target = nameParts.join(' ').trim()
    const { preset, activeState } = applyPreset(target, { modeOverride })
    const modeLabel = MODE_LABELS[activeState.config.mode] || activeState.config.mode
    process.stdout.write(`已套用暫存「${preset.name}」[${preset.id}]，模式: ${modeLabel} (${activeState.config.mode})\n`)
    return
  }

  if (cmd === 'delete') {
    const target = argv.slice(1).join(' ').trim()
    const { preset } = deletePreset(target)
    process.stdout.write(`已刪除暫存「${preset.name}」[${preset.id}]\n`)
    return
  }

  if (cmd === 'save') {
    const opts = parseSaveArgs(argv.slice(1))
    const rawConfig = buildConfigFromSaveOpts(opts)
    if (opts.noSave) {
      const active = setActiveConfig(rawConfig)
      process.stdout.write(`已直接套用設定（未建立暫存），拓撲: ${active.config.topology}，模式: ${active.config.mode}\n`)
      return
    }
    const saved = savePreset({
      name: opts.name,
      description: opts.description,
      tags: opts.tags,
      config: rawConfig,
      overwrite: opts.overwrite
    })
    process.stdout.write(`已暫存「${saved.name}」[${saved.id}]\n`)
    if (opts.apply) {
      const { activeState } = applyPreset(saved.id)
      process.stdout.write(`並已套用為目前使用中設定（模式: ${activeState.config.mode}）\n`)
    }
    return
  }

  throw new Error(`Unknown command: ${cmd}`)
}

if (require.main === module) {
  try {
    main()
  } catch (error) {
    process.stderr.write(`Error (${error.code || 'preset_cli_error'}): ${error.message}\n`)
    process.exitCode = 1
  }
}

module.exports = { parseSaveArgs, buildConfigFromSaveOpts }
