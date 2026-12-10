'use strict'

const MODE_LABELS = {
  drain_once: '清空來源箱',
  fill_target: '塞滿目標箱',
  target_count: '搬運固定數量',
  continuous_watch: '有貨就搬（長期掛機）',
  keep_stock: '目標補貨（低水位才搬）'
}

const TOPOLOGY_LABELS = {
  one_to_one: '1對1',
  many_to_one: '多對1',
  one_to_many: '1對多',
  many_to_many: '多對多'
}

const LEFTOVER_LABELS = {
  return_last_emptied_source: '放回最後空來源箱',
  dump_endpoint: '放回指定暫放箱',
  return_any_source: '放回有空位來源箱',
  push_to_targets: '塞入目標箱',
  keep_if_next_job_same_filter: '相同篩選時保留',
  stop_and_alert: '停機告警'
}

const PHASE_LABELS = {
  idle: '待命',
  connecting: '連線中',
  reconnecting: '自動重連中',
  preflight_check: '混料檢查',
  checking_inventory: '檢查背包',
  travel_source: '前往來源',
  loading_main: '來源拿取',
  loading_ender: '存入終界箱',
  travel_target: '前往目標',
  unloading_main: '放入目標',
  unloading_ender: '取出終界箱',
  handoff_leftover: '交接收尾',
  waiting_source: '等待來源補貨',
  waiting_target: '等待目標抽空',
  watch_sleep: '待機重檢'
}

const JOB_STATUS_LABELS = {
  pending: '待執行',
  running: '執行中',
  completed: '已完成',
  skipped: '已跳過',
  error: '失敗'
}

const $ = id => document.getElementById(id)

const els = {
  banner: $('status-banner'),
  sseBadge: $('sse-badge'),
  runnerBadge: $('runner-badge'),
  ambientStrip: $('ambient-strip'),
  ambientLabel: $('ambient-label'),
  ambientQueueInfo: $('ambient-queue-info'),
  startQueueBtn: $('start-queue-btn'),
  startBtn: $('start-btn'),
  pauseBtn: $('pause-btn'),
  resumeBtn: $('resume-btn'),
  skipJobBtn: $('skip-job-btn'),
  pauseAfterBtn: $('pause-after-btn'),
  stopHandoffBtn: $('stop-handoff-btn'),
  stopBtn: $('stop-btn'),
  resetBtn: $('reset-btn'),
  statStatus: $('stat-status'),
  statPhase: $('stat-phase'),
  statPos: $('stat-pos'),
  statDelivered: $('stat-delivered'),
  statCarried: $('stat-carried'),
  statRate: $('stat-rate'),
  taskProgress: $('task-progress'),
  progressLabel: $('progress-label'),
  chestSnapshotsWrap: $('chest-snapshots-wrap'),
  logsBox: $('logs-box'),
  queuePresetSelect: $('queue-preset-select'),
  queueAddPresetBtn: $('queue-add-preset-btn'),
  queueNewJobBtn: $('queue-new-job-btn'),
  queueResetBtn: $('queue-reset-btn'),
  queueLoopChk: $('queue-loop-chk'),
  queueErrorPolicy: $('queue-error-policy'),
  queueWarnings: $('queue-warnings'),
  queueList: $('queue-list'),
  presetSearchForm: $('preset-search-form'),
  presetQuery: $('preset-query'),
  presetRefreshBtn: $('preset-refresh-btn'),
  presetList: $('preset-list'),
  taskForm: $('task-form'),
  editorHeading: $('editor-heading'),
  editingJobBadge: $('editing-job-badge'),
  jobNameInput: $('job-name-input'),
  topology: $('topology-select'),
  mode: $('mode-select'),
  filterMode: $('filter-mode-select'),
  shulkerRuleWrap: $('shulker-rule-wrap'),
  shulkerRule: $('shulker-rule-select'),
  customItemsWrap: $('custom-items-wrap'),
  customItemsInput: $('custom-items-input'),
  qtyAmount: $('qty-amount-input'),
  qtyUnit: $('qty-unit-select'),
  qtyPreview: $('qty-preview'),
  enderEnabled: $('ender-enabled-chk'),
  enderPolicy: $('ender-policy-select'),
  sourcesContainer: $('sources-container'),
  targetsContainer: $('targets-container'),
  addSourceBtn: $('add-source-btn'),
  addTargetBtn: $('add-target-btn'),
  leftoverPolicy: $('leftover-policy-select'),
  leftoverShard: $('leftover-shard-input'),
  leftoverTravel: $('leftover-travel-input'),
  leftoverCoord: $('leftover-coord-input'),
  leftoverUsePosBtn: $('leftover-use-pos-btn'),
  leftoverClearBtn: $('leftover-clear-btn'),
  limitMaxTrips: $('limit-max-trips'),
  limitMaxMinutes: $('limit-max-minutes'),
  interactRadius: $('interact-radius'),
  sourceRefillMs: $('source-refill-ms'),
  sourceEmptyCount: $('source-empty-count'),
  targetDrainMs: $('target-drain-ms'),
  targetFullMaxMs: $('target-full-max-ms'),
  presetNameInput: $('preset-name-input'),
  presetDescInput: $('preset-desc-input'),
  saveToQueueBtn: $('save-to-queue-btn'),
  cancelEditJobBtn: $('cancel-edit-job-btn'),
  savePresetBtn: $('save-preset-btn'),
  dryRunBtn: $('dry-run-btn'),
  dryRunResult: $('dry-run-result'),
  accountSelect: $('account-select'),
  setDefaultAccountBtn: $('set-default-account-btn'),
  loginAccountBtn: $('login-account-btn'),
  deleteAccountBtn: $('delete-account-btn'),
  probeBtn: $('probe-btn'),
  accountHint: $('account-hint'),
  loginBox: $('login-box'),
  loginStatusText: $('login-status-text'),
  loginPromptArea: $('login-prompt-area'),
  loginLink: $('login-link'),
  loginCode: $('login-code'),
  loginCopyBtn: $('login-copy-btn'),
  loginCancelBtn: $('login-cancel-btn'),
  settingsForm: $('settings-form'),
  reconnectEnabled: $('reconnect-enabled-chk'),
  reconnectRetries: $('reconnect-retries-input'),
  skipTravelBlocks: $('skip-travel-blocks-input'),
  webhookUrl: $('webhook-url-input'),
  testWebhookBtn: $('test-webhook-btn')
}

let userDefaultAccount = null
let loadedAccounts = []
let loadedPresets = []
let currentQueue = { loop: false, onJobError: 'stop', jobs: [] }
let lastBotPosition = null
let editingJobId = null
let pauseAfterCurrentActive = false

let stateEndpoints = {
  sources: [{ id: 'src-1', shard: '1', travelType: 'homes', travelTarget: 'start', dimension: 'overworld', chests: [''] }],
  targets: [{ id: 'tgt-1', shard: '1', travelType: 'homes', travelTarget: 'end', dimension: 'overworld', chests: [''] }]
}

// --- Accessible Tabs ---
const tabButtons = [...document.querySelectorAll('[role="tab"]')]
const tabPanels = [...document.querySelectorAll('[role="tabpanel"]')]

