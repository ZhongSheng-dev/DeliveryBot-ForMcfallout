'use strict'

const { LEFTOVER_POLICY_LABELS } = require('../config/taskConfig')

function sameItemFilter (a, b) {
  if (!a || !b) return false
  if ((a.mode || 'filled_shulker_box') !== (b.mode || 'filled_shulker_box')) return false
  if ((a.mode || 'filled_shulker_box') === 'filled_shulker_box') {
    return (a.shulkerRule || 'non_empty') === (b.shulkerRule || 'non_empty')
  }
  const idsA = [...(a.customItemIds || [])].sort()
  const idsB = [...(b.customItemIds || [])].sort()
  if (idsA.length !== idsB.length) return false
  return idsA.every((id, i) => id === idsB[i])
}

function sharesSourceChest (cfgA, cfgB) {
  if (!cfgA || !cfgB) return false
  const keysA = new Set()
  for (const ep of cfgA.sources || []) {
    for (const c of ep.chests || []) {
      keysA.add(`${ep.shard}:${c.x},${c.y},${c.z}`)
    }
  }
  for (const ep of cfgB.sources || []) {
    for (const c of ep.chests || []) {
      if (keysA.has(`${ep.shard}:${c.x},${c.y},${c.z}`)) return true
    }
  }
  return false
}

function buildCandidatesForPolicy (policy, { planner, config }) {
  if (policy === 'dump_endpoint') {
    const ep = config.leftover?.dumpEndpoint
    if (!ep || !Array.isArray(ep.chests) || ep.chests.length === 0) return []
    return ep.chests.map((chest, idx) => ({
      role: 'leftover',
      endpoint: ep,
      chest,
      label: chest.label || `leftover-${idx + 1}`
    }))
  }

  if (policy === 'return_last_emptied_source') {
    const last = planner?.getLastEmptiedSourceNode?.()
    if (!last) return []
    return [{ role: 'source', endpoint: last.endpoint, chest: last.chest, label: last.chest.label || `source-${last.index + 1}` }]
  }

  if (policy === 'return_any_source') {
    const nodes = planner?.sourceNodes || []
    if (nodes.length === 0) return []
    const last = planner?.getLastEmptiedSourceNode?.()
    const startIdx = last ? last.index : 0
    const ordered = []
    for (let offset = 0; offset < nodes.length; offset++) {
      const node = nodes[(startIdx + offset) % nodes.length]
      ordered.push({ role: 'source', endpoint: node.endpoint, chest: node.chest, label: node.chest.label || `source-${node.index + 1}` })
    }
    return ordered
  }

  if (policy === 'push_to_targets') {
    const nodes = planner?.targetNodes || []
    return nodes.map(node => ({
      role: 'target',
      endpoint: node.endpoint,
      chest: node.chest,
      label: node.chest.label || `target-${node.index + 1}`
    }))
  }

  return []
}

