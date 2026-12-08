import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

// Every test file gets its own throwaway database. Set before the app modules load.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ansa-postshiba-test-'))
process.env.MAIL_DISABLED = '1'

await import('../platform-node.ts')
const { migrate, run, get, all } = await import('../db.ts')
const { createApp } = await import('../app.ts')
const { encrypt, sha256 } = await import('../crypto.ts')
const { postshibaApi } = await import('../mail/postshiba.ts')

const SECRET = 'inbox-signing-secret'
const API_KEY = 'ps_test_key'
const app = createApp()
let mailboxId = 0
let adminToken = ''

// A stand-in for PostShiba's API: GET /api/v1/inboxes/:inbox/inbound_messages/:id returns the stored raw.
const stored = new Map<string, string | null>()
let lastAuth = ''
const fake = http.createServer((req, res) => {
  lastAuth = req.headers.authorization ?? ''
  const match = req.url?.match(/^\/api\/v1\/inboxes\/(\w+)\/inbound_messages\/(\w+)$/)
  if (lastAuth !== `Bearer ${API_KEY}`) return void res.writeHead(401).end('{}')
  if (!match || !stored.has(match[2])) return void res.writeHead(404).end('{}')
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: match[2], inbox_id: match[1], raw: stored.get(match[2]) }))
})

const rawEmail = (messageId: string, subject: string) =>
  [
    'From: Pat Customer <pat@example.com>',
    'To: support@acme.test',
    `Subject: ${subject}`,
    `Message-ID: <${messageId}>`,
    'Date: Tue, 08 Dec 2026 12:00:00 +0000',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Hello, my order has not arrived.',
    '',
  ].join('\r\n')

const sign = (body: string, timestamp = String(Math.floor(Date.now() / 1000)), secret = SECRET) => ({
  'Content-Type': 'application/json',
  'X-Capsule-Timestamp': timestamp,
  'X-Capsule-Signature': `sha256=${crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`,
})
const deliver = (payload: unknown, headers?: Record<string, string>, id = mailboxId) => {
  const body = JSON.stringify(payload)
  return app.request(`/api/inbound/postshiba/${id}`, { method: 'POST', body, headers: headers ?? sign(body) })
}
const conversationsWith = (subject: string) => all('SELECT id FROM conversations WHERE subject = ?', subject).length
const mailbox = () => get<{ postshiba_error: string | null; postshiba_last_at: number | null }>('SELECT postshiba_error, postshiba_last_at FROM mailboxes WHERE id = ?', mailboxId)!

before(async () => {
  migrate()
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
  postshibaApi.base = `http://127.0.0.1:${(fake.address() as { port: number }).port}`
  mailboxId = run(
    `INSERT INTO mailboxes (name, email, postshiba_secret_enc, postshiba_api_key_enc, created_at) VALUES ('Support', 'support@acme.test', ?, ?, 1)`,
    encrypt(SECRET),
    encrypt(API_KEY),
  ).id
  const adminId = run(`INSERT INTO users (name, email, password_hash, role, created_at) VALUES ('Ada', 'ada@acme.test', 'x', 'admin', 1)`).id
  adminToken = 'ansa_test_admin'
  run('INSERT INTO api_tokens (user_id, name, token_hash, prefix, created_at) VALUES (?, ?, ?, ?, 1)', adminId, 't', sha256(adminToken), 'ansa_test')
})

after(() => fake.close())

test('a signed webhook fetches the original from PostShiba and files it as a conversation', async () => {
  stored.set('GxTyVu', rawEmail('order-1@example.com', 'Where is my order?'))
  const res = await deliver({ id: 'GxTyVu', inbox_id: 'PqRzMn', subject: 'Where is my order?' })
  assert.equal(res.status, 200)
  assert.equal(lastAuth, `Bearer ${API_KEY}`)
  assert.equal(conversationsWith('Where is my order?'), 1)
  assert.ok(mailbox().postshiba_last_at)

  // PostShiba retries, or IMAP brings the same message: still one conversation.
  assert.equal((await deliver({ id: 'GxTyVu', inbox_id: 'PqRzMn' })).status, 200)
  assert.equal(conversationsWith('Where is my order?'), 1)
})

test('a webhook with a wrong or old signature is refused and files nothing', async () => {
  stored.set('BadSig', rawEmail('bad@example.com', 'Forged'))
  const body = JSON.stringify({ id: 'BadSig', inbox_id: 'PqRzMn' })
  assert.equal((await deliver(null, sign(body, undefined, 'someone-elses-secret'))).status, 401)
  const old = String(Math.floor(Date.now() / 1000) - 3600)
  assert.equal((await app.request(`/api/inbound/postshiba/${mailboxId}`, { method: 'POST', body, headers: sign(body, old) })).status, 401)
  assert.equal(conversationsWith('Forged'), 0)
  assert.equal(mailbox().postshiba_error, null, 'a stranger cannot put a warning on the mailbox')
})

test('a mailbox without PostShiba set up answers 404', async () => {
  const other = run(`INSERT INTO mailboxes (name, email, created_at) VALUES ('Sales', 'sales@acme.test', 1)`).id
  assert.equal((await deliver({ id: 'GxTyVu', inbox_id: 'PqRzMn' }, undefined, other)).status, 404)
  assert.equal((await deliver({ id: 'GxTyVu', inbox_id: 'PqRzMn' }, undefined, 99999)).status, 404)
})

test('when PostShiba withholds the original, the webhook fails so it is sent again, and the mailbox says why', async () => {
  stored.set('NoRaw', null)
  const res = await deliver({ id: 'NoRaw', inbox_id: 'PqRzMn' })
  assert.equal(res.status, 502)
  assert.match(mailbox().postshiba_error ?? '', /team admin/)

  // The next good message clears the warning.
  stored.set('Fine', rawEmail('fine@example.com', 'All good'))
  assert.equal((await deliver({ id: 'Fine', inbox_id: 'PqRzMn' })).status, 200)
  assert.equal(mailbox().postshiba_error, null)
})

test('a dashboard test post with no message id is accepted and ignored', async () => {
  const res = await deliver({ event: 'test' })
  assert.equal(res.status, 200)
})

test('the mailbox settings save the secret and key without ever returning them', async () => {
  const call = (method: string, body?: unknown) =>
    app.request(`/api/mailboxes/${mailboxId}`, { method, headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  let res = await call('PATCH', { postshibaSecret: 'new-secret', postshibaApiKey: 'new-key' })
  assert.equal(res.status, 200)
  const saved = ((await res.json()) as { mailbox: Record<string, unknown> }).mailbox
  assert.equal(saved.postshibaEnabled, true)
  assert.equal(saved.postshibaSecretSet, true)
  assert.ok(!JSON.stringify(saved).includes('new-secret') && !JSON.stringify(saved).includes('new-key'))

  res = await call('PATCH', { postshibaEnabled: false })
  assert.equal(((await res.json()) as { mailbox: Record<string, unknown> }).mailbox.postshibaEnabled, false)
  assert.equal((await deliver({ id: 'GxTyVu', inbox_id: 'PqRzMn' })).status, 404, 'turned off, the URL stops accepting mail')
})