function selectTab (targetTab, { moveFocus = false } = {}) {
  tabButtons.forEach((tab, idx) => {
    const active = tab === targetTab
    tab.setAttribute('aria-selected', String(active))
    tab.tabIndex = active ? 0 : -1
    const panel = tabPanels[idx]
    if (panel) {
      panel.hidden = !active
    }
  })
  if (moveFocus) targetTab.focus()
  targetTab.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
}

tabButtons.forEach((tab, idx) => {
  tab.addEventListener('click', () => selectTab(tab))
  tab.addEventListener('keydown', e => {
    let nextIdx = null
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabButtons.length
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabButtons.length) % tabButtons.length
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = tabButtons.length - 1
    if (nextIdx !== null) {
      e.preventDefault()
      selectTab(tabButtons[nextIdx], { moveFocus: true })
    }
  })
})

tabPanels.forEach((panel, idx) => {
  panel.addEventListener('beforematch', () => selectTab(tabButtons[idx]))
})

// --- Helpers ---
function showBanner (msg, kind = '') {
  if (!msg) {
    els.banner.hidden = true
    return
  }
  els.banner.hidden = false
  els.banner.textContent = msg
  els.banner.className = 'notice' + (kind ? ` ${kind}` : '')
}

async function api (url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...opts
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.ok === false) {
    throw new Error(data.reason ? `${data.error}: ${data.reason}` : (data.message || data.error || `HTTP ${res.status}`))
  }
  return data
}

function formatDuration (sec) {
  if (!Number.isFinite(sec) || sec < 0) return '-'
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = Math.floor(sec % 60)
  if (h > 0) return `${h}h ${m}m`
  if (m > 0) return `${m}m ${s}s`
  return `${s}s`
}

function formatBotPosText () {
  if (!lastBotPosition) return null
  return `${Math.floor(lastBotPosition.x)} ${Math.floor(lastBotPosition.y)} ${Math.floor(lastBotPosition.z)}`
}

function resolveFallbackAccount () {
  const options = [...els.accountSelect.options]
  const hasOption = val => Boolean(val && options.some(o => o.value === val))
  if (hasOption(userDefaultAccount)) return userDefaultAccount
  const def = loadedAccounts.find(a => a.isDefault)?.name
  if (hasOption(def)) return def
  return options[0]?.value || ''
}

// --- Monitor & Ambient Light ---
function updateAmbientLight (snap) {
  const status = snap?.status || 'idle'
  const phase = snap?.phase || 'idle'
  let visualState = status
  let text = '待命'

  if (status === 'running') {
    if (['waiting_source', 'waiting_target', 'watch_sleep'].includes(phase)) {
      visualState = 'waiting'
      text = PHASE_LABELS[phase] || phase
    } else {
      visualState = 'running'
      text = `運行中 · ${PHASE_LABELS[phase] || phase}`
    }
  } else if (status === 'connecting') {
    visualState = 'connecting'
    text = phase === 'reconnecting' ? `重連中 (${snap.reconnectAttempt || 1})` : '連線中'
  } else if (status === 'stopping') {
    visualState = 'stopping'
    text = phase === 'handoff_leftover' ? '收尾後停止中' : '安全停止中'
  } else if (status === 'paused') {
    visualState = 'paused'
    text = '已暫停'
  } else if (status === 'completed') {
    visualState = 'completed'
    text = snap.lastWarning ? `已完成 · ${snap.lastWarning}` : '已完成'
  } else if (status === 'error') {
    visualState = 'error'
    text = `錯誤：${snap.lastError?.kickReasonText || snap.lastError?.message || snap.lastError?.code || 'unknown'}`
  } else if (status === 'stopped') {
    visualState = 'stopped'
    text = snap.lastWarning ? `已停止 · ${snap.lastWarning}` : '已停止'
  }

  els.ambientStrip.dataset.state = visualState
  els.ambientLabel.textContent = text
  if (snap?.queue?.active) {
    els.ambientQueueInfo.textContent = `工作 ${snap.queue.currentIndex}/${snap.queue.totalJobs} · ${snap.queue.currentJobName || ''}`
  } else {
    els.ambientQueueInfo.textContent = '單次任務'
  }
}

function renderChestSnapshots (snapshots) {
  const sources = snapshots?.sources || []
  const targets = snapshots?.targets || []
  if (sources.length === 0 && targets.length === 0) {
    els.chestSnapshotsWrap.hidden = true
    return
  }
  els.chestSnapshotsWrap.hidden = false
  els.chestSnapshotsWrap.replaceChildren()
  for (const s of sources) {
    const el = document.createElement('span')
    el.className = 'chip' + (s.confirmedEmpty ? ' empty' : (s.matchingCount > 0 ? ' ok' : ''))
    const cnt = s.matchingCount === null || s.matchingCount === undefined ? '?' : s.matchingCount
    el.textContent = `${s.label}: ${cnt}${s.isLastEmptied ? ' (最後空)' : ''}`
    els.chestSnapshotsWrap.appendChild(el)
  }
  for (const t of targets) {
    const el = document.createElement('span')
    el.className = 'chip' + (t.confirmedFull ? ' full' : (t.emptySlots > 0 ? ' ok' : ''))
    const emp = t.emptySlots === null || t.emptySlots === undefined ? '?' : `${t.emptySlots}空`
    el.textContent = `${t.label}: ${emp}`
    els.chestSnapshotsWrap.appendChild(el)
  }
}

function renderRunnerSnapshot (snap) {
  if (!snap) return
  if (snap.position) lastBotPosition = snap.position
  updateAmbientLight(snap)
  els.runnerBadge.textContent = snap.status || 'idle'
  els.runnerBadge.className = 'pill' + (snap.status === 'running' || snap.status === 'completed' ? ' ok' : snap.status === 'error' ? ' err' : snap.status === 'paused' ? ' warn' : '')

  els.statStatus.textContent = `${snap.accountName || snap.account || '-'} · ${snap.status}`
  els.statPhase.textContent = PHASE_LABELS[snap.phase] || snap.phase || 'idle'
  els.statPos.textContent = snap.position
    ? `#${snap.shard ?? '-'} (${snap.position.x}, ${snap.position.y}, ${snap.position.z})`
    : `#${snap.shard ?? '-'}`

  const dc = (snap.deliveredCount / 54).toFixed(2)
  els.statDelivered.textContent = `${snap.deliveredCount} (${dc} 大箱)`
  els.statCarried.textContent = `${snap.tripsCompleted} 趟 / ${snap.carriedMainCount}+${snap.carriedEnderCount}`

  const rate = snap.metrics?.itemsPerHour || 0
  const eta = snap.metrics?.etaSeconds !== null && snap.metrics?.etaSeconds !== undefined
    ? ` · 剩餘 ${formatDuration(snap.metrics.etaSeconds)}`
    : (snap.metrics?.avgTripSeconds ? ` · ${snap.metrics.avgTripSeconds}s/趟` : '')
  els.statRate.textContent = rate > 0 ? `${rate} 盒/時${eta}` : '-'

  pauseAfterCurrentActive = Boolean(snap.queue?.pauseAfterCurrent)
  els.pauseAfterBtn.textContent = pauseAfterCurrentActive ? '取消做完暫停' : '做完本工作暫停'

  if (snap.targetItemCount > 0) {
    const pct = Math.min(100, Math.round((snap.deliveredCount / snap.targetItemCount) * 100))
    els.taskProgress.max = snap.targetItemCount
    els.taskProgress.value = Math.min(snap.targetItemCount, snap.deliveredCount)
    els.progressLabel.textContent = `${snap.deliveredCount} / ${snap.targetItemCount} (${pct}%)`
  } else {
    els.taskProgress.max = 100
    els.taskProgress.value = snap.status === 'completed' ? 100 : 0
    els.progressLabel.textContent = `${snap.deliveredCount} · ${MODE_LABELS[snap.mode] || snap.mode || '待命'}`
  }

  renderChestSnapshots(snap.chestSnapshots)

  if (Array.isArray(snap.logs)) {
    els.logsBox.textContent = snap.logs.map(l => `[${l.timestamp.slice(11, 19)}] [${l.level}] ${l.message}`).join('\n')
    els.logsBox.scrollTop = els.logsBox.scrollHeight
  }
}