async function executeLeftoverHandoff ({
  bot,
  session,
  planner,
  config,
  mcData,
  deps,
  state,
  enderEnabled,
  reservedSlots,
  log,
  emitState,
  waitMs,
  nextJobConfig = null,
  signal = null,
  isAborted = () => false,
  options = {}
}) {
  const countMain = () => {
    const inv = deps.countMatchingInPlayerInventory(bot, config.itemFilter, {
      mcData,
      reservedSlots: reservedSlots()
    })
    state.carriedMainCount = inv.matchingItems
    return inv.matchingItems
  }

  let mainCount = countMain()
  let enderCount = enderEnabled ? Math.max(0, Number(state.carriedEnderCount) || 0) : 0
  if (mainCount === 0 && enderCount === 0) {
    return { ok: true, action: 'none_needed', returnedCount: 0, remainingMain: 0, remainingEnder: 0, usedPolicy: null }
  }

  const leftover = config.leftover || { policy: 'return_last_emptied_source', dumpEndpoint: null, fallbackChain: ['return_any_source', 'stop_and_alert'] }
  const steps = [leftover.policy, ...(leftover.fallbackChain || [])]
  let totalReturned = 0

  log('info', `開始交接收尾：主背包 ${mainCount} 單位、終界箱 ${enderCount} 單位（規則：${LEFTOVER_POLICY_LABELS[leftover.policy] || leftover.policy}）`)
  emitState?.({ phase: 'handoff_leftover' })

  const visitedChests = new Set()

  for (const policy of steps) {
    if (signal?.aborted || isAborted()) {
      return {
        ok: false,
        reason: 'operation_aborted',
        returnedCount: totalReturned,
        remainingMain: countMain(),
        remainingEnder: state.carriedEnderCount || 0
      }
    }

    if (policy === 'keep_if_next_job_same_filter') {
      if (nextJobConfig && sameItemFilter(config.itemFilter, nextJobConfig.itemFilter) && sharesSourceChest(config, nextJobConfig)) {
        log('info', `下一工作篩選與來源相同，合法保留 ${mainCount + enderCount} 單位交由下一工作續搬`)
        return {
          ok: true,
          action: 'kept_for_next_job',
          returnedCount: totalReturned,
          keptCount: mainCount + enderCount,
          remainingMain: mainCount,
          remainingEnder: enderCount,
          usedPolicy: policy
        }
      }
      continue
    }

    if (policy === 'stop_and_alert') {
      const remMain = countMain()
      const remEnder = enderEnabled ? Math.max(0, Number(state.carriedEnderCount) || 0) : 0
      log('warn', `殘留物品無法放回：仍有主背包 ${remMain}、終界箱 ${remEnder} 單位未清空`)
      return {
        ok: false,
        reason: 'leftover_stop_and_alert',
        returnedCount: totalReturned,
        remainingMain: remMain,
        remainingEnder: remEnder,
        usedPolicy: policy
      }
    }

    const candidates = buildCandidatesForPolicy(policy, { planner, config })
    for (const candidate of candidates) {
      if (signal?.aborted || isAborted()) {
        return {
          ok: false,
          reason: 'operation_aborted',
          returnedCount: totalReturned,
          remainingMain: countMain(),
          remainingEnder: state.carriedEnderCount || 0
        }
      }

      const chestKey = `${candidate.endpoint.shard}:${candidate.chest.x},${candidate.chest.y},${candidate.chest.z}`
      if (visitedChests.has(chestKey)) continue

      let chestFullOrFailed = false
      while (!chestFullOrFailed && !signal?.aborted && !isAborted()) {
        mainCount = countMain()
        enderCount = enderEnabled ? Math.max(0, Number(state.carriedEnderCount) || 0) : 0
        if (mainCount === 0 && enderCount === 0) {
          emitState?.()
          log('info', `交接收尾完成（${LEFTOVER_POLICY_LABELS[policy] || policy}），共放回 ${totalReturned} 單位`)
          return {
            ok: true,
            action: 'returned',
            returnedCount: totalReturned,
            remainingMain: 0,
            remainingEnder: 0,
            usedPolicy: policy
          }
        }

        if (mainCount === 0 && enderCount > 0 && enderEnabled) {
          try {
            const resSlot = deps.locateReservedEnderChest(bot)?.slot
            const ret = await deps.retrieveFromEnderChest(bot, {
              itemFilter: config.itemFilter,
              maxItems: Infinity,
              reservedSlot: resSlot,
              mcData,
              clickDelayMs: options.clickDelayMs,
              resyncExtraMs: options.resyncExtraMs,
              postSettleMs: options.postSettleMs,
              preferredStrategy: options.preferredEnderStrategy,
              abilitiesState: bot._abilitiesState || session?.getAbilitiesObservation?.() || null,
              log: msg => log('info', msg),
              signal,
              isAborted
            })
            const postDelay = options.postEnderCloseDelayMs ?? 350
            if (postDelay > 0 && waitMs && !signal?.aborted) await waitMs(postDelay)
            if (!ret.ok) {
              log('warn', `收尾取出終界箱失敗 (${ret.reason || 'ender_failed'})`)
              return {
                ok: false,
                reason: ret.reason || 'ender_chest_retrieve_failed',
                returnedCount: totalReturned,
                remainingMain: countMain(),
                remainingEnder: state.carriedEnderCount || 0
              }
            }
            state.carriedEnderCount = Number.isSafeInteger(ret.enderRemainingMatching)
              ? ret.enderRemainingMatching
              : Math.max(0, (state.carriedEnderCount || 0) - ret.retrieved)
            mainCount = countMain()
            emitState?.()
            if (ret.retrieved === 0 && mainCount === 0) {
              state.carriedEnderCount = 0
              break
            }
          } catch (err) {
            if (signal?.aborted) throw err
            log('warn', `收尾開啟終界箱異常: ${err.message}`)
            return {
              ok: false,
              reason: err.code || 'ender_chest_retrieve_failed',
              returnedCount: totalReturned,
              remainingMain: countMain(),
              remainingEnder: state.carriedEnderCount || 0
            }
          }
        }

        if (mainCount > 0) {
          try {
            await session.travelToEndpoint(candidate.endpoint, {
              defaultRole: candidate.role === 'target' ? 'target' : 'source',
              allowSkipWhenNear: true,
              skipIfWithinBlocks: config.hopperOptions?.skipTravelWithinBlocks ?? options.skipIfWithinBlocks ?? 12,
              signal
            })
            const win = await deps.openChestWindow(bot, candidate.chest, {
              interactRadius: config.hopperOptions?.interactRadius ?? 4.5,
              maxOpenAttempts: options.maxOpenAttempts ?? 3,
              retryDelayMs: options.openRetryDelayMs ?? 600,
              signal
            })
            let put = 0
            let containerFull = false
            try {
              const depRes = await deps.depositToContainer(bot, win, {
                itemFilter: config.itemFilter,
                reservedPlayerSlots: reservedSlots(),
                mcData,
                clickDelayMs: options.clickDelayMs,
                resyncExtraMs: options.resyncExtraMs,
                postSettleMs: options.postSettleMs,
                signal,
                isAborted
              })
              put = depRes.transferred
              containerFull = Boolean(depRes.containerFull)
            } finally {
              await deps.closeWindowSafely(bot, { timeoutMs: signal?.aborted ? 800 : 3000 }).catch(() => {})
            }
            if (put > 0) {
              totalReturned += put
              log('info', `收尾已放回 ${put} 單位至 ${candidate.label} (${policy})`)
              if (containerFull) chestFullOrFailed = true
            } else {
              chestFullOrFailed = true
            }
            mainCount = countMain()
            emitState?.()
          } catch (err) {
            if (signal?.aborted) throw err
            log('warn', `收尾放回 ${candidate.label} 失敗 (${err.code || err.message})，改試下一個備援箱`)
            chestFullOrFailed = true
          }
        }
      }

      if (chestFullOrFailed) visitedChests.add(chestKey)

      mainCount = countMain()
      enderCount = enderEnabled ? Math.max(0, Number(state.carriedEnderCount) || 0) : 0
      if (mainCount === 0 && enderCount === 0) {
        emitState?.()
        log('info', `交接收尾完成（${LEFTOVER_POLICY_LABELS[policy] || policy}），共放回 ${totalReturned} 單位`)
        return {
          ok: true,
          action: 'returned',
          returnedCount: totalReturned,
          remainingMain: 0,
          remainingEnder: 0,
          usedPolicy: policy
        }
      }
    }
  }

  const finalMain = countMain()
  const finalEnder = enderEnabled ? Math.max(0, Number(state.carriedEnderCount) || 0) : 0
  return {
    ok: false,
    reason: 'leftover_handoff_failed',
    returnedCount: totalReturned,
    remainingMain: finalMain,
    remainingEnder: finalEnder
  }
}

