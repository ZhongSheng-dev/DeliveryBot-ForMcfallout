'use strict'

const {
  listAccounts,
  DEFAULT_RUNTIME_ROOT
} = require('../lib/auth/accountManager')

async function main () {
  const accounts = await listAccounts({ runtimeRoot: DEFAULT_RUNTIME_ROOT })
  if (!accounts.length) {
    process.stdout.write('No cached Minecraft accounts found.\n')
    process.stdout.write('Run `npm run login` or click "登入 Microsoft 帳號" in the WebUI to sign in.\n')
    return
  }

  process.stdout.write(`Local account store: ${DEFAULT_RUNTIME_ROOT}\\accounts\n`)
  for (const acc of accounts) {
    const tag = acc.id.slice(0, 12) + '...'
    const src = acc.source || 'local'
    const cacheStatus = acc.cacheAvailable ? 'cache:ok' : 'cache:missing'
    const lockStatus = acc.conflictReason ? `conflict:${acc.conflictReason}` : 'available'
    const fp = acc.fingerprint ? acc.fingerprint.slice(0, 12) + '...' : 'unknown'
    process.stdout.write(`- ${acc.name} [${tag}, source:${src}] (fingerprint: ${fp}, ${cacheStatus}, ${lockStatus})\n`)
  }
}

main().catch(error => {
  process.stderr.write(`Failed to list accounts: ${error.message}\n`)
  process.exitCode = 1
})