// --- Queue UI ---
function renderQueue (queue, warnings = []) {
  currentQueue = queue || { loop: false, onJobError: 'stop', jobs: [] }
  els.queueLoopChk.checked = currentQueue.loop === true
  els.queueErrorPolicy.value = currentQueue.onJobError || 'stop'

  els.queueWarnings.replaceChildren()
  if (warnings.length > 0) {
    els.queueWarnings.hidden = false
    for (const w of warnings) {
      const box = document.createElement('div')
      box.className = `notice ${w.severity === 'error' ? 'err' : 'warn'}`
      box.textContent = w.message
      els.queueWarnings.appendChild(box)
    }
  } else {
    els.queueWarnings.hidden = true
  }

  els.queueList.replaceChildren()
  if (!currentQueue.jobs.length) {
    const empty = document.createElement('div')
    empty.className = 'meta-line'
    empty.textContent = '佇列為空。可從上方範本加入或在「工作編輯」建立工作。'
    els.queueList.appendChild(empty)
    return
  }

  let dragId = null

  currentQueue.jobs.forEach((job, idx) => {
    const card = document.createElement('div')
    card.className = 'job-card'
    card.dataset.id = job.id
    card.dataset.status = job.status || 'pending'
    card.draggable = true

    card.addEventListener('dragstart', () => {
      dragId = job.id
      card.classList.add('dragging')
    })
    card.addEventListener('dragend', () => {
      card.classList.remove('dragging')
      dragId = null
    })
    card.addEventListener('dragover', e => e.preventDefault())
    card.addEventListener('drop', async e => {
      e.preventDefault()
      if (!dragId || dragId === job.id) return
      const ids = currentQueue.jobs.map(j => j.id).filter(id => id !== dragId)
      const targetIdx = ids.indexOf(job.id)
      ids.splice(targetIdx, 0, dragId)
      try {
        const res = await api('/api/queue/reorder', { method: 'POST', body: JSON.stringify({ orderedIds: ids }) })
        renderQueue(res.queue, res.warnings)
      } catch (err) {
        showBanner(err.message, 'err')
      }
    })

    const head = document.createElement('div')
    head.className = 'job-head'

    const left = document.createElement('div')
    left.className = 'btn-row'
    const chk = document.createElement('input')
    chk.type = 'checkbox'
    chk.checked = job.enabled !== false
    chk.setAttribute('aria-label', `啟用 ${job.name}`)
    chk.addEventListener('change', async () => {
      try {
        const res = await api(`/api/queue/jobs/${encodeURIComponent(job.id)}`, {
          method: 'PUT',
          body: JSON.stringify({ enabled: chk.checked })
        })
        renderQueue(res.queue, res.warnings)
      } catch (err) { showBanner(err.message, 'err') }
    })
    const title = document.createElement('span')
    title.className = 'job-title'
    title.textContent = `${idx + 1}. ${job.name}`
    const badge = document.createElement('span')
    badge.className = 'pill' + (job.status === 'completed' ? ' ok' : job.status === 'error' ? ' err' : job.status === 'running' ? ' warn' : '')
    badge.textContent = JOB_STATUS_LABELS[job.status] || job.status
    left.append(chk, title, badge)

    const actions = document.createElement('div')
    actions.className = 'btn-row'

    const move = async delta => {
      const ids = currentQueue.jobs.map(j => j.id)
      const nextIdx = idx + delta
      if (nextIdx < 0 || nextIdx >= ids.length) return
      ;[ids[idx], ids[nextIdx]] = [ids[nextIdx], ids[idx]]
      const res = await api('/api/queue/reorder', { method: 'POST', body: JSON.stringify({ orderedIds: ids }) })
      renderQueue(res.queue, res.warnings)
    }

    const upBtn = document.createElement('button')
    upBtn.type = 'button'
    upBtn.className = 'small'
    upBtn.textContent = '上移'
    upBtn.disabled = idx === 0
    upBtn.addEventListener('click', () => move(-1).catch(err => showBanner(err.message, 'err')))

    const downBtn = document.createElement('button')
    downBtn.type = 'button'
    downBtn.className = 'small'
    downBtn.textContent = '下移'
    downBtn.disabled = idx === currentQueue.jobs.length - 1
    downBtn.addEventListener('click', () => move(1).catch(err => showBanner(err.message, 'err')))

    const editBtn = document.createElement('button')
    editBtn.type = 'button'
    editBtn.className = 'small'
    editBtn.textContent = '編輯'
    editBtn.addEventListener('click', () => {
      editingJobId = job.id
      loadConfigIntoForm(job.config, job.name, job.leftover, job.limits)
      els.editingJobBadge.hidden = false
      els.editingJobBadge.textContent = `編輯中：${job.name}`
      els.saveToQueueBtn.textContent = '更新佇列工作'
      els.cancelEditJobBtn.hidden = false
      selectTab($('tab-editor'))
    })

    const dupBtn = document.createElement('button')
    dupBtn.type = 'button'
    dupBtn.className = 'small'
    dupBtn.textContent = '複製'
    dupBtn.addEventListener('click', async () => {
      try {
        const res = await api(`/api/queue/jobs/${encodeURIComponent(job.id)}/duplicate`, { method: 'POST', body: '{}' })
        renderQueue(res.queue, res.warnings)
      } catch (err) { showBanner(err.message, 'err') }
    })

    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.className = 'small danger'
    delBtn.textContent = '刪除'
    delBtn.addEventListener('click', async () => {
      if (!window.confirm(`確定刪除佇列工作「${job.name}」？`)) return
      try {
        const res = await api(`/api/queue/jobs/${encodeURIComponent(job.id)}`, { method: 'DELETE' })
        renderQueue(res.queue, res.warnings)
      } catch (err) { showBanner(err.message, 'err') }
    })

    actions.append(upBtn, downBtn, editBtn, dupBtn, delBtn)
    head.append(left, actions)

    const cfg = job.config || {}
    const srcShards = [...new Set((cfg.sources || []).map(s => s.shard))].join(',')
    const tgtShards = [...new Set((cfg.targets || []).map(t => t.shard))].join(',')
    const loPolicy = job.leftover?.policy || cfg.leftover?.policy || 'return_last_emptied_source'
    const meta = document.createElement('div')
    meta.className = 'meta-line'
    const deliveredPart = job.stats?.delivered ? ` · 已搬 ${job.stats.delivered}` : ''
    const warnPart = job.stats?.warning ? ` · 提醒：${job.stats.warning}` : ''
    const errPart = job.stats?.error ? ` · 錯誤：${job.stats.error}` : ''
    meta.textContent = `${TOPOLOGY_LABELS[cfg.topology] || cfg.topology} · ${MODE_LABELS[cfg.mode] || cfg.mode} · 分流 ${srcShards} -> ${tgtShards} · 殘留：${LEFTOVER_LABELS[loPolicy] || loPolicy}${deliveredPart}${warnPart}${errPart}`

    card.append(head, meta)
    els.queueList.appendChild(card)
  })
}

