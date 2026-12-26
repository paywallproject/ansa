import nodemailer from 'nodemailer'
import crypto from 'node:crypto'
import net from 'node:net'
import tls from 'node:tls'
import { blobs } from '../blobs.ts'
import { all, get, run, parseJson } from '../db.ts'
import { config } from '../config.ts'
import { decrypt } from '../crypto.ts'
import { publish } from '../events.ts'
import { FORWARD_MARK, escapeHtml, htmlToText } from './html.ts'
import { openPixel } from '../services/opens.ts'
import { embedInlineImages } from '../services/attachments.ts'

export interface SmtpSettings {
  host: string
  port: number
  security: 'starttls' | 'ssl' | 'none'
  user: string
  pass: string
}

/** Who a conversation is assigned to after a reply is sent. See the migration in db.ts. */
export type AssignAfterReply = 'keep' | 'replier' | 'choose'
export const ASSIGN_AFTER_REPLY: AssignAfterReply[] = ['keep', 'replier', 'choose']

/** The name customers see on a teammate's reply. See the migration in db.ts. */
export type ReplyFrom = 'mailbox' | 'agent' | 'both'
export const REPLY_FROM: ReplyFrom[] = ['mailbox', 'agent', 'both']

/** The mailbox's own sender name: the one set in Settings, or the mailbox name. */
export const mailboxSender = (mailbox: MailboxRow) => mailbox.from_name.trim() || mailbox.name

/** The From name for a reply by `agent` (none for automatic replies). The address is always the mailbox's. */
export function replyFromName(mailbox: MailboxRow, agent?: string | null): string {
  const who = agent?.trim()
  if (!who) return mailboxSender(mailbox)
  if (mailbox.reply_from === 'agent') return who
  if (mailbox.reply_from === 'both') return `${who} from ${mailboxSender(mailbox)}`
  return mailboxSender(mailbox)
}

export interface MailboxRow {
  id: number
  name: string
  email: string
  from_name: string
  color: string
  signature: string
  smtp_host: string
  smtp_port: number
  smtp_security: 'starttls' | 'ssl' | 'none'
  smtp_user: string
  smtp_pass_enc: string
  imap_enabled: number
  imap_host: string
  imap_port: number
  imap_security: 'ssl' | 'starttls' | 'none'
  imap_user: string
  imap_pass_enc: string
  imap_folder: string
  imap_uidvalidity: string | null
  imap_last_uid: number | null
  import_existing: number
  sync_status: string
  sync_error: string | null
  last_sync_at: number | null
  auto_reply_enabled: number
  auto_reply_subject: string
  auto_reply_body: string
  assign_after_reply: AssignAfterReply
  reply_from: ReplyFrom
  created_at: number
}

/**
 * The username a login really uses. A password with no username can never sign in, and the form shows the
 * mailbox address as the example username, so a blank one means that address. Blank with no password stays
 * blank: an SMTP relay that needs no login.
 */
export function loginUser(user: string | null | undefined, hasPassword: boolean, mailboxEmail: string): string {
  const typed = (user ?? '').trim()
  return typed || (hasPassword ? mailboxEmail : '')
}

export function smtpOf(mailbox: MailboxRow): SmtpSettings {
  return {
    host: mailbox.smtp_host,
    port: mailbox.smtp_port,
    security: mailbox.smtp_security,
    user: loginUser(mailbox.smtp_user, !!mailbox.smtp_pass_enc, mailbox.email),
    pass: decrypt(mailbox.smtp_pass_enc),
  }
}

function transportFor(smtp: SmtpSettings) {
  return nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.security === 'ssl',
    requireTLS: smtp.security === 'starttls',
    ignoreTLS: smtp.security === 'none',
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass } : undefined,
    connectionTimeout: 20_000,
    greetingTimeout: 20_000,
    socketTimeout: 60_000,
    ...(config.imapPollOnly && smtp.security !== 'none' ? { getSocket: openSocketByName(smtp) } : {}),
  } as Parameters<typeof nodemailer.createTransport>[0])
}

/**
 * On Cloudflare, nodemailer's own connection fails because it connects to a resolved IP address:
 * neither the TLS handshake (SSL) nor the later upgrade (STARTTLS) works on a socket opened by IP.
 * Open the socket by host name and hand it over. For STARTTLS nodemailer then upgrades it as usual.
 */
