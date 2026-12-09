'use strict'

const { validateTaskConfig } = require('../config/taskConfig')

function flattenEndpoints (endpoints, role) {
  const nodes = []
  endpoints.forEach((endpoint, endpointIndex) => {
    endpoint.chests.forEach((chest, chestIndex) => {
      nodes.push({
        index: nodes.length,
        role,
        endpoint,
        endpointIndex,
        chestIndex,
        chest,
        whitelist: Array.isArray(endpoint.routeItems) ? endpoint.routeItems : null,
        emptyStreak: 0,
        confirmedEmpty: false,
        fullStreak: 0,
        confirmedFull: false,
        lastObservedCount: null
      })
    })
  })
  return nodes
}

function createTopologyPlanner (rawConfig) {
  const config = validateTaskConfig(rawConfig)
  const sourceNodes = flattenEndpoints(config.sources, 'source')
  const targetNodes = flattenEndpoints(config.targets, 'target')
  let sourceCursor = 0
  let targetCursor = 0
  let lastEmptiedSourceIndex = null

  function getNextSourceNode () {
    for (let offset = 0; offset < sourceNodes.length; offset++) {
      const idx = (sourceCursor + offset) % sourceNodes.length
      if (!sourceNodes[idx].confirmedEmpty) {
        if (config.sourceStrategy === 'round_robin') {
          sourceCursor = (idx + 1) % sourceNodes.length
        }
        return sourceNodes[idx]
      }
    }
    return null
  }

  function recordSourceObservation (nodeIndex, { matchingCount = 0, tookCount = 0 } = {}) {
    const node = sourceNodes[nodeIndex]
    if (!node) return
    node.lastObservedCount = matchingCount
    node.lastObservedAt = Date.now()
    if (tookCount > 0 && matchingCount === 0) {
      lastEmptiedSourceIndex = nodeIndex
    }
    if (matchingCount > 0 || tookCount > 0) {
      node.emptyStreak = 0
      node.confirmedEmpty = false
    } else {
      node.emptyStreak++
      if (node.emptyStreak >= config.hopperOptions.sourceEmptyConfirmCount) {
        node.confirmedEmpty = true
      }
    }
    if (matchingCount === 0 && sourceNodes.length > 1) {
      sourceCursor = (nodeIndex + 1) % sourceNodes.length
    }
  }

  function getLastEmptiedSourceNode () {
    if (lastEmptiedSourceIndex === null) return null
    return sourceNodes[lastEmptiedSourceIndex] || null
  }

  function areAllSourcesConfirmedEmpty () {
    return sourceNodes.every(n => n.confirmedEmpty)
  }

  function resetSourceEmptyStates () {
    for (const node of sourceNodes) {
      node.emptyStreak = 0
      node.confirmedEmpty = false
    }
  }

  function getNextTargetNode (itemKey = null) {
    const available = []
    for (let offset = 0; offset < targetNodes.length; offset++) {
      const idx = (targetCursor + offset) % targetNodes.length
      if (!targetNodes[idx].confirmedFull) {
        available.push(targetNodes[idx])
      }
    }
    if (available.length === 0) return null

    if (config.targetRouting === 'route_by_item' && itemKey) {
      const normalized = String(itemKey).trim().toLowerCase()
      const routed = available.find(n => Array.isArray(n.whitelist) && n.whitelist.includes(normalized))
      if (routed) return routed
    }
    return available[0]
  }

  function recordTargetObservation (nodeIndex, { emptySlots = 0, depositedCount = 0 } = {}) {
    const node = targetNodes[nodeIndex]
    if (!node) return
    node.lastObservedCount = emptySlots
    node.lastObservedAt = Date.now()
    if (emptySlots > 0 || depositedCount > 0) {
      node.fullStreak = 0
      node.confirmedFull = false
    } else {
      node.fullStreak++
      if (node.fullStreak >= config.hopperOptions.targetFullConfirmCount) {
        node.confirmedFull = true
      }
    }
    if (emptySlots === 0 && targetNodes.length > 1) {
      targetCursor = (nodeIndex + 1) % targetNodes.length
    }
  }

  function areAllTargetsConfirmedFull () {
    return targetNodes.every(n => n.confirmedFull)
  }

  function resetTargetFullStates () {
    for (const node of targetNodes) {
      node.fullStreak = 0
      node.confirmedFull = false
    }
  }

  function hasQuantityCap () {
    return (
      Number.isSafeInteger(config.quantity?.targetItemCount) &&
      config.quantity.targetItemCount > 0 &&
      (config.mode === 'target_count' || config.mode === 'fill_target' || config.mode === 'drain_once')
    )
  }

  function computeRemainingDeliveryQuota ({ deliveredCount = 0 } = {}) {
    if (hasQuantityCap()) {
      return Math.max(0, config.quantity.targetItemCount - deliveredCount)
    }
    return Infinity
  }

  function computeRemainingTargetQuota ({ deliveredCount = 0, carriedCount = 0 } = {}) {
    if (hasQuantityCap()) {
      return Math.max(0, config.quantity.targetItemCount - deliveredCount - carriedCount)
    }
    return Infinity
  }

  function computeTripBudget ({ freeMainSlots = 0, freeEnderSlots = 0, deliveredCount = 0, carriedCount = 0 } = {}) {
    const capacity = Math.max(0, freeMainSlots) + Math.max(0, freeEnderSlots)
    const remaining = computeRemainingTargetQuota({ deliveredCount, carriedCount })
    if (remaining === Infinity) return capacity
    return Math.min(capacity, remaining)
  }

  function evaluateCompletion ({ deliveredCount = 0, carriedCount = 0, targetFullElapsedMs = 0 } = {}) {
    if (hasQuantityCap() && deliveredCount >= config.quantity.targetItemCount) {
      return { done: true, outcome: 'completed_target_count', reason: 'target_count_reached' }
    }
    if (config.mode === 'fill_target' && areAllTargetsConfirmedFull()) {
      return { done: true, outcome: 'completed_target_full', reason: 'all_targets_full' }
    }
    if (areAllSourcesConfirmedEmpty() && carriedCount === 0) {
      if (config.mode === 'drain_once') {
        return { done: true, outcome: 'completed_drained', reason: 'all_sources_empty' }
      }
      if (config.mode === 'target_count') {
        return { done: true, outcome: 'partial_source_exhausted', reason: 'source_exhausted_before_target' }
      }
      if (config.mode === 'fill_target') {
        return { done: true, outcome: 'partial_source_exhausted', reason: 'source_exhausted_before_targets_full' }
      }
    }
    if (targetFullElapsedMs >= config.hopperOptions.maxTargetFullWaitMs) {
      if (config.mode === 'fill_target') {
        return { done: true, outcome: 'completed_target_full', reason: 'all_targets_full' }
      }
      return { done: true, outcome: 'paused_target_full', reason: 'max_target_full_wait_exceeded' }
    }
    return { done: false, outcome: null, reason: null }
  }

  function getChestSnapshots () {
    return {
      sources: sourceNodes.map(n => ({
        index: n.index,
        label: n.chest.label || `source-${n.index + 1}`,
        shard: n.endpoint.shard,
        x: n.chest.x,
        y: n.chest.y,
        z: n.chest.z,
        matchingCount: n.lastObservedCount,
        confirmedEmpty: n.confirmedEmpty,
        isLastEmptied: n.index === lastEmptiedSourceIndex
      })),
      targets: targetNodes.map(n => ({
        index: n.index,
        label: n.chest.label || `target-${n.index + 1}`,
        shard: n.endpoint.shard,
        x: n.chest.x,
        y: n.chest.y,
        z: n.chest.z,
        emptySlots: n.lastObservedCount,
        confirmedFull: n.confirmedFull
      }))
    }
  }

  return {
    config,
    sourceNodes,
    targetNodes,
    getNextSourceNode,
    recordSourceObservation,
    getLastEmptiedSourceNode,
    areAllSourcesConfirmedEmpty,
    resetSourceEmptyStates,
    getNextTargetNode,
    recordTargetObservation,
    areAllTargetsConfirmedFull,
    resetTargetFullStates,
    hasQuantityCap,
    computeRemainingDeliveryQuota,
    computeRemainingTargetQuota,
    computeTripBudget,
    evaluateCompletion,
    getChestSnapshots
  }
}

module.exports = {
  createTopologyPlanner
}