async function refreshQueue () {
  const data = await api('/api/queue')
  renderQueue(data.queue, data.warnings)
}

// --- Editor: Collapsible Endpoints with Per-Row Chests ---
function normalizeEndpointChestsToStrings (chests) {
  if (!Array.isArray(chests) || chests.length === 0) return ['']
  return chests.map(c => (typeof c === 'string' ? c : `${c.x} ${c.y} ${c.z}`))
}

function renderEndpointList (role) {
  const container = role === 'source' ? els.sourcesContainer : els.targetsContainer
  const list = role === 'source' ? stateEndpoints.sources : stateEndpoints.targets
  container.replaceChildren()

  list.forEach((ep, idx) => {
    ep.chests = normalizeEndpointChestsToStrings(ep.chests)
    const validCount = ep.chests.filter(c => c.trim()).length

    const details = document.createElement('details')
    details.className = 'fold'
    details.open = idx === 0

    const summary = document.createElement('summary')
    const sumTitle = document.createElement('span')
    const updateSummary = () => {
      const cnt = ep.chests.filter(c => c.trim()).length
      sumTitle.textContent = `${role === 'source' ? '來源' : '目標'} #${idx + 1} · 分流 ${ep.shard || '?'} · ${ep.travelType === 'none' ? '不傳送' : `/${ep.travelType} ${ep.travelTarget || ''}`} · ${cnt} 箱`
    }
    updateSummary()
    summary.appendChild(sumTitle)

    if (list.length > 1) {
      const rmEpBtn = document.createElement('button')
      rmEpBtn.type = 'button'
      rmEpBtn.className = 'small danger'
      rmEpBtn.textContent = '移除'
      rmEpBtn.addEventListener('click', e => {
        e.preventDefault()
        e.stopPropagation()
        list.splice(idx, 1)
        renderEndpointList(role)
      })
      summary.appendChild(rmEpBtn)
    }
    details.appendChild(summary)

    const body = document.createElement('div')
    body.className = 'fold-body'

    const row = document.createElement('div')
    row.className = 'row'

    const mkInput = (labelText, value, onInput) => {
      const wrap = document.createElement('div')
      wrap.className = 'field'
      const lbl = document.createElement('label')
      lbl.textContent = labelText
      const inp = document.createElement('input')
      inp.type = 'text'
      inp.value = value || ''
      inp.addEventListener('input', () => { onInput(inp.value); updateSummary() })
      wrap.append(lbl, inp)
      return wrap
    }

    const mkSelect = (labelText, value, options, onChange) => {
      const wrap = document.createElement('div')
      wrap.className = 'field'
      const lbl = document.createElement('label')
      lbl.textContent = labelText
      const sel = document.createElement('select')
      for (const [val, text] of options) {
        const opt = document.createElement('option')
        opt.value = val
        opt.textContent = text
        sel.appendChild(opt)
      }
      sel.value = value
      sel.addEventListener('change', () => { onChange(sel.value); updateSummary() })
      wrap.append(lbl, sel)
      return wrap
    }

    row.append(
      mkInput('分流', ep.shard, v => { ep.shard = v }),
      mkSelect('傳送方式', ep.travelType || 'homes', [['homes', '/homes'], ['warp', '/warp'], ['none', '不傳送']], v => { ep.travelType = v }),
      mkInput('傳送目標', ep.travelTarget, v => { ep.travelTarget = v }),
      mkSelect('維度', ep.dimension || 'overworld', [['overworld', '主世界'], ['the_nether', '地獄'], ['the_end', '終界']], v => { ep.dimension = v })
    )
    body.appendChild(row)

    const chestsBox = document.createElement('div')
    chestsBox.className = 'field'
    const chestsHead = document.createElement('div')
    chestsHead.className = 'section-head'
    const chestsLbl = document.createElement('label')
    chestsLbl.textContent = `箱子座標 (${validCount})`
    const addChestBtn = document.createElement('button')
    addChestBtn.type = 'button'
    addChestBtn.className = 'small'
    addChestBtn.textContent = '新增箱子'
    addChestBtn.addEventListener('click', () => {
      ep.chests.push('')
      renderEndpointList(role)
    })
    chestsHead.append(chestsLbl, addChestBtn)
    chestsBox.appendChild(chestsHead)

    ep.chests.forEach((coordStr, cIdx) => {
      const cRow = document.createElement('div')
      cRow.className = 'chest-row'
      const inp = document.createElement('input')
      inp.type = 'text'
      inp.value = coordStr
      inp.placeholder = 'x y z'
      inp.addEventListener('input', () => {
        ep.chests[cIdx] = inp.value
        updateSummary()
      })

      const posBtn = document.createElement('button')
      posBtn.type = 'button'
      posBtn.className = 'small'
      posBtn.textContent = '填入位置'
      posBtn.addEventListener('click', () => {
        const text = formatBotPosText()
        if (!text) {
          showBanner('尚未取得機器人座標', 'warn')
          return
        }
        inp.value = text
        ep.chests[cIdx] = text
        updateSummary()
      })

      const delBtn = document.createElement('button')
      delBtn.type = 'button'
      delBtn.className = 'small danger'
      delBtn.textContent = '刪'
      delBtn.disabled = ep.chests.length <= 1
      delBtn.addEventListener('click', () => {
        ep.chests.splice(cIdx, 1)
        renderEndpointList(role)
      })

      cRow.append(inp, posBtn, delBtn)
      chestsBox.appendChild(cRow)
    })

    body.appendChild(chestsBox)
    details.appendChild(body)
    container.appendChild(details)
  })
}

function updateFilterVisibility () {
  const isCustom = els.filterMode.value === 'custom_items'
  els.shulkerRuleWrap.hidden = isCustom
  els.customItemsWrap.hidden = !isCustom
}

function updateQtyPreview () {
  const raw = Math.max(0, Math.floor(Number(els.qtyAmount.value) || 0))
  const unit = els.qtyUnit.value
  const mode = els.mode.value
  const total = unit === 'double_chests' ? raw * 54 : unit === 'stacks' ? raw * 64 : raw
  if (total === 0) {
    els.qtyPreview.textContent = mode === 'target_count' ? '請填寫大於 0 的目標數量' : ''
    return
  }
  const withEnder = Math.ceil(total / 61)
  if (mode === 'continuous_watch' || mode === 'keep_stock') {
    els.qtyPreview.textContent = `提醒：此長期監控模式不會依固定數量停機（若要在 ${total} 單位停止，請選「搬運固定數量」或「塞滿目標箱」）`
    return
  }
  const suffix = mode === 'target_count' ? '' : '，達上限即停止'
  els.qtyPreview.textContent = `目標換算：${total} 單位（含終界箱約 ${withEnder} 趟${suffix}）`
}

