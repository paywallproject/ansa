import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ansa-snooze-index-test-'))
process.env.MAIL_DISABLED = '1'

await import('../platform-node.ts')
const { migrate, all } = await import('../db.ts')

before(() => migrate())

// These run constantly, so a full scan of conversations costs a lot (Cloudflare bills by rows read).
const queries = {
  'worker/index.ts scheduleAlarm': 'SELECT 1 FROM conversations WHERE snoozed_until IS NOT NULL LIMIT 1',
  'conversations.ts wakeSnoozed': 'SELECT id, mailbox_id FROM conversations WHERE snoozed_until IS NOT NULL AND snoozed_until <= 1',
}

for (const [name, sql] of Object.entries(queries)) {
  test(`${name} finds snoozed conversations by index`, () => {
    const plan = all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`).map((r) => r.detail).join('\n')
    assert.match(plan, /USING (COVERING )?INDEX conversations_snoozed/)
  })
}
