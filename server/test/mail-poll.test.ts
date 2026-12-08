import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

// Every test file gets its own throwaway database. Set before the app modules load.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ansa-test-'))
delete process.env.MAIL_DISABLED

await import('../platform-node.ts')
const { migrate, run, get } = await import('../db.ts')
const { config } = await import('../config.ts')
const { encrypt } = await import('../crypto.ts')
const { pollAllMailboxes, stopAllMailboxes, isBriefDrop } = await import('../mail/imap.ts')
const { explainMailError } = await import('../mail/outbound.ts')

// A mail server that says hello and then never answers again.
const sockets = new Set<net.Socket>()
const silent = net.createServer((socket) => {
  sockets.add(socket)
  socket.on('error', () => {})
  socket.write('* OK IMAP4rev1 ready\r\n')
})

let mailboxId = 0
before(async () => {
  migrate()
  config.imapPollOnly = true
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
  const { port } = silent.address() as net.AddressInfo
  mailboxId = run(
    `INSERT INTO mailboxes (name, email, imap_enabled, imap_host, imap_port, imap_security, imap_user, imap_pass_enc, sync_status, created_at)
     VALUES ('Support', 'support@acme.test', 1, '127.0.0.1', ?, 'none', 'support@acme.test', ?, 'ok', 1)`,
    port,
    encrypt('secret'),
  ).id
})

after(async () => {
  await stopAllMailboxes()
  for (const socket of sockets) socket.destroy()
  silent.close()
})

test('a mail check that never returns is stopped, so the next check can run', async () => {
  const started = Date.now()
  await pollAllMailboxes(300)
  assert.ok(Date.now() - started < 5000, 'the check gave up on time')
  const mailbox = get<{ sync_status: string; sync_error: string }>('SELECT sync_status, sync_error FROM mailboxes WHERE id = ?', mailboxId)!
  assert.equal(mailbox.sync_status, 'error')
  assert.match(mailbox.sync_error, /stopped answering/)

  // The next check starts afresh instead of waiting behind the stuck one.
  const again = Date.now()
  await pollAllMailboxes(300)
  assert.ok(Date.now() - again < 5000)
})

test('a dropped connection right after a good check is not shown; one that persists is', async () => {
  // A mail server that says hello and hangs up.
  const rude = net.createServer((socket) => {
    socket.on('error', () => {})
    socket.end('* OK IMAP4rev1 ready\r\n')
  })
  await new Promise<void>((resolve) => rude.listen(0, '127.0.0.1', resolve))
  const { port } = rude.address() as net.AddressInfo
  const id = run(
    `INSERT INTO mailboxes (name, email, imap_enabled, imap_host, imap_port, imap_security, imap_user, imap_pass_enc, sync_status, last_sync_at, created_at)
     VALUES ('Sales', 'sales@acme.test', 1, '127.0.0.1', ?, 'none', 'sales@acme.test', ?, 'ok', ?, 1)`,
    port,
    encrypt('secret'),
    Date.now() - 60_000,
  ).id
  run('UPDATE mailboxes SET imap_enabled = 0 WHERE id = ?', mailboxId) // only this mailbox is checked here
  const status = () => get<{ sync_status: string; sync_error: string | null }>('SELECT sync_status, sync_error FROM mailboxes WHERE id = ?', id)!
  try {
    await pollAllMailboxes(3000)
    assert.equal(status().sync_status, 'ok', 'a brief drop leaves the mailbox looking healthy')

    run('UPDATE mailboxes SET last_sync_at = ? WHERE id = ?', Date.now() - 10 * 60_000, id)
    await pollAllMailboxes(3000)
    assert.equal(status().sync_status, 'error', 'drops that go on for minutes are shown')
    assert.match(status().sync_error ?? '', /close/i)
  } finally {
    run('DELETE FROM mailboxes WHERE id = ?', id)
    await stopAllMailboxes()
    rude.close()
  }
})

test("Cloudflare's socket error is a brief drop, explained in plain words", () => {
  const err = new Error('proxy request failed, cannot connect to the specified address')
  assert.equal(isBriefDrop(err), true)
  assert.equal(explainMailError(err), 'Could not reach the mail server. If this keeps happening, check the host and port.')
  assert.equal(isBriefDrop(Object.assign(new Error('Authentication failed'), { authenticationFailed: true })), false)
})