function collectLeftoverFromForm () {
  const policy = els.leftoverPolicy.value
  const coord = els.leftoverCoord.value.trim()
  const shard = els.leftoverShard.value.trim()
  const travelTarget = els.leftoverTravel.value.trim() || 'start'
  let dumpEndpoint = null
  if (coord) {
    dumpEndpoint = {
      id: 'leftover-dump',
      shard: shard || stateEndpoints.sources[0]?.shard || '1',
      travelType: travelTarget ? 'homes' : 'none',
      travelTarget,
      dimension: stateEndpoints.sources[0]?.dimension || 'overworld',
      chests: [coord]
    }
  }
  return { policy, dumpEndpoint }
}

function collectLimitsFromForm () {
  const maxTrips = els.limitMaxTrips.value ? Number(els.limitMaxTrips.value) : null
  const maxDurationMinutes = els.limitMaxMinutes.value ? Number(els.limitMaxMinutes.value) : null
  return { maxTrips, maxDurationMinutes }
}

function collectConfigFromForm () {
  const buildEndpoints = list => list.map((ep, idx) => ({
    id: ep.id || `ep-${idx + 1}`,
    shard: String(ep.shard || '').trim(),
    travelType: ep.travelType || 'homes',
    travelTarget: String(ep.travelTarget || '').trim(),
    dimension: ep.dimension || 'overworld',
    chests: (ep.chests || []).map(s => String(s || '').trim()).filter(Boolean)
  }))

  const rawAmount = Math.max(0, Math.floor(Number(els.qtyAmount.value) || 0))
  const customIds = els.customItemsInput.value.split(',').map(s => s.trim()).filter(Boolean)

  return {
    account: els.accountSelect.value || 'default',
    topology: els.topology.value,
    mode: els.mode.value,
    itemFilter: {
      mode: els.filterMode.value,
      shulkerRule: els.shulkerRule.value,
      customItemIds: customIds
    },
    quantity: {
      unit: els.qtyUnit.value,
      rawAmount
    },
    enderChest: {
      enabled: els.enderEnabled.checked,
      onFailure: els.enderPolicy.value
    },
    hopperOptions: {
      sourceRefillWaitMs: Number(els.sourceRefillMs.value) || 4000,
      sourceEmptyConfirmCount: Number(els.sourceEmptyCount.value) || 3,
      targetDrainWaitMs: Number(els.targetDrainMs.value) || 4000,
      targetFullConfirmCount: 2,
      maxTargetFullWaitMs: Number(els.targetFullMaxMs.value) || 120000,
      interactRadius: Number(els.interactRadius.value) || 4.5,
      skipTravelWithinBlocks: Number(els.skipTravelBlocks.value) || 12
    },
    leftover: collectLeftoverFromForm(),
    limits: collectLimitsFromForm(),
    sources: buildEndpoints(stateEndpoints.sources),
    targets: buildEndpoints(stateEndpoints.targets)
  }
}

function loadConfigIntoForm (cfg, jobName = '', leftoverOverride = null, limitsOverride = null) {
  if (!cfg) return
  if (jobName) els.jobNameInput.value = jobName

  const options = [...els.accountSelect.options]
  if (!cfg.account || cfg.account === 'default') {
    const fallback = resolveFallbackAccount()
    if (fallback) els.accountSelect.value = fallback
  } else if (options.some(o => o.value === cfg.account)) {
    els.accountSelect.value = cfg.account
  }

  if (cfg.topology) els.topology.value = cfg.topology
  if (cfg.mode) els.mode.value = cfg.mode
  if (cfg.itemFilter) {
    els.filterMode.value = cfg.itemFilter.mode || 'filled_shulker_box'
    els.shulkerRule.value = cfg.itemFilter.shulkerRule || 'non_empty'
    els.customItemsInput.value = (cfg.itemFilter.customItemIds || []).join(',')
  }
  if (cfg.quantity) {
    els.qtyAmount.value = cfg.quantity.rawAmount ?? 0
    els.qtyUnit.value = cfg.quantity.unit || 'double_chests'
  }
  if (cfg.enderChest) {
    els.enderEnabled.checked = cfg.enderChest.enabled !== false
    els.enderPolicy.value = cfg.enderChest.onFailure || 'fallback_inventory_only'
  }
  if (cfg.hopperOptions) {
    els.sourceRefillMs.value = cfg.hopperOptions.sourceRefillWaitMs ?? 4000
    els.sourceEmptyCount.value = cfg.hopperOptions.sourceEmptyConfirmCount ?? 3
    els.targetDrainMs.value = cfg.hopperOptions.targetDrainWaitMs ?? 4000
    els.targetFullMaxMs.value = cfg.hopperOptions.maxTargetFullWaitMs ?? 120000
    els.interactRadius.value = cfg.hopperOptions.interactRadius ?? 4.5
  }

  const lo = leftoverOverride || cfg.leftover || {}
  els.leftoverPolicy.value = lo.policy || 'auto'
  const dump = lo.dumpEndpoint
  els.leftoverShard.value = dump?.shard || ''
  els.leftoverTravel.value = dump?.travelTarget || ''
  els.leftoverCoord.value = dump?.chests?.[0]
    ? (typeof dump.chests[0] === 'string' ? dump.chests[0] : `${dump.chests[0].x} ${dump.chests[0].y} ${dump.chests[0].z}`)
    : ''

  const lim = limitsOverride || cfg.limits || {}
  els.limitMaxTrips.value = lim.maxTrips ?? ''
  els.limitMaxMinutes.value = lim.maxDurationMinutes ?? ''

  if (Array.isArray(cfg.sources) && cfg.sources.length) {
    stateEndpoints.sources = cfg.sources.map(ep => ({
      ...structuredClone(ep),
      chests: normalizeEndpointChestsToStrings(ep.chests)
    }))
  }
  if (Array.isArray(cfg.targets) && cfg.targets.length) {
    stateEndpoints.targets = cfg.targets.map(ep => ({
      ...structuredClone(ep),
      chests: normalizeEndpointChestsToStrings(ep.chests)
    }))
  }
  updateFilterVisibility()
  updateQtyPreview()
  renderEndpointList('source')
  renderEndpointList('target')
}

function exitJobEditMode () {
  editingJobId = null
  els.editingJobBadge.hidden = true
  els.saveToQueueBtn.textContent = '加入佇列'
  els.cancelEditJobBtn.hidden = true
}