function openSocketByName(smtp: SmtpSettings) {
  const secure = smtp.security === 'ssl'
  return (_options: unknown, callback: (err: Error | null, socket?: { connection: net.Socket; secured: boolean }) => void) => {
    let settled = false
    const socket = secure ? tls.connect({ host: smtp.host, port: smtp.port, servername: smtp.host }) : net.connect({ host: smtp.host, port: smtp.port })
    const finish = (err: Error | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeListener('error', finish)
      if (err) {
        socket.destroy()
        callback(Object.assign(err, { code: (err as { code?: string }).code || 'ECONNECTION' }))
      } else callback(null, { connection: socket, secured: secure })
    }
    const timer = setTimeout(() => finish(new Error('Connection timeout')), 20_000)
    socket.once(secure ? 'secureConnect' : 'connect', () => finish(null))
    socket.once('error', finish)
  }
}

/** Turn low-level SMTP errors into something a person can act on. */
/** The server's own words help tell a wrong password from a blocked address. */
const serverSaid = (response?: string) => {
  const line = (response || '').split(/\r?\n/)[0].trim().slice(0, 160)
  return line ? ` It said: "${line}".` : ''
}

export function explainMailError(err: unknown): string {
  const raw = err as { code?: string; responseCode?: number; response?: unknown; responseText?: string; message?: string; authenticationFailed?: boolean }
  // SMTP errors carry the reply as a string. IMAP errors carry a parsed object and put the text in responseText.
  const e = { ...raw, message: raw.message, response: typeof raw.response === 'string' ? raw.response : typeof raw.responseText === 'string' ? raw.responseText : '' }
  const text = `${e.response || ''} ${e.message || ''}`
  if (e.code === 'EAUTH' || e.responseCode === 535 || e.authenticationFailed || /AUTHENTICATIONFAILED|Invalid credentials|LOGIN failed|Invalid login|authentication failed/i.test(text)) {
    return /gmail|google/i.test(text)
      ? 'Google rejected the sign-in. Use an app password (Google Account → Security → 2-Step Verification → App passwords), not your normal password.'
      : `The server rejected the username or password.${serverSaid(e.response)}`
  }
  if (e.code === 'ENOTFOUND' || e.code === 'EDNS') return 'Could not find that server. Check the host name.'
  if (e.code === 'ECONNREFUSED') return 'The server refused the connection. Check the port.'
  // A Cloudflare Worker's socket says this when the connection cannot be opened at all (server down or unreachable).
  if (/proxy request failed|cannot connect to the specified address|network connection lost/i.test(text)) return 'Could not reach the mail server. If this keeps happening, check the host and port.'
  if (e.code === 'ETIMEDOUT' || e.code === 'ECONNECTION' || e.code === 'ESOCKET') return `Could not connect: ${e.message || 'timed out'}. Check the host, port and security setting.`
  return (e.response || e.message || 'Unknown mail error').slice(0, 400)
}

export async function testSmtp(smtp: SmtpSettings): Promise<void> {
  if (!smtp.host) throw new Error('Enter the SMTP host.')
  const transport = transportFor(smtp)
  try {
    await transport.verify()
  } finally {
    transport.close()
  }
}

// Exactly as Help Scout sends email: `font-family: sans-serif` and nothing else. The customer's mail app picks its
// own sans-serif (Arial or Helvetica), default size and colours, dark mode included.
const FONT = 'sans-serif'
export const wrapEmailHtml = (inner: string) => `<div style="font-family: ${FONT};">${inner}</div>`

export function newMessageId(mailboxEmail: string): string {
  const domain = mailboxEmail.split('@')[1] || 'ansa.local'
  return `<${crypto.randomBytes(12).toString('hex')}.${Date.now().toString(36)}@${domain}>`
}

export interface OutgoingMail {
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  html: string
  text?: string
  messageId?: string
  inReplyTo?: string | null
  references?: string[]
  attachments?: { filename: string; content: Buffer; contentType: string; cid?: string }[]
  headers?: Record<string, string>
  fromName?: string
}

export async function sendMail(mailbox: MailboxRow, mail: OutgoingMail): Promise<void> {
  if (config.mailDisabled) return
  if (!mailbox.smtp_host) throw new Error('This mailbox has no SMTP server. Add one in Settings → Mailboxes.')
  const transport = transportFor(smtpOf(mailbox))
  try {
    await transport.sendMail({
      from: { name: mail.fromName || mailboxSender(mailbox), address: mailbox.email },
      to: mail.to,
      cc: mail.cc?.length ? mail.cc : undefined,
      bcc: mail.bcc?.length ? mail.bcc : undefined,
      subject: mail.subject,
      html: mail.html,
      text: mail.text ?? htmlToText(mail.html),
      messageId: mail.messageId,
      inReplyTo: mail.inReplyTo || undefined,
      references: mail.references?.length ? mail.references : undefined,
      attachments: mail.attachments,
      headers: mail.headers,
    })
  } finally {
    transport.close()
  }
}

const reSubject = (subject: string) => (/^re:/i.test(subject.trim()) ? subject : `Re: ${subject}`)