async function runPreflightMixingCheck ({
  bot,
  session,
  config,
  mcData,
  deps,
  state,
  enderEnabled,
  reservedSlots,
  previousJobContext = null,
  legallyKeptFromPrevious = false,
  log,
  emitState,
  waitMs,
  signal = null,
  isAborted = () => false,
  options = {}
}) {
  if (legallyKeptFromPrevious) {
    return { ok: true, cleaned: false, reason: 'kept_allowed' }
  }

  const inv = deps.countMatchingInPlayerInventory(bot, config.itemFilter, {
    mcData,
    reservedSlots: reservedSlots()
  })
  const mainCount = inv.matchingItems
  const enderCount = enderEnabled ? Math.max(0, Number(state.carriedEnderCount) || 0) : 0

  if (mainCount === 0 && enderCount === 0) {
    return { ok: true, cleaned: false, reason: 'clean' }
  }

  if (previousJobContext) {
    log('warn', `開工前偵測到上一工作殘留物品（主背包 ${mainCount}、終界箱 ${enderCount}），先執行上一工作收尾規則...`)
    const handoff = await executeLeftoverHandoff({
      bot,
      session,
      planner: previousJobContext.planner,
      config: previousJobContext.config,
      mcData,
      deps,
      state,
      enderEnabled,
      reservedSlots,
      log,
      emitState,
      waitMs,
      nextJobConfig: config,
      signal,
      isAborted,
      options
    })
    if (handoff.ok) {
      return { ok: true, cleaned: true, reason: 'previous_handoff_cleaned' }
    }
    return { ok: false, reason: handoff.reason || 'preflight_mixing_risk', unexpectedMain: handoff.remainingMain, unexpectedEnder: handoff.remainingEnder }
  }

  log('error', `混料防護攔截：開工前身上仍有符合本工作篩選的未知物品（主背包 ${mainCount}、終界箱 ${enderCount}），請先清空背包或設定殘留規則`)
  return {
    ok: false,
    reason: 'preflight_mixing_risk',
    unexpectedMain: mainCount,
    unexpectedEnder: enderCount
  }
}

module.exports = {
  sameItemFilter,
  sharesSourceChest,
  executeLeftoverHandoff,
  runPreflightMixingCheck
}