// --- Presets ---
async function refreshPresets (query = '') {
  const q = query ? `?q=${encodeURIComponent(query)}` : ''
  const data = await api(`/api/presets${q}`)
  loadedPresets = data.presets || []

  els.queuePresetSelect.replaceChildren()
  if (!loadedPresets.length) {
    const opt = document.createElement('option')
    opt.value = ''
    opt.textContent = '無已存範本'
    els.queuePresetSelect.appendChild(opt)
  } else {
    for (const p of loadedPresets) {
      const opt = document.createElement('option')
      opt.value = p.id
      opt.textContent = p.name
      els.queuePresetSelect.appendChild(opt)
    }
  }

  els.presetList.replaceChildren()
  if (!loadedPresets.length) {
    const empty = document.createElement('div')
    empty.className = 'meta-line'
    empty.textContent = '尚無範本'
    els.presetList.appendChild(empty)
    return
  }

  for (const preset of loadedPresets) {
    const card = document.createElement('div')
    card.className = 'job-card'

    const head = document.createElement('div')
    head.className = 'job-head'
    const title = document.createElement('span')
    title.className = 'job-title'
    title.textContent = preset.name

    const btns = document.createElement('div')
    btns.className = 'btn-row'

    const loadBtn = document.createElement('button')
    loadBtn.type = 'button'
    loadBtn.className = 'small'
    loadBtn.textContent = '載入編輯'
    loadBtn.addEventListener('click', () => {
      exitJobEditMode()
      loadConfigIntoForm(preset.config, preset.name)
      showBanner(`已載入範本「${preset.name}」`)
    })

    const addQBtn = document.createElement('button')
    addQBtn.type = 'button'
    addQBtn.className = 'small primary'
    addQBtn.textContent = '加入佇列'
    addQBtn.addEventListener('click', async () => {
      try {
        const res = await api('/api/queue/jobs/from-preset', {
          method: 'POST',
          body: JSON.stringify({ presetId: preset.id })
        })
        renderQueue(res.queue, res.warnings)
        showBanner(`已將「${preset.name}」加入工作佇列`, 'ok')
      } catch (err) { showBanner(err.message, 'err') }
    })

    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.className = 'small danger'
    delBtn.textContent = '刪除'
    delBtn.addEventListener('click', async () => {
      if (!window.confirm(`確定刪除範本「${preset.name}」？`)) return
      try {
        await api(`/api/presets/${encodeURIComponent(preset.id)}`, { method: 'DELETE' })
        await refreshPresets(els.presetQuery.value)
        showBanner(`已刪除範本「${preset.name}」`)
      } catch (err) { showBanner(err.message, 'err') }
    })

    btns.append(loadBtn, addQBtn, delBtn)
    head.append(title, btns)

    const cfg = preset.config || {}
    const meta = document.createElement('div')
    meta.className = 'meta-line'
    meta.textContent = `${TOPOLOGY_LABELS[cfg.topology] || cfg.topology} · ${MODE_LABELS[cfg.mode] || cfg.mode}`
    card.append(head, meta)
    els.presetList.appendChild(card)
  }
}

// --- Accounts & Settings ---
async function refreshAccounts (preferredAccount = null) {
  try {
    const data = await api('/api/accounts')
    const prev = els.accountSelect.value
    userDefaultAccount = data.defaultAccount || null
    loadedAccounts = Array.isArray(data.accounts) ? data.accounts : []
    els.accountSelect.replaceChildren()

    const conflicts = []
    for (const acc of loadedAccounts) {
      const opt = document.createElement('option')
      opt.value = acc.name
      const defLabel = acc.isUserDefault ? ' [預設]' : ''
      const srcLabel = acc.source === 'local' ? '' : (acc.source ? ` (${acc.source})` : '')
      const conflict = acc.conflictReason ? ` [占用: ${acc.conflictReason}]` : ''
      opt.textContent = `${acc.name}${defLabel}${srcLabel}${conflict}`
      els.accountSelect.appendChild(opt)
      if (acc.conflictReason) conflicts.push(`${acc.name}: ${acc.conflictReason}`)
    }

    const options = [...els.accountSelect.options]
    const hasOption = val => Boolean(val && options.some(o => o.value === val))
    if (hasOption(preferredAccount)) els.accountSelect.value = preferredAccount
    else if (hasOption(prev)) els.accountSelect.value = prev
    else {
      const fallback = resolveFallbackAccount()
      if (fallback) els.accountSelect.value = fallback
    }

    if (loadedAccounts.length === 0) {
      els.accountHint.textContent = '尚無帳號快取，請點擊「登入 Microsoft 帳號」進行首次授權。'
    } else if (conflicts.length > 0) {
      els.accountHint.textContent = `警告：${conflicts.join('；')}`
    } else {
      els.accountHint.textContent = userDefaultAccount ? `預設帳號：${userDefaultAccount}` : '尚未指定預設帳號'
    }
  } catch (err) {
    els.accountHint.textContent = `讀取帳號失敗：${err.message}`
  }
}

async function refreshSettings () {
  const data = await api('/api/settings')
  const s = data.settings || {}
  els.reconnectEnabled.checked = s.autoReconnect?.enabled === true
  els.reconnectRetries.value = s.autoReconnect?.maxRetries ?? 3
  els.skipTravelBlocks.value = s.skipTravelWithinBlocks ?? 12
  els.webhookUrl.value = s.discordWebhookUrl || ''
}

const LOGIN_VERIFY_PHASE_LABELS = {
  auth_xbox_user_auth: '瀏覽器授權完成，正在驗證 Xbox Live 帳號...',
  auth_xbox_device_auth: '正在驗證 Xbox 裝置權杖...',
  auth_xbox_title_auth: '正在驗證 Minecraft 遊戲標題權杖...',
  auth_xbox_xsts: '正在取得 Xbox XSTS 權杖...',
  auth_xbox_sisu_auth: '正在驗證 Xbox Live 權杖...',
  auth_minecraft_services_token: '正在交換 Minecraft Java 登入權杖...',
  auth_minecraft_entitlements: '正在確認 Minecraft Java 版授權資格...',
  auth_java_profile: '正在讀取 Minecraft Java 個人檔案...',
  auth_java_profile_retry: 'Minecraft 驗證伺服器回應延遲，正在自動重試讀取個人檔案...'
}

function renderLoginState (login) {
  if (!login || login.status === 'idle') {
    els.loginBox.hidden = true
    els.loginPromptArea.hidden = true
    return
  }
  if (login.status === 'pending') {
    els.loginBox.hidden = false
    els.loginPromptArea.hidden = true
    els.loginStatusText.textContent = LOGIN_VERIFY_PHASE_LABELS[login.progressPhase] || '請求 Microsoft 驗證碼中...'
    return
  }
  if (login.status === 'awaiting_code' && login.prompt) {
    els.loginBox.hidden = false
    const verifyLabel = LOGIN_VERIFY_PHASE_LABELS[login.progressPhase]
    if (verifyLabel) {
      els.loginPromptArea.hidden = true
      els.loginStatusText.textContent = verifyLabel
      return
    }
    els.loginPromptArea.hidden = false
    const mins = Number.isFinite(login.prompt.expiresIn) && login.prompt.expiresIn > 0
      ? Math.max(1, Math.round(login.prompt.expiresIn / 60))
      : null
    els.loginStatusText.textContent = mins
      ? `請於瀏覽器完成授權（驗證碼約 ${mins} 分鐘內有效）：`
      : '請於瀏覽器完成授權：'
    els.loginLink.href = login.prompt.directUrl || login.prompt.verificationUrl || 'https://www.microsoft.com/link'
    els.loginCode.textContent = login.prompt.userCode || '-'
    return
  }
  if (login.status === 'completed' && login.account) {
    els.loginBox.hidden = true
    els.loginPromptArea.hidden = true
    refreshAccounts(login.account.name)
    showBanner(`登入成功：${login.account.name}`, 'ok')
    return
  }
  if (login.status === 'cancelled') {
    els.loginBox.hidden = true
    els.loginPromptArea.hidden = true
    showBanner('已取消登入')
    return
  }
  if (login.status === 'error') {
    els.loginBox.hidden = false
    els.loginPromptArea.hidden = true
    const detail = login.error?.message || login.error?.code || 'unknown'
    els.loginStatusText.textContent = `登入失敗：${detail}`
    showBanner(`登入失敗：${detail}`, 'err')
  }
}