/** Deliver an agent reply. Marks the thread sent or failed and tells open browsers. */
export async function deliverThread(threadId: number): Promise<void> {
  const thread = get<any>('SELECT * FROM threads WHERE id = ?', threadId)
  if (!thread || thread.type !== 'reply') return
  const conversation = get<any>('SELECT * FROM conversations WHERE id = ?', thread.conversation_id)
  const mailbox = conversation && get<MailboxRow>('SELECT * FROM mailboxes WHERE id = ?', conversation.mailbox_id)
  if (!conversation || !mailbox) return
  const finish = (state: 'sent' | 'failed', error: string | null) => {
    run('UPDATE threads SET state = ?, error = ? WHERE id = ?', state, error, threadId)
    publish({ type: 'conversation', id: conversation.id, mailboxId: mailbox.id, reason: state === 'sent' ? 'sent' : 'send_failed' })
  }
  try {
    const author = thread.user_id ? get<{ name: string; signature: string }>('SELECT name, signature FROM users WHERE id = ?', thread.user_id) : undefined
    const signature = thread.via === 'auto' ? '' : author?.signature?.trim() || mailbox.signature?.trim() || ''
    const previous = get<any>(
      `SELECT t.*, c.name AS customer_name, c.email AS customer_email FROM threads t LEFT JOIN customers c ON c.id = t.customer_id
       WHERE t.conversation_id = ? AND t.type = 'customer' AND t.id < ? ORDER BY t.id DESC LIMIT 1`,
      conversation.id,
      threadId,
    )
    const isFirst = !get('SELECT 1 FROM threads WHERE conversation_id = ? AND type IN (\'customer\', \'reply\') AND id < ? LIMIT 1', conversation.id, threadId)

    // The body's images go as parts of the email: a link to Ansa would need a login.
    const files = all<any>('SELECT * FROM attachments WHERE thread_id = ?', threadId)
    const domain = mailbox.email.split('@')[1] || 'ansa'
    const cidOf = (a: any) => (a.content_id as string | null) || `ansa-${a.id}@${domain}`
    let html = embedInlineImages(thread.body_html as string, files.filter((a) => a.inline).map((a) => ({ id: a.id, cid: cidOf(a) })))
    if (signature) {
      const block = `<br><div style="color: #57606a;">${signature}</div>`
      const forwarded = html.indexOf(FORWARD_MARK)
      html = forwarded < 0 ? html + block : `${html.slice(0, forwarded)}${block}<br>${html.slice(forwarded)}`
    }
    if (previous) {
      // Inline images point at this server and need a login, so they cannot travel in the quote.
      const quoted = String(previous.body_html).replace(/<img[^>]+src="\/api\/[^>]*>/g, '')
      const when = new Date(previous.created_at).toUTCString().replace(/:\d\d GMT$/, ' UTC')
      const who = escapeHtml(previous.customer_name ? `${previous.customer_name} <${previous.customer_email}>` : previous.from_addr || '')
      html += `<br><div class="gmail_quote"><div style="color: #57606a;">On ${when}, ${who} wrote:</div><blockquote class="gmail_quote" style="margin: 8px 0 0; padding-left: 12px; border-left: 2px solid #d0d7de; color: #57606a;">${quoted}</blockquote></div>`
    }

    // Open tracking: after everything else, so the image is the very last thing in the message.
    if (thread.via !== 'auto') html += openPixel(threadId)

    const attachments = files.flatMap((a) => {
      const content = blobs.get(a.storage_key)
      if (!content) return []
      return [{ filename: a.filename as string, content: Buffer.from(content), contentType: a.mime as string, ...(a.inline ? { cid: cidOf(a) } : {}) }]
    })

    await sendMail(mailbox, {
      to: parseJson<string[]>(thread.to_addrs, []),
      cc: parseJson<string[]>(thread.cc, []),
      bcc: parseJson<string[]>(thread.bcc, []),
      subject: isFirst ? conversation.subject || '(no subject)' : reSubject(conversation.subject || '(no subject)'),
      html: wrapEmailHtml(html),
      messageId: thread.message_id,
      inReplyTo: thread.in_reply_to,
      references: thread.refs ? String(thread.refs).split(/\s+/).filter(Boolean) : [],
      attachments,
      headers: { 'X-Ansa-Conversation': String(conversation.id) },
      fromName: replyFromName(mailbox, thread.via === 'auto' ? null : author?.name),
    })
    finish('sent', null)
  } catch (err) {
    console.error(`[mail] sending thread ${threadId} failed:`, (err as Error).message)
    finish('failed', explainMailError(err))
  }
}

export function queueDelivery(threadId: number) {
  setImmediate(() => void deliverThread(threadId))
}
