'use strict'

const { getSettings } = require('../config/settingsStore')

const EVENT_META = Object.freeze({
  job_completed: { title: '工作完成', color: 0x10b981 },
  queue_completed: { title: '工作佇列全部完成', color: 0x6d3ee8 },
  task_error: { title: '任務發生錯誤停機', color: 0xe11d48 },
  handoff_alert: { title: '交接殘留告警停機', color: 0xf59e0b },
  test: { title: 'DeliveryBot 通知測試', color: 0x38bdf8 }
})

function buildDiscordPayload (eventType, details = {}) {
  const meta = EVENT_META[eventType] || { title: 'DeliveryBot 通知', color: 0x64748b }
  const fields = []
  if (details.jobName) fields.push({ name: '工作名稱', value: String(details.jobName), inline: true })
  if (details.accountName) fields.push({ name: '帳號', value: String(details.accountName), inline: true })
  if (Number.isFinite(details.deliveredCount)) {
    fields.push({ name: '搬運量', value: `${details.deliveredCount} (${(details.deliveredCount / 54).toFixed(2)} 大箱)`, inline: true })
  }
  if (Number.isFinite(details.tripsCompleted)) {
    fields.push({ name: '趟數', value: String(details.tripsCompleted), inline: true })
  }
  if (details.outcome) fields.push({ name: '結果', value: String(details.outcome), inline: true })
  if (details.errorMessage) fields.push({ name: '錯誤詳情', value: String(details.errorMessage).slice(0, 500), inline: false })

  return {
    username: 'DeliveryBot',
    embeds: [
      {
        title: meta.title,
        description: details.summary ? String(details.summary).slice(0, 1000) : undefined,
        color: meta.color,
        fields,
        timestamp: new Date().toISOString()
      }
    ]
  }
}

async function sendDiscordNotification (eventType, details = {}, options = {}) {
  const webhookUrl = options.webhookUrl || getSettings({ runtimeRoot: options.runtimeRoot }).discordWebhookUrl
  if (!webhookUrl) return { sent: false, reason: 'webhook_not_configured' }

  const fetchFn = options.fetchFn || globalThis.fetch
  if (typeof fetchFn !== 'function') return { sent: false, reason: 'fetch_unavailable' }

  const payload = buildDiscordPayload(eventType, details)
  try {
    const res = await fetchFn(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000)
    })
    if (!res.ok) {
      return { sent: false, status: res.status, reason: `http_${res.status}` }
    }
    return { sent: true, status: res.status }
  } catch (err) {
    return { sent: false, reason: err?.message || 'webhook_send_failed' }
  }
}

module.exports = {
  buildDiscordPayload,
  sendDiscordNotification
}