// --- Event Wiring ---
els.mode.addEventListener('change', updateQtyPreview)
els.filterMode.addEventListener('change', updateFilterVisibility)
els.qtyAmount.addEventListener('input', updateQtyPreview)
els.qtyUnit.addEventListener('change', updateQtyPreview)

els.addSourceBtn.addEventListener('click', () => {
  stateEndpoints.sources.push({ id: `src-${stateEndpoints.sources.length + 1}`, shard: '1', travelType: 'homes', travelTarget: 'start', dimension: 'overworld', chests: [''] })
  renderEndpointList('source')
})
els.addTargetBtn.addEventListener('click', () => {
  stateEndpoints.targets.push({ id: `tgt-${stateEndpoints.targets.length + 1}`, shard: '1', travelType: 'homes', travelTarget: 'end', dimension: 'overworld', chests: [''] })
  renderEndpointList('target')
})

els.leftoverUsePosBtn.addEventListener('click', () => {
  const text = formatBotPosText()
  if (!text) return showBanner('尚未取得機器人座標', 'warn')
  els.leftoverCoord.value = text
})
els.leftoverClearBtn.addEventListener('click', () => {
  els.leftoverShard.value = ''
  els.leftoverTravel.value = ''
  els.leftoverCoord.value = ''
})

els.presetSearchForm.addEventListener('submit', e => {
  e.preventDefault()
  refreshPresets(els.presetQuery.value).catch(err => showBanner(err.message, 'err'))
})
els.presetRefreshBtn.addEventListener('click', () => {
  els.presetQuery.value = ''
  refreshPresets('').catch(err => showBanner(err.message, 'err'))
})

els.savePresetBtn.addEventListener('click', async () => {
  try {
    const name = (els.presetNameInput.value || els.jobNameInput.value).trim()
    if (!name) return showBanner('請填寫範本名稱或工作名稱', 'warn')
    const config = collectConfigFromForm()
    await api('/api/presets', {
      method: 'POST',
      body: JSON.stringify({
        name,
        description: els.presetDescInput.value.trim(),
        config,
        overwrite: true,
        apply: false
      })
    })
    await refreshPresets(els.presetQuery.value)
    showBanner(`已儲存範本「${name}」`, 'ok')
  } catch (err) { showBanner(err.message, 'err') }
})

els.saveToQueueBtn.addEventListener('click', async () => {
  try {
    const config = collectConfigFromForm()
    const name = els.jobNameInput.value.trim() || `工作 ${currentQueue.jobs.length + 1}`
    const payload = { name, config, leftover: config.leftover, limits: config.limits }
    const res = editingJobId
      ? await api(`/api/queue/jobs/${encodeURIComponent(editingJobId)}`, { method: 'PUT', body: JSON.stringify(payload) })
      : await api('/api/queue/jobs', { method: 'POST', body: JSON.stringify(payload) })
    renderQueue(res.queue, res.warnings)
    showBanner(editingJobId ? `已更新工作「${name}」` : `已加入工作「${name}」至佇列`, 'ok')
    exitJobEditMode()
  } catch (err) { showBanner(err.message, 'err') }
})

els.cancelEditJobBtn.addEventListener('click', exitJobEditMode)

els.taskForm.addEventListener('submit', async e => {
  e.preventDefault()
  try {
    const config = collectConfigFromForm()
    await api('/api/config', { method: 'POST', body: JSON.stringify({ config }) })
    showBanner('已套用為單次執行設定', 'ok')
  } catch (err) { showBanner(err.message, 'err') }
})

els.dryRunBtn.addEventListener('click', async () => {
  els.dryRunBtn.disabled = true
  els.dryRunResult.hidden = false
  els.dryRunResult.textContent = '試跑檢查中...'
  try {
    const config = collectConfigFromForm()
    const res = await api('/api/task/dry-run', { method: 'POST', body: JSON.stringify({ config }) })
    const r = res.report
    const srcOk = r.sources.filter(x => x.ok).length
    const tgtOk = r.targets.filter(x => x.ok).length
    els.dryRunResult.textContent = `試跑完成（${r.accountName}）：來源 ${srcOk}/${r.sources.length} 可開箱，目標 ${tgtOk}/${r.targets.length} 可開箱`
    showBanner(r.ok ? '試跑檢查全部通過' : '部分箱子無法開啟，請查看紀錄', r.ok ? 'ok' : 'warn')
  } catch (err) {
    els.dryRunResult.textContent = `試跑失敗：${err.message}`
    showBanner(err.message, 'err')
  } finally {
    els.dryRunBtn.disabled = false
  }
})

// Queue toolbar controls
els.queueAddPresetBtn.addEventListener('click', async () => {
  const presetId = els.queuePresetSelect.value
  if (!presetId) return showBanner('請先建立或選擇範本', 'warn')
  try {
    const res = await api('/api/queue/jobs/from-preset', { method: 'POST', body: JSON.stringify({ presetId }) })
    renderQueue(res.queue, res.warnings)
    showBanner('已加入佇列', 'ok')
  } catch (err) { showBanner(err.message, 'err') }
})
els.queueNewJobBtn.addEventListener('click', () => {
  exitJobEditMode()
  els.jobNameInput.value = `工作 ${currentQueue.jobs.length + 1}`
  selectTab($('tab-editor'))
})
els.queueResetBtn.addEventListener('click', async () => {
  try {
    const res = await api('/api/queue/reset', { method: 'POST', body: '{}' })
    renderQueue(res.queue, res.warnings)
    showBanner('已重置所有工作狀態為待執行')
  } catch (err) { showBanner(err.message, 'err') }
})
els.queueLoopChk.addEventListener('change', async () => {
  try {
    const res = await api('/api/queue/settings', { method: 'POST', body: JSON.stringify({ loop: els.queueLoopChk.checked }) })
    renderQueue(res.queue, res.warnings)
  } catch (err) { showBanner(err.message, 'err') }
})
els.queueErrorPolicy.addEventListener('change', async () => {
  try {
    const res = await api('/api/queue/settings', { method: 'POST', body: JSON.stringify({ onJobError: els.queueErrorPolicy.value }) })
    renderQueue(res.queue, res.warnings)
  } catch (err) { showBanner(err.message, 'err') }
})

