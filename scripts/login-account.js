'use strict'

const { signInMicrosoftAccount, DEFAULT_RUNTIME_ROOT } = require('../lib/auth/accountManager')
const { getSettings, setDefaultAccount } = require('../lib/config/settingsStore')

async function main () {
  const controller = new AbortController()
  const onSigint = () => {
    process.stdout.write('\n正在取消 Microsoft 登入...\n')
    controller.abort()
  }
  process.once('SIGINT', onSigint)

  try {
    process.stdout.write('正在向 Microsoft 請求一次性驗證碼 (Device Code)...\n')
    const account = await signInMicrosoftAccount({
      runtimeRoot: DEFAULT_RUNTIME_ROOT,
      signal: controller.signal,
      onDevicePrompt: prompt => {
        process.stdout.write('\n============================================\n')
        process.stdout.write(`請開啟驗證網址: ${prompt.directUrl || prompt.verificationUrl}\n`)
        process.stdout.write(`一次性代碼:     ${prompt.userCode}\n`)
        process.stdout.write('請在瀏覽器完成 Microsoft 與 Xbox 授權後稍候...\n')
        process.stdout.write('============================================\n\n')
      },
      onProgress: ev => {
        if (ev?.phase && ev.status === 'failed') {
          process.stderr.write(`[auth] 階段 ${ev.phase} 失敗\n`)
        }
      }
    })

    const curSettings = getSettings({ runtimeRoot: DEFAULT_RUNTIME_ROOT })
    if (!curSettings.defaultAccount) {
      setDefaultAccount(account.name, { runtimeRoot: DEFAULT_RUNTIME_ROOT })
      process.stdout.write(`已自動將 ${account.name} 設為預設帳號。\n`)
    }
    process.stdout.write(`登入成功！帳號名稱：${account.name} (fingerprint: ${account.fingerprint.slice(0, 12)}...)\n`)
    process.stdout.write(`快取已安全儲存於：${account.profilesFolder}\n`)
  } finally {
    process.removeListener('SIGINT', onSigint)
  }
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`登入失敗 (${error.code || 'login_failed'}): ${error.message}\n`)
    process.exitCode = 1
  })
}
