import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { simpleParser } from 'mailparser'

// Its own database, with mail on: it goes to a tiny SMTP server in this process.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ansa-forward-test-'))
process.env.MAIL_DISABLED = ''

await import('../platform-node.ts')
const { migrate, run } = await import('../db.ts')
const conversations = await import('../services/conversations.ts')
const { storeAttachment } = await import('../services/attachments.ts')
const { forwardMessage } = await import('../services/forward.ts')

let deliver: (source: string) => void
const delivered = new Promise<string>((resolve) => (deliver = resolve))
const smtp = net.createServer((socket) => {
  let buffer = ''
  let inData = false
  socket.write('220 test\r\n')
  socket.on('data', (chunk) => {
    buffer += chunk
    for (;;) {
      const end = buffer.indexOf(inData ? '\r\n.\r\n' : '\r\n')
      if (end < 0) return
      const part = buffer.slice(0, end)
      buffer = buffer.slice(end + (inData ? 5 : 2))
      if (inData) {
        inData = false
        deliver(part)
        socket.write('250 ok\r\n')
      } else if (/^DATA/i.test(part)) {
        inData = true
        socket.write('354 go\r\n')
      } else if (/^QUIT/i.test(part)) socket.end('221 bye\r\n')
      else socket.write('250 ok\r\n')
    }
  })
})
before(async () => {
  migrate()
  await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve))
})
after(() => void smtp.close())

test('a forward is emailed with the files, the inline image, and the signature above the forwarded message', { timeout: 10_000 }, async () => {
  const mailboxId = run(`INSERT INTO mailboxes (name, email, smtp_host, smtp_port, smtp_security, created_at) VALUES ('Support', 'support@acme.test', '127.0.0.1', ?, 'none', 1)`, (smtp.address() as net.AddressInfo).port).id
  const userId = run(`INSERT INTO users (name, email, password_hash, role, signature, created_at) VALUES ('Agent', 'agent@acme.test', 'x', 'admin', 'Agent signature', 1)`).id
  const actor = { userId, via: 'web' as const }
  const store = (filename: string, mime: string) => storeAttachment(new TextEncoder().encode(`bytes of ${filename}`), { filename, mime, uploadedBy: userId })
  const pdf = store('invoice.pdf', 'application/pdf')
  const logo = store('logo.png', 'image/png')
  const sent = conversations.createConversation(
    { mailboxId, customerEmail: 'fay@example.test', subject: 'Invoice', kind: 'reply', bodyHtml: `<div>Here it is <img src="${logo.url}"></div>`, attachmentIds: [pdf.id], skipDelivery: true },
    actor,
  )
  forwardMessage(sent.threadId, { mailboxId, customerEmail: 'boss@example.test', subject: 'Fwd: Invoice', bodyHtml: '<div>For you</div>' }, undefined, actor)

  const mail = await simpleParser(await delivered, { skipImageLinks: true })
  assert.equal(mail.subject, 'Fwd: Invoice')
  assert.equal((mail.to as { text: string }).text, 'boss@example.test')
  assert.match(String(mail.html), /For you.*Agent signature.*Forwarded message.*fay@example\.test.*Here it is/s)
  assert.deepEqual(mail.attachments.map((a) => [a.filename, a.content.toString()]).sort(), [['invoice.pdf', 'bytes of invoice.pdf'], ['logo.png', 'bytes of logo.png']])
  const image = mail.attachments.find((a) => a.filename === 'logo.png')!
  assert.ok(String(mail.html).includes(`src="cid:${image.cid}"`), 'the image shows in the body')
})