// Monitor Controls
els.startQueueBtn.addEventListener('click', async () => {
  try {
    const res = await api('/api/queue/start', {
      method: 'POST',
      body: JSON.stringify({ account: els.accountSelect.value || 'default' })
    })
    renderRunnerSnapshot(res.runner)
    showBanner('已啟動工作佇列', 'ok')
  } catch (err) { showBanner(err.message, 'err') }
})
els.startBtn.addEventListener('click', async () => {
  try {
    const config = collectConfigFromForm()
    const res = await api('/api/task/start', { method: 'POST', body: JSON.stringify({ config }) })
    renderRunnerSnapshot(res.runner)
    showBanner('已啟動單次任務', 'ok')
  } catch (err) { showBanner(err.message, 'err') }
})
els.pauseBtn.addEventListener('click', async () => {
  try { renderRunnerSnapshot((await api('/api/task/pause', { method: 'POST' })).runner) } catch (err) { showBanner(err.message, 'err') }
})
els.resumeBtn.addEventListener('click', async () => {
  try { renderRunnerSnapshot((await api('/api/task/resume', { method: 'POST' })).runner) } catch (err) { showBanner(err.message, 'err') }
})
els.skipJobBtn.addEventListener('click', async () => {
  try {
    renderRunnerSnapshot((await api('/api/queue/skip', { method: 'POST' })).runner)
    showBanner('已送出跳過目前工作指令')
  } catch (err) { showBanner(err.message, 'err') }
})
els.pauseAfterBtn.addEventListener('click', async () => {
  try {
    const next = !pauseAfterCurrentActive
    renderRunnerSnapshot((await api('/api/queue/pause-after-current', { method: 'POST', body: JSON.stringify({ enabled: next }) })).runner)
  } catch (err) { showBanner(err.message, 'err') }
})
els.stopHandoffBtn.addEventListener('click', async () => {
  els.stopHandoffBtn.disabled = true
  try {
    renderRunnerSnapshot((await api('/api/task/stop-after-handoff', { method: 'POST' })).runner)
    showBanner('已收尾並停止任務')
  } catch (err) { showBanner(err.message, 'err') } finally { els.stopHandoffBtn.disabled = false }
})
els.stopBtn.addEventListener('click', async () => {
  const prevText = els.stopBtn.textContent
  els.stopBtn.disabled = true
  els.stopBtn.textContent = '停止中...'
  try {
    renderRunnerSnapshot((await api('/api/task/stop', { method: 'POST' })).runner)
    showBanner('已安全停止')
  } catch (err) { showBanner(err.message, 'err') } finally {
    els.stopBtn.disabled = false
    els.stopBtn.textContent = prevText
  }
})
els.resetBtn.addEventListener('click', async () => {
  try {
    renderRunnerSnapshot((await api('/api/task/reset', { method: 'POST' })).runner)
    showBanner('已重置進度')
  } catch (err) { showBanner(err.message, 'err') }
})

// Accounts & Settings controls
els.setDefaultAccountBtn.addEventListener('click', async () => {
  const selected = els.accountSelect.value
  if (!selected) return showBanner('請先選擇帳號', 'warn')
  try {
    await api('/api/accounts/default', { method: 'POST', body: JSON.stringify({ account: selected }) })
    await refreshAccounts(selected)
    showBanner(`預設帳號已設為 ${selected}`, 'ok')
  } catch (err) { showBanner(err.message, 'err') }
})
els.loginAccountBtn.addEventListener('click', async () => {
  els.loginAccountBtn.disabled = true
  try {
    const res = await api('/api/accounts/login/start', { method: 'POST', body: '{}' })
    renderLoginState(res.login)
  } catch (err) { showBanner(err.message, 'err') } finally { els.loginAccountBtn.disabled = false }
})
els.loginCopyBtn.addEventListener('click', async () => {
  const code = els.loginCode.textContent.trim()
  if (!code || code === '-') return
  try {
    await navigator.clipboard.writeText(code)
    showBanner(`已複製代碼 ${code}`, 'ok')
  } catch {
    showBanner(`代碼：${code}`)
  }
})
els.loginCancelBtn.addEventListener('click', async () => {
  try {
    renderLoginState((await api('/api/accounts/login/cancel', { method: 'POST', body: '{}' })).login)
  } catch (err) { showBanner(err.message, 'err') }
})
els.deleteAccountBtn.addEventListener('click', async () => {
  const selected = els.accountSelect.value
  if (!selected) return
  if (!window.confirm(`確定刪除本機帳號「${selected}」的登入快取？此動作無法復原。`)) return
  try {
    await api(`/api/accounts/${encodeURIComponent(selected)}`, { method: 'DELETE' })
    await refreshAccounts()
    showBanner(`已刪除本機帳號 ${selected}`)
  } catch (err) { showBanner(err.message, 'err') }
})
els.probeBtn.addEventListener('click', async () => {
  try {
    showBanner('正在實測終界箱開啟...')
    const res = await api('/api/probe/enderchest', {
      method: 'POST',
      body: JSON.stringify({ accountSelector: els.accountSelect.value || 'default' })
    })
    const pr = res.probeResult
    showBanner(`終界箱檢測：ok=${pr.ok} (${pr.winningStrategy || pr.reason})`, pr.ok ? 'ok' : 'warn')
  } catch (err) { showBanner(err.message, 'err') }
})
els.settingsForm.addEventListener('submit', async e => {
  e.preventDefault()
  try {
    await api('/api/settings', {
      method: 'POST',
      body: JSON.stringify({
        autoReconnect: {
          enabled: els.reconnectEnabled.checked,
          maxRetries: Number(els.reconnectRetries.value) || 0,
          delaysMs: [10000, 30000, 60000]
        },
        skipTravelWithinBlocks: Number(els.skipTravelBlocks.value) || 12,
        discordWebhookUrl: els.webhookUrl.value.trim() || null
      })
    })
    showBanner('設定已儲存', 'ok')
  } catch (err) { showBanner(err.message, 'err') }
})
els.testWebhookBtn.addEventListener('click', async () => {
  try {
    await api('/api/settings/webhook/test', {
      method: 'POST',
      body: JSON.stringify({ webhookUrl: els.webhookUrl.value.trim() || null })
    })
    showBanner('測試通知已發送', 'ok')
  } catch (err) { showBanner(err.message, 'err') }
})

// --- Bootstrap ---
async function init () {
  updateFilterVisibility()
  updateQtyPreview()
  renderEndpointList('source')
  renderEndpointList('target')

  await Promise.all([refreshAccounts(), refreshPresets(), refreshQueue(), refreshSettings()])

  const loginStatus = await api('/api/accounts/login/status').catch(() => null)
  if (loginStatus?.login && ['pending', 'awaiting_code'].includes(loginStatus.login.status)) {
    renderLoginState(loginStatus.login)
  }

  const status = await api('/api/status')
  renderRunnerSnapshot(status.runner)
  if (status.activeConfig?.config) {
    loadConfigIntoForm(status.activeConfig.config)
  }

  const es = new EventSource('/api/events')
  es.onopen = () => {
    els.sseBadge.textContent = '已連線'
    els.sseBadge.className = 'pill ok'
  }
  es.onerror = () => {
    els.sseBadge.textContent = '重連中'
    els.sseBadge.className = 'pill warn'
  }
  es.addEventListener('state', ev => {
    try { renderRunnerSnapshot(JSON.parse(ev.data)) } catch {}
  })
  es.addEventListener('queue', ev => {
    try {
      const payload = JSON.parse(ev.data)
      renderQueue(payload.queue, payload.warnings)
    } catch {}
  })
  es.addEventListener('auth_login', ev => {
    try { renderLoginState(JSON.parse(ev.data)) } catch {}
  })
  es.addEventListener('log', ev => {
    try {
      const entry = JSON.parse(ev.data)
      const line = `[${entry.timestamp.slice(11, 19)}] [${entry.level}] ${entry.message}`
      els.logsBox.textContent = (els.logsBox.textContent ? els.logsBox.textContent + '\n' : '') + line
      els.logsBox.scrollTop = els.logsBox.scrollHeight
    } catch {}
  })
}

init().catch(err => showBanner(`初始化失敗：${err.message}`, 'err'))
