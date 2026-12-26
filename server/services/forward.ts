/**
 * Forwarding a message to someone else. A forward is a new conversation with that person, so their answers do
 * not land in the customer's conversation; the original's timeline says where it went.
 */
import { all, get, parseJson, run } from '../db.ts'
import { FORWARD_MARK, escapeHtml } from '../mail/html.ts'
import { attachmentUrl, copyAttachment, inlineAttachmentIds, removeFiles, replaceInlineImages } from './attachments.ts'
import { createConversation, recordForward, type Actor, type CreateInput } from './conversations.ts'
import { AppError } from './customers.ts'

export interface Forward {
  mailboxId: number
  subject: string
  /** The message under its "Forwarded message" heading, as it will be sent. */
  html: string
  /** Its attached files. Images in the body are not listed: they go with it. */
  attachments: { id: number; filename: string; mime: string; size: number; url: string }[]
}

const withName = (name: string | null, email: string) => (name && name !== email ? `${name} <${email}>` : email)

/** What forwarding this message sends. */
export function prepareForward(threadId: number): Forward {
  const t = get<any>(
    `SELECT t.*, c.mailbox_id, c.subject, u.name AS user_name, cu.name AS customer_name, cu.email AS customer_email
     FROM threads t JOIN conversations c ON c.id = t.conversation_id
     LEFT JOIN users u ON u.id = t.user_id LEFT JOIN customers cu ON cu.id = t.customer_id WHERE t.id = ?`,
    threadId,
  )
  if (!t) throw new AppError('Message not found.', 404)
  // A note is for the team only.
  if (t.type !== 'customer' && t.type !== 'reply') throw new AppError('Only emails can be forwarded.')
  if (t.state === 'scheduled') throw new AppError('This reply has not been sent yet, so it cannot be forwarded.')
  const subject = String(t.subject || '(no subject)')
  // Bcc is left out: its point is that others do not see it.
  const lines: [string, string][] = [
    ['From', withName(t.type === 'reply' ? t.user_name : t.customer_name, t.from_addr || t.customer_email || '')],
    ['Date', new Date(t.created_at).toUTCString().replace(/:\d\d GMT$/, ' UTC')],
    ['Subject', subject],
    ['To', parseJson<string[]>(t.to_addrs, []).join(', ')],
    ['Cc', parseJson<string[]>(t.cc, []).join(', ')],
  ]
  const head = lines.filter(([, value]) => value).map(([label, value]) => `<div><b>${label}:</b> ${escapeHtml(value)}</div>`)
  return {
    mailboxId: t.mailbox_id,
    subject: /^\s*(fwd?|fw)\s*:/i.test(subject) ? subject : `Fwd: ${subject}`,
    html: `${FORWARD_MARK}${head.join('')}<div><br></div>${t.body_html}`,
    attachments: all<any>('SELECT id, filename, mime, size FROM attachments WHERE thread_id = ? AND inline = 0 ORDER BY id', threadId).map((a) => ({ ...a, url: attachmentUrl(a.id, a.filename) })),
  }
}

/**
 * Send a message on, with a note above it (`input.bodyHtml`, may be empty). All its files go too, unless
 * `keep` names the ones to send. Files are copied, so deleting either conversation leaves the other whole.
 */
export function forwardMessage(threadId: number, input: Omit<CreateInput, 'kind'>, keep: number[] | undefined, actor: Actor & { userId: number }): { id: number; threadId: number } {
  if (input.sendAt) throw new AppError('A forward cannot be scheduled.')
  const forward = prepareForward(threadId)
  const copies: number[] = []
  const copy = (id: number) => {
    const file = copyAttachment(id, actor.userId)
    if (file) copies.push(file.id)
    return file
  }
  try {
    const images = new Map<number, string>()
    for (const id of inlineAttachmentIds(forward.html)) {
      // Only the message's own images: a link to any other file proves nothing about who may see it.
      const file = get('SELECT 1 FROM attachments WHERE id = ? AND thread_id = ?', id, threadId) ? copy(id) : null
      if (file) images.set(id, file.url)
    }
    const attachmentIds = forward.attachments
      .filter((a) => !keep || keep.includes(a.id))
      .map((a) => {
        const file = copy(a.id)
        if (!file) throw new AppError(`${a.filename} is no longer stored. Remove it to forward the message without it.`)
        return file.id
      })
    const note = input.bodyHtml.trim() ? `${input.bodyHtml}<div><br></div>` : ''
    const created = createConversation(
      { ...input, kind: 'reply', bodyHtml: note + replaceInlineImages(forward.html, images), attachmentIds: [...(input.attachmentIds ?? []), ...attachmentIds] },
      actor,
    )
    recordForward(threadId, created.id, actor)
    return created
  } catch (err) {
    // Nothing was sent: do not leave the copies behind.
    for (const id of copies) {
      const row = get<{ storage_key: string }>('SELECT storage_key FROM attachments WHERE id = ? AND thread_id IS NULL', id)
      if (!row) continue
      run('DELETE FROM attachments WHERE id = ?', id)
      removeFiles([row.storage_key])
    }
    throw err
  }
}
