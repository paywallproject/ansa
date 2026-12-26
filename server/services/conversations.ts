import { all, allNamed, get, run, tx, now, parseJson, getSetting, setSetting, type SqlValue } from '../db.ts'
import { publish, visitorOnline } from '../events.ts'
import { avatarUrl } from '../auth.ts'
import { mailboxFilterSql, memberOf } from './access.ts'
import { emitAppEvent, type AppEvent } from '../hooks.ts'
import { cleanHtml, htmlToText, previewOf } from '../mail/html.ts'
import { deliverThread, newMessageId, queueDelivery, type MailboxRow } from '../mail/outbound.ts'
import { config } from '../config.ts'
import { AppError, findOrCreateCustomer, getCustomer, isEmail, normEmail } from './customers.ts'
import { notifyAssigned, notifyCustomerReply, notifyMentioned } from './notify.ts'
import { brandName, getWorkspace } from './workspace.ts'
import { attachmentUrl, inlineAttachmentIds } from './attachments.ts'

/**
 * 'waiting' is only used when the workspace turns on four statuses. It means "waiting on us":
 * the customer answered and it is our turn. 'pending' means waiting on the customer.
 */
export type Status = 'active' | 'waiting' | 'pending' | 'closed' | 'spam'
export const STATUSES: Status[] = ['active', 'waiting', 'pending', 'closed', 'spam']
export type Folder = 'unassigned' | 'mine' | 'mentioned' | 'assigned' | 'pending' | 'snoozed' | 'closed' | 'spam' | 'all' | 'open'

export interface Actor {
  userId: number | null
  via: 'web' | 'api' | 'mcp' | 'workflow' | 'email' | 'system' | 'auto' | 'chat'
}

const OPEN = `c.status IN ('active', 'waiting', 'pending')`
/** Open and our turn to act. */
const NEEDS_US = `c.status IN ('active', 'waiting')`
/**
 * Which conversations each folder holds. With four statuses, "waiting on customer" is not our
 * work, so it leaves Unassigned, Mine and Assigned and gets a folder of its own.
 */
function folderSql(folder: Folder): string | undefined {
  const working = getWorkspace().fourStatuses ? NEEDS_US : OPEN
  const folders: Record<Folder, string> = {
    unassigned: `${working} AND c.assignee_id IS NULL AND c.snoozed_until IS NULL`,
    mine: `${working} AND c.assignee_id = :me AND c.snoozed_until IS NULL`,
    mentioned: `${OPEN} AND c.id IN (SELECT conversation_id FROM mentions WHERE user_id = :me)`,
    assigned: `${working} AND c.assignee_id IS NOT NULL AND c.snoozed_until IS NULL`,
    pending: `c.status = 'pending' AND c.snoozed_until IS NULL`,
    snoozed: `${OPEN} AND c.snoozed_until IS NOT NULL`,
    closed: `c.status = 'closed'`,
    spam: `c.status = 'spam'`,
    open: OPEN,
    all: `c.status != 'spam'`,
  }
  return folders[folder]
}

const BASE_SELECT = `
  SELECT c.*, cu.name AS customer_name, cu.email AS customer_email, cu.company AS customer_company,
         u.name AS assignee_name, u.color AS assignee_color, u.avatar_version AS assignee_avatar, m.name AS mailbox_name
  FROM conversations c
  JOIN customers cu ON cu.id = c.customer_id
  JOIN mailboxes m ON m.id = c.mailbox_id
  LEFT JOIN users u ON u.id = c.assignee_id`

function tagsFor(ids: number[]): Map<number, { id: number; name: string; color: string }[]> {
  const map = new Map<number, { id: number; name: string; color: string }[]>()
  if (ids.length === 0) return map
  const rows = all<any>(
    `SELECT ct.conversation_id, t.id, t.name, t.color FROM conversation_tags ct JOIN tags t ON t.id = ct.tag_id
     WHERE ct.conversation_id IN (${ids.map(() => '?').join(',')}) ORDER BY t.name`,
    ...ids,
  )
  for (const row of rows) {
    const list = map.get(row.conversation_id) ?? []
    list.push({ id: row.id, name: row.name, color: row.color })
    map.set(row.conversation_id, list)
  }
  return map
}

function serialize(row: any, tags: { id: number; name: string; color: string }[] = []) {
  return {
    id: row.id as number,
    mailboxId: row.mailbox_id as number,
    mailboxName: row.mailbox_name as string,
    subject: (row.subject as string) || '(no subject)',
    status: row.status as Status,
    preview: row.preview as string,
    /** The newest note, when nothing has been said since: the inbox shows it in place of the preview. */
    notePreview: (row.note_preview as string) || '',
    source: row.source as string,
    customer: { id: row.customer_id as number, name: row.customer_name as string, email: row.customer_email as string, company: row.customer_company as string },
    assignee: row.assignee_id
      ? { id: row.assignee_id as number, name: row.assignee_name as string, color: row.assignee_color as string, avatarUrl: avatarUrl(row.assignee_id, row.assignee_avatar) }
      : null,
    tags,
    cc: parseJson<string[]>(row.cc, []),
    threadCount: row.thread_count as number,
    hasAttachments: !!row.has_attachments,
    snoozedUntil: row.snoozed_until as number | null,
    waitingSince: row.waiting_since as number | null,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
    lastCustomerAt: row.last_customer_at as number | null,
    lastAgentAt: row.last_agent_at as number | null,
    closedAt: row.closed_at as number | null,
  }
}
export type ConversationSummary = ReturnType<typeof serialize>

/** Build an FTS5 query from free text: every word must match, the last one as a prefix. */
export function ftsQuery(q: string): string | null {
  const tokens = q.match(/[\p{L}\p{N}@._+-]+/gu)
  if (!tokens?.length) return null
  return tokens.map((t) => `"${t.replace(/"/g, '')}"*`).join(' ')
}

export interface ListOptions {
  mailboxId?: number
  folder?: Folder
  status?: Status
  assigneeId?: number | null
  customerId?: number
  tag?: string
  q?: string
  sort?: 'recent' | 'oldest' | 'waiting'
  limit?: number
  offset?: number
  me?: number
  /** Only these mailboxes (a teammate with limited access). Null or left out: all. */
  mailboxIds?: number[] | null
}

export function listConversations(opts: ListOptions) {
  const where: string[] = []
  const params: Record<string, string | number | null> = {}
  if (opts.mailboxId) {
    where.push('c.mailbox_id = :mailbox')
    params.mailbox = opts.mailboxId
  }
  const inFolder = opts.folder ? folderSql(opts.folder) : undefined
  if (inFolder) {
    where.push(`(${inFolder})`)
    if (opts.folder === 'mine' || opts.folder === 'mentioned') params.me = opts.me ?? 0
  }
  if (opts.status) {
    where.push('c.status = :status')
    params.status = opts.status
  }
  if (opts.assigneeId === null) where.push('c.assignee_id IS NULL')
  else if (opts.assigneeId !== undefined) {
    where.push('c.assignee_id = :assignee')
    params.assignee = opts.assigneeId
  }
  if (opts.customerId) {
    where.push('c.customer_id = :customer')
    params.customer = opts.customerId
  }
  if (opts.tag) {
    where.push('c.id IN (SELECT ct.conversation_id FROM conversation_tags ct JOIN tags t ON t.id = ct.tag_id WHERE t.name = :tag)')
    params.tag = opts.tag
  }
  const q = opts.q?.trim()
  if (q) {
    const idMatch = /^#?(\d+)$/.exec(q)
    const fts = ftsQuery(q)
    if (idMatch) {
      where.push('c.id = :qid')
      params.qid = Number(idMatch[1])
    } else if (fts) {
      where.push('c.id IN (SELECT rowid FROM search WHERE search MATCH :fts)')
      params.fts = fts
    } else {
      where.push('0')
    }
  }
  const scoped = mailboxFilterSql(opts.mailboxIds)
  if (scoped) where.push(scoped.replace(/^AND /, ''))
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const byTime =
    opts.sort === 'oldest' ? 'c.updated_at ASC' : opts.sort === 'waiting' ? 'c.waiting_since IS NULL, c.waiting_since ASC, c.updated_at DESC' : 'c.updated_at DESC'
  // Pending conversations wait on the customer, not on us: they sink below the rest, as in Help Scout.
  const order = `c.status = 'pending', ${byTime}`
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200)
  const offset = Math.max(opts.offset ?? 0, 0)
  const rows = allNamed(`${BASE_SELECT} ${whereSql} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`, params)
  const total = (allNamed(`SELECT COUNT(*) AS n FROM conversations c ${whereSql}`, params)[0]?.n as number) ?? 0
  const tags = tagsFor(rows.map((r) => r.id))
  // Conversations where the viewer has an unsent draft (from the reply box or MCP draft_reply).
  const drafted = new Set<number>()
  if (opts.me && rows.length) {
    const ids = rows.map((r) => Number(r.id))
    for (const d of all<{ conversation_id: number }>(`SELECT conversation_id FROM drafts WHERE user_id = ? AND conversation_id IN (${ids.map(() => '?').join(',')})`, opts.me, ...ids)) drafted.add(d.conversation_id)
  }
  return { items: rows.map((r) => ({ ...serialize(r, tags.get(r.id)), hasDraft: drafted.has(Number(r.id)) })), total, limit, offset }
}

export function folderCounts(userId: number) {
  const rows = all<any>(
    `SELECT c.mailbox_id AS mailboxId,
       SUM(CASE WHEN ${NEEDS_US} AND c.assignee_id IS NULL AND c.snoozed_until IS NULL THEN 1 ELSE 0 END) AS unassigned,
       SUM(CASE WHEN ${NEEDS_US} AND c.assignee_id = ?1 AND c.snoozed_until IS NULL THEN 1 ELSE 0 END) AS mine,
       SUM(CASE WHEN ${NEEDS_US} AND c.assignee_id IS NOT NULL AND c.snoozed_until IS NULL THEN 1 ELSE 0 END) AS assigned,
       SUM(CASE WHEN ${OPEN} AND c.snoozed_until IS NOT NULL THEN 1 ELSE 0 END) AS snoozed,
       SUM(CASE WHEN c.status = 'spam' THEN 1 ELSE 0 END) AS spam,
       SUM(CASE WHEN ${OPEN} AND c.id IN (SELECT conversation_id FROM mentions WHERE user_id = ?1) THEN 1 ELSE 0 END) AS mentioned
     FROM conversations c GROUP BY c.mailbox_id`,
    userId,
  )
  return rows as { mailboxId: number; unassigned: number; mine: number; assigned: number; snoozed: number; spam: number; mentioned: number }[]
}

function row(id: number): any {
  const r = get<any>(`${BASE_SELECT} WHERE c.id = ?`, id)
  if (!r) throw new AppError('Conversation not found.', 404)
  return r
}

export function getSummary(id: number): ConversationSummary {
  return serialize(row(id), tagsFor([id]).get(id))
}

export interface Reaction {
  emoji: string
  users: { id: number; name: string }[]
}

function serializeThread(t: any, attachments: any[], reactions: Reaction[] = []) {
  return {
    id: t.id as number,
    type: t.type as 'customer' | 'reply' | 'note' | 'event',
    author:
      t.type === 'customer'
        ? { kind: 'customer' as const, id: t.customer_id as number, name: (t.customer_name as string) || t.from_addr, email: (t.customer_email as string) || t.from_addr }
        : t.user_id
          ? { kind: 'user' as const, id: t.user_id as number, name: t.user_name as string, color: t.user_color as string, avatarUrl: avatarUrl(t.user_id, t.user_avatar) }
          : { kind: 'system' as const, name: t.via === 'auto' ? 'Auto reply' : t.via === 'workflow' ? 'Workflow' : brandName() },
    bodyHtml: t.body_html as string,
    hasQuoted: !!t.body_full_html,
    from: t.from_addr as string,
    to: parseJson<string[]>(t.to_addrs, []),
    cc: parseJson<string[]>(t.cc, []),
    bcc: parseJson<string[]>(t.bcc, []),
    // A reply in its undo window is on its way, as far as anyone looking can tell.
    state: (t.state === 'scheduled' && undoOf(t.event) ? 'sending' : t.state) as 'sent' | 'sending' | 'failed' | 'scheduled',
    /** Until when its writer can still take a reply back (Undo, right after sending). Null otherwise. */
    undoUntil: t.state === 'scheduled' ? (undoOf(t.event)?.until ?? null) : null,
    /** When a scheduled reply goes out. Null once it is sent, or while it is held back. */
    sendAt: t.state === 'scheduled' && undoOf(t.event) ? null : ((t.send_at as number | null) ?? null),
    error: t.error as string | null,
    event: parseJson<Record<string, any> | null>(t.event, null),
    via: t.via as string,
    /** The email as it arrived is kept: "Show original" can show it. */
    hasOriginal: !!t.raw_key,
    /** Open tracking: when the customer first viewed this reply, and how many times. */
    openedAt: (t.opened_at as number | null) ?? null,
    openCount: (t.open_count as number) ?? 0,
    /** The image was loaded but not counted (right after sending, by a scanner). With the last load, for "why no view?". */
    openScans: (t.open_scans as number) ?? 0,
    openLastAt: (t.open_last_at as number | null) ?? null,
    openLastAgent: (t.open_last_agent as string | null) ?? null,
    createdAt: t.created_at as number,
    /** When a note was last edited. Null if it never was. */
    editedAt: (t.edited_at as number | null) ?? null,
    /** Emoji reactions on a note, in the order each emoji was first used. */
    reactions,
    attachments: attachments.map((a) => ({
      id: a.id as number,
      filename: a.filename as string,
      mime: a.mime as string,
      size: a.size as number,
      inline: !!a.inline,
      url: `/api/attachments/${a.id}/${encodeURIComponent(a.filename)}`,
    })),
  }
}
export type ThreadView = ReturnType<typeof serializeThread>

export function listThreads(conversationId: number): ThreadView[] {
  const threads = all<any>(
    `SELECT t.*, u.name AS user_name, u.color AS user_color, u.avatar_version AS user_avatar, c.name AS customer_name, c.email AS customer_email
     FROM threads t LEFT JOIN users u ON u.id = t.user_id LEFT JOIN customers c ON c.id = t.customer_id
     WHERE t.conversation_id = ? ORDER BY t.created_at, t.id`,
    conversationId,
  )
  const attachments = all<any>(
    'SELECT a.* FROM attachments a JOIN threads t ON t.id = a.thread_id WHERE t.conversation_id = ? ORDER BY a.id',
    conversationId,
  )
  const reactions = reactionsFor(conversationId)
  return threads.map((t) => serializeThread(t, attachments.filter((a) => a.thread_id === t.id), reactions.get(t.id)))
}

/** Reactions on a conversation's notes, by thread. */
function reactionsFor(conversationId: number): Map<number, Reaction[]> {
  const rows = all<{ thread_id: number; emoji: string; user_id: number; name: string }>(
    `SELECT r.thread_id, r.emoji, r.user_id, u.name FROM reactions r JOIN threads t ON t.id = r.thread_id JOIN users u ON u.id = r.user_id
     WHERE t.conversation_id = ? ORDER BY r.created_at, r.rowid`,
    conversationId,
  )
  const out = new Map<number, Reaction[]>()
  for (const r of rows) {
    const list = out.get(r.thread_id) ?? []
    let entry = list.find((e) => e.emoji === r.emoji)
    if (!entry) list.push((entry = { emoji: r.emoji, users: [] }))
    entry.users.push({ id: r.user_id, name: r.name })
    out.set(r.thread_id, list)
  }
  return out
}

export function getConversation(id: number, opts: { userId?: number; mailboxIds?: number[] | null } = {}) {
  const summary = getSummary(id)
  const customer = getCustomer(summary.customer.id)
  const history = listConversations({ customerId: customer.id, limit: 8, mailboxIds: opts.mailboxIds })
  const previous = history.items.filter((c) => c.id !== id)
  const draft = opts.userId ? get<any>('SELECT kind, body_html, attachment_ids, updated_at FROM drafts WHERE conversation_id = ? AND user_id = ?', id, opts.userId) : undefined
  return {
    ...summary,
    customer,
    threads: listThreads(id),
    previousConversations: previous.map((c) => ({ id: c.id, subject: c.subject, status: c.status, updatedAt: c.updatedAt })),
    /** All of the customer's conversations this user can see, this one included: the list above stops at a few. */
    conversationCount: history.total,
    draft: draft
      ? { kind: draft.kind as 'reply' | 'note', bodyHtml: draft.body_html as string, attachments: draftFiles(parseJson<number[]>(draft.attachment_ids, [])), updatedAt: draft.updated_at as number }
      : null,
    /** Live chat only: the visitor has the chat open, so a reply reaches them there instead of by email. */
    visitorOnline: summary.source === 'chat' ? visitorOnline(id) : null,
    url: `${config.appUrl}/c/${id}`,
  }
}

export function getQuotedHtml(threadId: number): string {
  const t = get<{ body_full_html: string | null; body_html: string }>('SELECT body_full_html, body_html FROM threads WHERE id = ?', threadId)
  if (!t) throw new AppError('Message not found.', 404)
  return t.body_full_html || t.body_html
}

export function reindex(conversationId: number) {
  const c = get<any>('SELECT c.subject, cu.name, cu.email, cu.company FROM conversations c JOIN customers cu ON cu.id = c.customer_id WHERE c.id = ?', conversationId)
  run('DELETE FROM search WHERE rowid = ?', conversationId)
  if (!c) return
  const body = all<{ body_text: string }>(`SELECT body_text FROM threads WHERE conversation_id = ? AND type != 'event' ORDER BY id`, conversationId)
    .map((t) => t.body_text)
    .join('\n')
    .slice(0, 200_000)
  run('INSERT INTO search (rowid, subject, body, customer) VALUES (?, ?, ?, ?)', conversationId, c.subject, body, `${c.name} ${c.email} ${c.company}`)
}

function touch(conversationId: number, mailboxId: number, reason: string, actor: Actor) {
  // The source lets browsers tell a live chat from email, for chat notifications, without asking again.
  const source = get<{ source: string }>('SELECT source FROM conversations WHERE id = ?', conversationId)?.source
  publish({ type: 'conversation', id: conversationId, mailboxId, reason, actorId: actor.userId, source })
}

/** Tell apps about a reply or note. A conversation that starts with one also counts as created. */
function announceAgentThread(event: 'conversation.agent_replied' | 'conversation.note_added', conversationId: number, threadId: number, historical: boolean) {
  const first = (get<{ n: number }>('SELECT thread_count AS n FROM conversations WHERE id = ?', conversationId)?.n ?? 0) <= 1
  if (first) emitAppEvent('conversation.created', conversationId, { threadId, historical })
  emitAppEvent(event, conversationId, { threadId, historical })
}

function addEvent(conversationId: number, actor: Actor, event: Record<string, unknown>, at = now()): number {
  return run(
    `INSERT INTO threads (conversation_id, type, user_id, event, via, created_at) VALUES (?, 'event', ?, ?, ?, ?)`,
    conversationId,
    actor.userId,
    JSON.stringify(event),
    actor.via,
    at,
  ).id
}

/** Say in a conversation's timeline that one of its messages was forwarded, and where to find that. */
export function recordForward(threadId: number, forwardId: number, actor: Actor) {
  const from = get<{ id: number; mailbox_id: number }>('SELECT c.id, c.mailbox_id FROM conversations c JOIN threads t ON t.conversation_id = c.id WHERE t.id = ?', threadId)!
  const to = get<{ email: string }>('SELECT cu.email FROM customers cu JOIN conversations c ON c.customer_id = cu.id WHERE c.id = ?', forwardId)!.email
  addEvent(from.id, actor, { kind: 'forwarded', to, conversationId: forwardId })
  touch(from.id, from.mailbox_id, 'updated', actor)
}

/**
 * Put uploaded files on a new message. Images its body shows become inline files of the message (sent as
 * parts of the email, not listed as attachments); the rest are attached files.
 */
function attach(threadId: number, conversationId: number, attachmentIds: number[] | undefined, bodyHtml: string) {
  for (const id of inlineAttachmentIds(bodyHtml)) run(`UPDATE attachments SET thread_id = ?, inline = 1 WHERE id = ? AND thread_id IS NULL AND mime LIKE 'image/%'`, threadId, id)
  if (!attachmentIds?.length) return
  for (const id of attachmentIds) run('UPDATE attachments SET thread_id = ? WHERE id = ? AND thread_id IS NULL', threadId, id)
  run('UPDATE conversations SET has_attachments = 1 WHERE id = ?', conversationId)
}

/** Whether a body says nothing: no text and no image. */
const blank = (html: string, text: string) => !text.trim() && !/<img\b/i.test(html)

const cleanList = (list: unknown): string[] =>
  Array.isArray(list) ? [...new Set(list.map((e) => String(e)).filter(isEmail).map(normEmail))] : []

// ---------------------------------------------------------------------------------------------
// Writing threads
// ---------------------------------------------------------------------------------------------

/** Who a reply to this email copies: everyone else it went to, To and Cc alike, as reply-all does. Not the sender, and not us (our mailboxes or teammates). */
export function othersOnEmail(from: string, to: string[], cc: string[]): string[] {
  const ours = new Set(all<{ email: string }>('SELECT email FROM mailboxes UNION SELECT email FROM users').map((r) => r.email.toLowerCase()))
  const sender = from.toLowerCase()
  return [...new Set([...to, ...cc].map((a) => String(a).toLowerCase()))].filter((a) => isEmail(a) && a !== sender && !ours.has(a))
}

/**
 * Once: open conversations where the customer wrote last get their reply Cc from that email, as new mail now does.
 * Row by row, so one odd row is skipped rather than stopping the rest, and a failure never keeps the app from starting.
 */
export function backfillReplyCc() {
  const DONE = 'backfill_reply_cc'
  try {
    if (getSetting(DONE, false)) return
    const rows = all<{ id: number; cc: string; tid: number | null; last_reply: number | null }>(
      `SELECT c.id, c.cc,
         (SELECT t.id FROM threads t WHERE t.conversation_id = c.id AND t.type = 'customer' AND t.via = 'email' ORDER BY t.created_at DESC, t.id DESC LIMIT 1) AS tid,
         (SELECT MAX(r.created_at) FROM threads r WHERE r.conversation_id = c.id AND r.type = 'reply') AS last_reply
       FROM conversations c WHERE c.status IN ('active', 'waiting', 'pending')`,
    )
    let changed = 0
    for (const row of rows) {
      try {
        if (!row.tid) continue
        const t = get<{ from_addr: string; to_addrs: string; cc: string; created_at: number }>('SELECT from_addr, to_addrs, cc, created_at FROM threads WHERE id = ?', row.tid)
        if (!t || (row.last_reply != null && row.last_reply >= t.created_at)) continue
        const list = (v: string) => { const x = parseJson<unknown>(v, []); return Array.isArray(x) ? x.map(String) : [] }
        const cc = othersOnEmail(t.from_addr || '', list(t.to_addrs), list(t.cc))
        if (JSON.stringify(cc) === row.cc) continue
        run('UPDATE conversations SET cc = ? WHERE id = ?', JSON.stringify(cc), row.id)
        changed++
      } catch (err) {
        console.warn(`[backfill] reply cc skipped conversation ${row.id}:`, (err as Error).message)
      }
    }
    setSetting(DONE, true)
    console.log(`[backfill] reply cc set on ${changed} conversation${changed === 1 ? '' : 's'}`)
  } catch (err) {
    console.warn('[backfill] reply cc did not run:', (err as Error).message)
  }
}

export interface CustomerMessageInput {
  customerId: number
  bodyHtml: string
  bodyFullHtml?: string | null
  bodyText?: string
  from?: string
  to?: string[]
  cc?: string[]
  /** Who a reply copies: everyone else this email went to, on its To or Cc line. Replaces the conversation's Cc, as reply-all would. */
  replyCc?: string[]
  messageId?: string | null
  inReplyTo?: string | null
  refs?: string | null
  createdAt?: number
  /** Imported old mail: keep its date and do not notify anyone. */
  historical?: boolean
  via?: Actor['via']
}

/** A message from the customer. Reopens the conversation. Returns the new thread id. */
export function addCustomerMessage(conversationId: number, input: CustomerMessageInput): number {
  const at = input.createdAt ?? now()
  const text = input.bodyText ?? htmlToText(input.bodyHtml)
  const threadId = tx(() => {
    const conv = get<any>('SELECT * FROM conversations WHERE id = ?', conversationId)
    if (!conv) throw new AppError('Conversation not found.', 404)
    const { id } = run(
      `INSERT INTO threads (conversation_id, type, customer_id, body_html, body_full_html, body_text, from_addr, to_addrs, cc, message_id, in_reply_to, refs, via, created_at)
       VALUES (?, 'customer', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      conversationId,
      input.customerId,
      input.bodyHtml,
      input.bodyFullHtml ?? null,
      text,
      input.from ?? '',
      JSON.stringify(input.to ?? []),
      JSON.stringify(input.cc ?? []),
      input.messageId ?? null,
      input.inReplyTo ?? null,
      input.refs ?? null,
      input.via ?? 'email',
      at,
    )
    // A teammate who left must not keep conversations that come back to life.
    const assigneeGone = conv.assignee_id && !get('SELECT 1 FROM users WHERE id = ? AND disabled = 0', conv.assignee_id)
    if (assigneeGone) run('UPDATE conversations SET assignee_id = NULL WHERE id = ?', conversationId)
    run(
      `UPDATE conversations SET status = CASE WHEN status = 'spam' THEN 'spam' ELSE ? END, snoozed_until = NULL, closed_at = NULL, closed_by = NULL,
         preview = ?, note_preview = '', thread_count = thread_count + 1, last_customer_at = ?, waiting_since = COALESCE(waiting_since, ?), updated_at = ? WHERE id = ?`,
      // With four statuses, an answer from the customer puts the conversation on our side. A first message stays "active".
      getWorkspace().fourStatuses && conv.thread_count > 0 ? 'waiting' : 'active',
      previewOf(text),
      at,
      at,
      at,
      conversationId,
    )
    if (input.replyCc) run('UPDATE conversations SET cc = ? WHERE id = ?', JSON.stringify(cleanList(input.replyCc)), conversationId)
    holdScheduled(conversationId)
    reindex(conversationId)
    return id
  })
  const conv = get<any>('SELECT mailbox_id, thread_count, assignee_id FROM conversations WHERE id = ?', conversationId)
  touch(conversationId, conv.mailbox_id, conv.thread_count <= 1 ? 'created' : 'customer_reply', { userId: null, via: 'email' })
  emitAppEvent(conv.thread_count <= 1 ? 'conversation.created' : 'conversation.customer_replied', conversationId, { threadId, historical: input.historical })
  if (conv.thread_count > 1 && conv.assignee_id && !input.historical && input.via !== 'chat') notifyCustomerReply(conversationId)
  return threadId
}

export interface ReplyInput {
  bodyHtml: string
  to?: string[]
  cc?: string[]
  bcc?: string[]
  status?: Status
  attachmentIds?: number[]
  createdAt?: number
  /** Skip SMTP delivery (imports and demo data). */
  skipDelivery?: boolean
  /** Send later: hold the reply until this time. */
  sendAt?: number
  /** With sendAt: do not send if the customer writes first. */
  ifNoReply?: boolean
  /** Who the conversation goes to once this is sent (null: nobody). Left out, the mailbox's setting decides. */
  assigneeId?: number | null
  /** Hold the email for a few seconds, so its writer can take it back (Undo, as in Help Scout). */
  undoable?: boolean
}

/** How long a reply waits before it goes out, so it can be taken back. The app's Undo shows for less than this. */
export const UNDO_MS = 10_000

/** What a reply in its undo window remembers, to put the conversation back as it was. */
interface UndoState {
  until: number
  /** The conversation's fields before the reply changed them. */
  prev: Record<string, SqlValue>
  /** Timeline events the reply added (an assignment). */
  events: number[]
}
const UNDO_FIELDS = ['status', 'assignee_id', 'snoozed_until', 'cc', 'preview', 'note_preview', 'last_agent_at', 'first_reply_at', 'waiting_since', 'closed_at', 'closed_by', 'updated_at'] as const
const undoOf = (event: unknown): UndoState | null => parseJson<{ undo?: UndoState } | null>(event as string, null)?.undo ?? null

/** A conversation can only be assigned to someone who can see its mailbox. */
function assertMember(userId: number, mailboxId: number) {
  if (memberOf(userId, mailboxId)) return
  const name = get<{ name: string }>('SELECT name FROM users WHERE id = ?', userId)?.name ?? 'That teammate'
  throw new AppError(`${name} does not have access to this mailbox. An admin can change that in Settings → Team.`)
}

/** Who owns a conversation after a reply: an explicit choice wins, otherwise the mailbox's setting decides. */
function assigneeAfterReply(current: number | null, mailbox: MailboxRow, input: ReplyInput, actor: Actor): number | null {
  if (input.assigneeId !== undefined) {
    if (input.assigneeId !== null && !get('SELECT 1 FROM users WHERE id = ? AND disabled = 0', input.assigneeId)) throw new AppError('That teammate does not exist.', 404)
    if (input.assigneeId !== null) assertMember(input.assigneeId, mailbox.id)
    return input.assigneeId
  }
  if (mailbox.assign_after_reply === 'replier' && actor.userId && memberOf(actor.userId, mailbox.id)) return actor.userId
  return current
}

/** What a sent reply does to its conversation: status, assignee and the timers reports use. */
function markReplied(conversationId: number, r: { status: Status; assignee: number | null; cc: string[]; text: string; at: number; closedBy: number | null }) {
  run(
    `UPDATE conversations SET status = ?, assignee_id = ?, snoozed_until = NULL, cc = ?, preview = ?, note_preview = '', thread_count = thread_count + 1,
       last_agent_at = ?, first_reply_at = COALESCE(first_reply_at, ?), waiting_since = NULL, updated_at = ?,
       closed_at = CASE WHEN ? = 'closed' THEN ? ELSE NULL END, closed_by = CASE WHEN ? = 'closed' THEN ? ELSE NULL END
     WHERE id = ?`,
    r.status,
    r.assignee,
    JSON.stringify(r.cc),
    previewOf(r.text),
    r.at,
    r.at,
    r.at,
    r.status,
    r.at,
    r.status,
    r.closedBy,
    conversationId,
  )
}

/** The newest message that really went out or came in: what the next reply answers. */
const lastMailOf = (conversationId: number) =>
  get<any>(`SELECT message_id, refs FROM threads WHERE conversation_id = ? AND message_id IS NOT NULL AND state != 'scheduled' ORDER BY id DESC LIMIT 1`, conversationId)
const refsAfter = (last: any) => (last ? [...String(last.refs || '').split(/\s+/).filter(Boolean), last.message_id].slice(-20).join(' ') : null)

/** A reply from an agent to the customer. Sends the email in the background. */
export function addReply(conversationId: number, input: ReplyInput, actor: Actor): number {
  const bodyHtml = cleanHtml(input.bodyHtml)
  const text = htmlToText(bodyHtml)
  if (blank(bodyHtml, text) && !input.attachmentIds?.length) throw new AppError('Write a reply before sending.')
  const at = input.createdAt ?? now()
  // A time that has passed, or is seconds away, means "send now".
  const sendAt = input.sendAt && input.sendAt > now() + 30_000 && actor.via !== 'auto' ? input.sendAt : null
  if (sendAt && sendAt > now() + 366 * 86_400_000) throw new AppError('Choose a time within the next year.')
  let mailboxId = 0
  let inChat = false
  let held = false
  const after: { assigned?: { from: number | null; to: number | null; toName: string | null } } = {}
  const threadId = tx(() => {
    const conv = get<any>('SELECT c.*, cu.email AS customer_email FROM conversations c JOIN customers cu ON cu.id = c.customer_id WHERE c.id = ?', conversationId)
    if (!conv) throw new AppError('Conversation not found.', 404)
    const mailbox = get<MailboxRow>('SELECT * FROM mailboxes WHERE id = ?', conv.mailbox_id)!
    mailboxId = mailbox.id
    const to = cleanList(input.to)
    if (to.length === 0) to.push(conv.customer_email)
    const cc = input.cc ? cleanList(input.cc) : parseJson<string[]>(conv.cc, [])
    const last = lastMailOf(conversationId)
    const refs = refsAfter(last)
    const status: Status = input.status && STATUSES.includes(input.status) ? input.status : 'closed'
    const assignee = actor.via === 'auto' ? conv.assignee_id : assigneeAfterReply(conv.assignee_id, mailbox, input, actor)
    // A live chat reply reaches the visitor in the widget while they are there. Once they have left, it goes by email.
    const channel = conv.source === 'chat' && !sendAt ? (visitorOnline(conversationId) ? 'chat' : 'email') : null
    if (channel === 'chat') inChat = true
    // A live chat answer goes at once; an email can wait a moment to be taken back.
    held = !!input.undoable && !sendAt && !inChat && !input.skipDelivery && actor.via !== 'auto' && !!actor.userId
    const undo: UndoState | null = held ? { until: at + UNDO_MS, prev: Object.fromEntries(UNDO_FIELDS.map((f) => [f, conv[f] ?? null])), events: [] } : null
    const { id } = run(
      `INSERT INTO threads (conversation_id, type, user_id, body_html, body_text, from_addr, to_addrs, cc, bcc, message_id, in_reply_to, refs, state, event, via, created_at, send_at)
       VALUES (?, 'reply', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      conversationId,
      actor.userId,
      bodyHtml,
      text,
      mailbox.email,
      JSON.stringify(to),
      JSON.stringify(cc),
      JSON.stringify(cleanList(input.bcc)),
      newMessageId(mailbox.email),
      last?.message_id ?? null,
      refs,
      sendAt || undo ? 'scheduled' : input.skipDelivery || config.mailDisabled || channel === 'chat' ? 'sent' : 'sending',
      JSON.stringify(sendAt ? { status, ifNoReply: !!input.ifNoReply } : channel ? { status, channel } : { status }),
      actor.via,
      at,
      sendAt ?? (undo ? undo.until : null),
    )
    attach(id, conversationId, input.attachmentIds, bodyHtml)
    if (assignee !== conv.assignee_id && actor.via !== 'auto') {
      // Taking an unassigned conversation by answering it is routine; any other change is shown in the timeline.
      const quiet = conv.assignee_id === null && assignee === actor.userId
      const name = assignee === null ? null : (get<{ name: string }>('SELECT name FROM users WHERE id = ?', assignee)?.name ?? null)
      if (!quiet) {
        const eventId = addEvent(conversationId, actor, { kind: 'assigned', to: assignee, toName: name }, at)
        undo?.events.push(eventId)
      }
      after.assigned = { from: conv.assignee_id, to: assignee, toName: name }
    }
    if (sendAt) {
      // Nothing went to the customer yet, so the status and the timers stay as they are until it does.
      run('UPDATE conversations SET thread_count = thread_count + 1, assignee_id = ?, updated_at = ? WHERE id = ?', assignee, at, conversationId)
      if (actor.userId) run('DELETE FROM drafts WHERE conversation_id = ? AND user_id = ?', conversationId, actor.userId)
      reindex(conversationId)
      return id
    }
    if (actor.via === 'auto') {
      // An automatic acknowledgement is not a real answer: leave status, assignee and timers alone.
      run('UPDATE conversations SET thread_count = thread_count + 1 WHERE id = ?', conversationId)
      return id
    }
    markReplied(conversationId, { status, assignee, cc, text, at, closedBy: actor.userId })
    if (undo) run('UPDATE threads SET event = ? WHERE id = ?', JSON.stringify({ status, undo }), id)
    if (actor.userId) run('DELETE FROM drafts WHERE conversation_id = ? AND user_id = ?', conversationId, actor.userId)
    reindex(conversationId)
    return id
  })
  const { assigned } = after
  if (assigned) {
    emitAppEvent('conversation.assigned', conversationId, { change: { ...assigned, by: actor.via } })
    if (assigned.to !== null && assigned.to !== actor.userId) notifyAssigned(conversationId, assigned.to, actor.userId)
  }
  if (sendAt) {
    touch(conversationId, mailboxId, 'updated', actor)
    return threadId
  }
  touch(conversationId, mailboxId, 'reply', actor)
  if (held) {
    // Apps hear of it, and the email goes, once the undo window has passed. The timer is the quick way;
    // the regular check (or the alarm, on Cloudflare) sends it if this process is gone by then.
    const timer = setTimeout(() => void dispatchScheduled().catch((err) => console.error('[undo send]', err)), UNDO_MS + 100) as { unref?: () => void }
    timer.unref?.()
    return threadId
  }
  announceAgentThread('conversation.agent_replied', conversationId, threadId, input.createdAt !== undefined)
  if (!input.skipDelivery && !config.mailDisabled && !inChat) queueDelivery(threadId)
  return threadId
}

const scheduledThread = (threadId: number) => {
  const t = get<any>(`SELECT * FROM threads WHERE id = ? AND type = 'reply' AND state = 'scheduled'`, threadId)
  if (!t) throw new AppError('That reply is not waiting to be sent.')
  return t
}

/**
 * Release a scheduled reply: from now on it is an ordinary reply, written at this moment.
 * The caller delivers it. Returns false when mail is off and there is nothing to deliver.
 */
function releaseScheduled(threadId: number, actor: Actor): boolean {
  let mailboxId = 0
  let conversationId = 0
  tx(() => {
    const t = scheduledThread(threadId)
    const conv = get<any>('SELECT * FROM conversations WHERE id = ?', t.conversation_id)
    conversationId = conv.id
    mailboxId = conv.mailbox_id
    const at = now()
    const event = parseJson<{ status?: Status }>(t.event, {})
    const status: Status = event.status && STATUSES.includes(event.status) ? event.status : 'closed'
    if (undoOf(t.event)) {
      // The undo window passed: the conversation already shows the reply, so only the email is left to send.
      run(`UPDATE threads SET state = ?, send_at = NULL, event = ? WHERE id = ?`, config.mailDisabled ? 'sent' : 'sending', JSON.stringify({ status }), threadId)
      return
    }
    // Answer the newest message, which may have arrived after this reply was written.
    const last = lastMailOf(conv.id)
    run(
      `UPDATE threads SET state = ?, send_at = NULL, created_at = ?, in_reply_to = ?, refs = ?, event = ? WHERE id = ?`,
      config.mailDisabled ? 'sent' : 'sending',
      at,
      last?.message_id ?? null,
      refsAfter(last),
      JSON.stringify({ status }),
      threadId,
    )
    // The thread was counted when it was scheduled.
    run('UPDATE conversations SET thread_count = thread_count - 1 WHERE id = ?', conv.id)
    // The assignee was settled when the reply was scheduled, and may have been changed by hand since.
    markReplied(conv.id, { status, assignee: conv.assignee_id, cc: parseJson<string[]>(t.cc, []), text: t.body_text, at, closedBy: t.user_id })
    reindex(conv.id)
  })
  touch(conversationId, mailboxId, 'reply', actor)
  announceAgentThread('conversation.agent_replied', conversationId, threadId, false)
  return !config.mailDisabled
}

/** Send a scheduled reply now, without waiting for its time. */
export function sendScheduledNow(threadId: number, actor: Actor) {
  if (releaseScheduled(threadId, actor)) queueDelivery(threadId)
}

/**
 * Take a scheduled reply back. Its text and files return to the writer as a draft (unless they have one there
 * already: then its files are removed). Returns the storage keys of removed files, for the caller to delete.
 */
export function cancelScheduled(threadId: number, actor: Actor): string[] {
  const t = scheduledThread(threadId)
  if (undoOf(t.event)) return undoReply(threadId, actor)
  return takeBack(t, actor)
}

/**
 * Undo a reply just sent, before its email goes: the conversation is put back as it was (status, assignee,
 * timers), and the text returns to the reply box. Only its writer can, and only for a few seconds.
 * Returns the storage keys of removed files, for the caller to delete.
 */
export function undoReply(threadId: number, actor: Actor): string[] {
  const t = get<any>(`SELECT * FROM threads WHERE id = ? AND type = 'reply'`, threadId)
  if (!t) throw new AppError('Reply not found.', 404)
  const undo = t.state === 'scheduled' ? undoOf(t.event) : null
  if (!undo) throw new AppError('Too late to undo: the reply has been sent.')
  if (t.user_id !== actor.userId) throw new AppError('Only the person who sent this reply can undo it.', 403)
  return takeBack(t, actor, () => {
    const fields = UNDO_FIELDS.filter((f) => f in undo.prev)
    run(`UPDATE conversations SET ${fields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`, ...fields.map((f) => undo.prev[f]), t.conversation_id)
    for (const id of undo.events) run(`DELETE FROM threads WHERE id = ? AND type = 'event'`, id)
  })
}

/** Remove a reply that has not gone out, and give its text and files back to its writer as a draft. */
function takeBack(t: any, actor: Actor, restore?: () => void): string[] {
  const threadId = t.id as number
  const conv = get<any>('SELECT mailbox_id FROM conversations WHERE id = ?', t.conversation_id)
  const removed = tx(() => {
    const files = all<{ id: number; inline: number; storage_key: string }>('SELECT id, inline, storage_key FROM attachments WHERE thread_id = ?', threadId)
    const drafted =
      !!t.user_id &&
      run(
        `INSERT INTO drafts (conversation_id, user_id, kind, body_html, attachment_ids, updated_at) VALUES (?, ?, 'reply', ?, ?, ?) ON CONFLICT(conversation_id, user_id) DO NOTHING`,
        t.conversation_id,
        t.user_id,
        t.body_html,
        JSON.stringify(files.filter((f) => !f.inline).map((f) => f.id)),
        now(),
      ).changes > 0
    // Back in the draft, the files are unsent uploads of its writer again, so they outlive the thread.
    if (drafted) run('UPDATE attachments SET thread_id = NULL, inline = 0, uploaded_by = ? WHERE thread_id = ?', t.user_id, threadId)
    run('DELETE FROM threads WHERE id = ?', threadId)
    run('UPDATE conversations SET thread_count = MAX(0, thread_count - 1), updated_at = ? WHERE id = ?', now(), t.conversation_id)
    restore?.()
    reindex(t.conversation_id)
    return drafted ? [] : files.map((f) => f.storage_key)
  })
  touch(t.conversation_id, conv.mailbox_id, 'updated', actor)
  return removed
}

/** The customer wrote: hold back replies that were to go out only if they stayed quiet. */
function holdScheduled(conversationId: number) {
  for (const t of all<any>(`SELECT id, event FROM threads WHERE conversation_id = ? AND state = 'scheduled' AND send_at IS NOT NULL`, conversationId)) {
    const event = parseJson<Record<string, unknown>>(t.event, {})
    if (event.ifNoReply) run('UPDATE threads SET send_at = NULL, event = ? WHERE id = ?', JSON.stringify({ ...event, held: true }), t.id)
  }
}

/** Send every scheduled reply whose time has come. Runs on a timer, and waits for the deliveries. */
export async function dispatchScheduled() {
  const due = all<{ id: number }>(`SELECT id FROM threads WHERE state = 'scheduled' AND send_at IS NOT NULL AND send_at <= ? ORDER BY send_at LIMIT 20`, now())
  for (const { id } of due) {
    try {
      if (releaseScheduled(id, { userId: null, via: 'system' })) await deliverThread(id)
    } catch (err) {
      console.error(`[send later] thread ${id}:`, (err as Error).message)
    }
  }
}

/** When the next scheduled reply is due, for platforms that must set an alarm. */
export const nextScheduledAt = () => get<{ at: number | null }>(`SELECT MIN(send_at) AS at FROM threads WHERE state = 'scheduled' AND send_at IS NOT NULL`)?.at ?? null

export interface NoteInput {
  bodyHtml: string
  attachmentIds?: number[]
  createdAt?: number
}

/** An internal note. Customers never see it. */
export function addNote(conversationId: number, input: NoteInput, actor: Actor): number {
  const bodyHtml = cleanHtml(input.bodyHtml)
  const text = htmlToText(bodyHtml)
  if (blank(bodyHtml, text) && !input.attachmentIds?.length) throw new AppError('Write a note before saving.')
  const at = input.createdAt ?? now()
  let mailboxId = 0
  const threadId = tx(() => {
    const conv = get<any>('SELECT mailbox_id FROM conversations WHERE id = ?', conversationId)
    if (!conv) throw new AppError('Conversation not found.', 404)
    mailboxId = conv.mailbox_id
    const { id } = run(
      `INSERT INTO threads (conversation_id, type, user_id, body_html, body_text, via, created_at) VALUES (?, 'note', ?, ?, ?, ?, ?)`,
      conversationId,
      actor.userId,
      bodyHtml,
      text,
      actor.via,
      at,
    )
    attach(id, conversationId, input.attachmentIds, bodyHtml)
    run('UPDATE conversations SET thread_count = thread_count + 1, updated_at = ? WHERE id = ?', at, conversationId)
    // The inbox shows the note, unless an imported note is older than a message already there.
    run(
      `UPDATE conversations SET note_preview = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM threads WHERE conversation_id = ? AND type IN ('customer', 'reply') AND created_at > ?)`,
      previewOf(text) || 'Attached a file',
      conversationId,
      conversationId,
      at,
    )
    if (actor.userId) run(`DELETE FROM drafts WHERE conversation_id = ? AND user_id = ? AND kind = 'note'`, conversationId, actor.userId)
    reindex(conversationId)
    return id
  })
  const mentioned = input.createdAt === undefined ? recordMentions(conversationId, threadId, text, actor.userId) : []
  touch(conversationId, mailboxId, 'note', actor)
  for (const userId of mentioned) notifyMentioned(conversationId, userId, actor.userId)
  announceAgentThread('conversation.note_added', conversationId, threadId, input.createdAt !== undefined)
  return threadId
}

/**
 * Fold one customer into another: the same person wrote from two addresses.
 * Conversations, messages and addresses move to the target. Empty profile fields are filled from the source.
 */
export function mergeCustomers(targetId: number, sourceId: number) {
  if (targetId === sourceId) return
  const target = getCustomer(targetId)
  const source = getCustomer(sourceId)
  tx(() => {
    const moved = all<{ id: number }>('SELECT id FROM conversations WHERE customer_id = ?', sourceId)
    run('UPDATE conversations SET customer_id = ? WHERE customer_id = ?', targetId, sourceId)
    run('UPDATE threads SET customer_id = ? WHERE customer_id = ?', targetId, sourceId)
    run('UPDATE customer_emails SET customer_id = ? WHERE customer_id = ?', targetId, sourceId)
    for (const field of ['company', 'title', 'phone', 'location'] as const) {
      if (!target[field] && source[field]) run(`UPDATE customers SET ${field} = ? WHERE id = ?`, source[field], targetId)
    }
    if (source.notes.trim()) run('UPDATE customers SET notes = ? WHERE id = ?', [target.notes.trim(), source.notes.trim()].filter(Boolean).join('\n\n').slice(0, 5000), targetId)
    run('DELETE FROM customers WHERE id = ?', sourceId)
    // The customer's name is part of the search index.
    for (const { id } of moved) reindex(id)
  })
  publish({ type: 'refresh', scope: 'customers' })
}

/**
 * Find "@Full Name" in a note and remember who was mentioned. Returns the teammates to tell.
 * This always works. The workspace setting only decides if the Mentioned folder is shown.
 */
function recordMentions(conversationId: number, threadId: number, text: string, authorId: number | null): number[] {
  if (!text.includes('@')) return []
  const lower = text.toLowerCase()
  const mailboxId = get<{ mailbox_id: number }>('SELECT mailbox_id FROM conversations WHERE id = ?', conversationId)?.mailbox_id ?? 0
  // Someone who cannot see the mailbox cannot be mentioned in it.
  const users = all<{ id: number; name: string }>('SELECT id, name FROM users WHERE disabled = 0').filter((u) => memberOf(u.id, mailboxId))
  // Longest names first, so "@Ann Lee" is not also counted for a teammate called "Ann".
  const found = new Set<number>()
  let rest = lower
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  for (const user of [...users].sort((a, b) => b.name.length - a.name.length)) {
    if (!user.name.trim()) continue
    // "@" must start a word and the name must end one: "team@riza.com" and "@Rizal" do not mention "Riza".
    const pattern = new RegExp(`(^|[^\\p{L}\\p{N}._%+-])@${escape(user.name.toLowerCase())}(?![\\p{L}\\p{N}_.-]*[\\p{L}\\p{N}_])`, 'gu')
    if (pattern.test(rest)) {
      found.add(user.id)
      rest = rest.replace(pattern, '$1 ')
    }
  }
  found.delete(authorId ?? -1)
  // An edited note tells only the teammates it did not mention before.
  for (const { user_id } of all<{ user_id: number }>('SELECT user_id FROM mentions WHERE thread_id = ?', threadId)) found.delete(user_id)
  for (const userId of found) run('INSERT INTO mentions (thread_id, conversation_id, user_id, created_at) VALUES (?, ?, ?, ?)', threadId, conversationId, userId, now())
  return [...found]
}

// ---------------------------------------------------------------------------------------------
// Creating and changing conversations
// ---------------------------------------------------------------------------------------------

export interface CreateInput {
  mailboxId: number
  customerEmail: string
  customerName?: string | null
  subject: string
  bodyHtml: string
  /** customer: the customer wrote in. reply: an agent emails the customer. note: log a call or chat. */
  kind: 'customer' | 'reply' | 'note'
  status?: Status
  assigneeId?: number | null
  tags?: string[]
  cc?: string[]
  bcc?: string[]
  attachmentIds?: number[]
  source?: string
  createdAt?: number
  skipDelivery?: boolean
  /** kind 'reply' only: send the first email later, at this time. */
  sendAt?: number
  email?: Pick<CustomerMessageInput, 'bodyFullHtml' | 'bodyText' | 'from' | 'to' | 'replyCc' | 'messageId' | 'inReplyTo' | 'refs' | 'historical'>
}

export function createConversation(input: CreateInput, actor: Actor): { id: number; threadId: number } {
  const mailbox = get<{ id: number }>('SELECT id FROM mailboxes WHERE id = ?', input.mailboxId)
  if (!mailbox) throw new AppError('Mailbox not found.', 404)
  if (input.status !== undefined && !STATUSES.includes(input.status)) throw new AppError(`Status must be one of: ${STATUSES.join(', ')}.`)
  if (input.assigneeId != null && !get('SELECT 1 FROM users WHERE id = ? AND disabled = 0', input.assigneeId)) throw new AppError('That teammate does not exist.', 404)
  if (input.assigneeId != null) assertMember(input.assigneeId, input.mailboxId)
  const at = input.createdAt ?? now()
  return tx(() => {
    const customer = findOrCreateCustomer(input.customerEmail, input.customerName)
    const cc = cleanList(input.cc)
    const { id } = run(
      `INSERT INTO conversations (mailbox_id, customer_id, subject, status, assignee_id, cc, source, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
      input.mailboxId,
      customer.id,
      (input.subject || '').trim().slice(0, 500),
      input.assigneeId ?? null,
      JSON.stringify(cc),
      input.source ?? (input.kind === 'customer' ? 'email' : actor.via),
      at,
      at,
    )
    let threadId: number
    if (input.kind === 'customer') {
      threadId = addCustomerMessage(id, { customerId: customer.id, bodyHtml: cleanHtml(input.bodyHtml), cc, createdAt: input.createdAt, via: actor.via, ...input.email })
      attach(threadId, id, input.attachmentIds, input.bodyHtml)
      if (input.status && input.status !== 'active') run('UPDATE conversations SET status = ? WHERE id = ?', input.status, id)
    } else if (input.kind === 'reply') {
      threadId = addReply(
        id,
        {
          bodyHtml: input.bodyHtml,
          cc,
          bcc: input.bcc,
          // A new email needs nothing more from us until the customer answers, which reopens it.
          status: input.status ?? 'closed',
          attachmentIds: input.attachmentIds,
          createdAt: input.createdAt,
          skipDelivery: input.skipDelivery,
          sendAt: input.sendAt,
          // An assignee given here was set above. Without one, the mailbox's setting decides.
          assigneeId: input.assigneeId,
        },
        actor,
      )
      // Only a scheduled email so far: nobody is waiting on us, so it waits as pending, with the email as its preview.
      if (get(`SELECT 1 FROM threads WHERE id = ? AND state = 'scheduled'`, threadId)) {
        run(`UPDATE conversations SET status = 'pending', preview = ? WHERE id = ?`, previewOf(htmlToText(cleanHtml(input.bodyHtml))), id)
      }
    } else {
      threadId = addNote(id, { bodyHtml: input.bodyHtml, attachmentIds: input.attachmentIds, createdAt: input.createdAt }, actor)
      run('UPDATE conversations SET preview = ?, status = ? WHERE id = ?', previewOf(htmlToText(input.bodyHtml)), input.status ?? 'active', id)
    }
    if (input.tags?.length) setTags(id, input.tags)
    return { id, threadId }
  })
}

export function ensureTag(name: string): number {
  const clean = name.trim().toLowerCase().replace(/\s+/g, '-').slice(0, 40)
  if (!clean) throw new AppError('Tag name is empty.')
  const existing = get<{ id: number }>('SELECT id FROM tags WHERE name = ?', clean)
  if (existing) return existing.id
  const palette = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#8b5cf6', '#14b8a6', '#64748b']
  const color = palette[[...clean].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % palette.length]
  return run('INSERT INTO tags (name, color, created_at) VALUES (?, ?, ?)', clean, color, now()).id
}

function setTags(conversationId: number, names: string[]) {
  run('DELETE FROM conversation_tags WHERE conversation_id = ?', conversationId)
  for (const name of new Set(names.map((n) => n.trim()).filter(Boolean))) {
    run('INSERT OR IGNORE INTO conversation_tags (conversation_id, tag_id) VALUES (?, ?)', conversationId, ensureTag(name))
  }
}

export interface ConversationPatch {
  status?: Status
  assigneeId?: number | null
  subject?: string
  tags?: string[]
  addTags?: string[]
  removeTags?: string[]
  snoozedUntil?: number | null
  mailboxId?: number
  customerId?: number
}

export function updateConversation(id: number, patch: ConversationPatch, actor: Actor): ConversationSummary {
  let notify: number | null = null
  const mailboxIds = new Set<number>()
  const changes: [AppEvent, Record<string, unknown>][] = []
  const tagNames = () => all<{ name: string }>('SELECT t.name FROM conversation_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.conversation_id = ? ORDER BY t.name', id).map((t) => t.name)
  tx(() => {
    const conv = get<any>('SELECT * FROM conversations WHERE id = ?', id)
    if (!conv) throw new AppError('Conversation not found.', 404)
    mailboxIds.add(conv.mailbox_id)
    const at = now()

    if (patch.status !== undefined && patch.status !== conv.status) {
      if (!STATUSES.includes(patch.status)) throw new AppError(`Status must be one of: ${STATUSES.join(', ')}.`)
      const closing = patch.status === 'closed'
      run(
        'UPDATE conversations SET status = ?, closed_at = ?, closed_by = ?, snoozed_until = CASE WHEN ? THEN NULL ELSE snoozed_until END WHERE id = ?',
        patch.status,
        closing ? at : null,
        closing ? actor.userId : null,
        patch.status === 'closed' || patch.status === 'spam',
        id,
      )
      addEvent(id, actor, { kind: 'status', from: conv.status, to: patch.status }, at)
      changes.push(['conversation.status_changed', { from: conv.status, to: patch.status }])
    }

    if (patch.assigneeId !== undefined && patch.assigneeId !== conv.assignee_id) {
      let name: string | null = null
      if (patch.assigneeId !== null) {
        const user = get<{ name: string }>('SELECT name FROM users WHERE id = ? AND disabled = 0', patch.assigneeId)
        if (!user) throw new AppError('That teammate does not exist.', 404)
        assertMember(patch.assigneeId, patch.mailboxId ?? conv.mailbox_id)
        name = user.name
        if (patch.assigneeId !== actor.userId) notify = patch.assigneeId
      }
      run('UPDATE conversations SET assignee_id = ? WHERE id = ?', patch.assigneeId, id)
      addEvent(id, actor, { kind: 'assigned', to: patch.assigneeId, toName: name }, at)
      changes.push(['conversation.assigned', { from: conv.assignee_id, to: patch.assigneeId, toName: name }])
    }

    if (typeof patch.subject === 'string' && patch.subject.trim() && patch.subject.trim() !== conv.subject) {
      run('UPDATE conversations SET subject = ? WHERE id = ?', patch.subject.trim().slice(0, 500), id)
    }

    if (patch.snoozedUntil !== undefined && patch.snoozedUntil !== conv.snoozed_until) {
      if (patch.snoozedUntil !== null && patch.snoozedUntil <= at) throw new AppError('Pick a snooze time in the future.')
      run(`UPDATE conversations SET snoozed_until = ?, status = CASE WHEN ? IS NOT NULL AND status IN ('closed', 'spam') THEN 'active' ELSE status END WHERE id = ?`, patch.snoozedUntil, patch.snoozedUntil, id)
      addEvent(id, actor, patch.snoozedUntil ? { kind: 'snoozed', until: patch.snoozedUntil } : { kind: 'unsnoozed' }, at)
    }

    if (patch.mailboxId !== undefined && patch.mailboxId !== conv.mailbox_id) {
      const target = get<{ name: string }>('SELECT name FROM mailboxes WHERE id = ?', patch.mailboxId)
      if (!target) throw new AppError('Mailbox not found.', 404)
      run('UPDATE conversations SET mailbox_id = ? WHERE id = ?', patch.mailboxId, id)
      mailboxIds.add(patch.mailboxId)
      addEvent(id, actor, { kind: 'moved', toName: target.name }, at)
      // An assignee who cannot see the new mailbox lets go of the conversation.
      const assignee = get<{ assignee_id: number | null }>('SELECT assignee_id FROM conversations WHERE id = ?', id)!.assignee_id
      if (assignee && !memberOf(assignee, patch.mailboxId)) {
        run('UPDATE conversations SET assignee_id = NULL WHERE id = ?', id)
        addEvent(id, actor, { kind: 'assigned', to: null, toName: null }, at)
        changes.push(['conversation.assigned', { from: assignee, to: null, toName: null }])
      }
    }

    if (patch.customerId !== undefined && patch.customerId !== conv.customer_id) {
      const customer = getCustomer(patch.customerId)
      run('UPDATE conversations SET customer_id = ? WHERE id = ?', patch.customerId, id)
      addEvent(id, actor, { kind: 'customer', toName: customer.name || customer.email }, at)
    }

    const tagsBefore = patch.tags || patch.addTags?.length || patch.removeTags?.length ? tagNames() : null
    if (patch.tags) setTags(id, patch.tags)
    for (const name of patch.addTags ?? []) {
      if (name.trim()) run('INSERT OR IGNORE INTO conversation_tags (conversation_id, tag_id) VALUES (?, ?)', id, ensureTag(name))
    }
    for (const name of patch.removeTags ?? []) {
      run('DELETE FROM conversation_tags WHERE conversation_id = ? AND tag_id IN (SELECT id FROM tags WHERE name = ?)', id, name.trim())
    }
    if (tagsBefore) {
      const tagsAfter = tagNames()
      if (tagsBefore.join('\n') !== tagsAfter.join('\n')) changes.push(['conversation.tags_changed', { from: tagsBefore, to: tagsAfter }])
    }
    reindex(id)
  })
  for (const mailboxId of mailboxIds) touch(id, mailboxId, 'updated', actor)
  for (const [event, change] of changes) emitAppEvent(event, id, { change: { ...change, by: actor.via } })
  if (notify) notifyAssigned(id, notify, actor.userId)
  return getSummary(id)
}

export function deleteConversation(id: number, actor: Actor) {
  const conv = get<any>('SELECT mailbox_id FROM conversations WHERE id = ?', id)
  if (!conv) throw new AppError('Conversation not found.', 404)
  // Attachments and kept originals: the caller removes them once the rows are gone.
  const files = all<{ storage_key: string }>(
    `SELECT a.storage_key FROM attachments a JOIN threads t ON t.id = a.thread_id WHERE t.conversation_id = ?1
     UNION ALL SELECT raw_key FROM threads WHERE conversation_id = ?1 AND raw_key IS NOT NULL`,
    id,
  )
  tx(() => {
    run('DELETE FROM conversations WHERE id = ?', id)
    run('DELETE FROM search WHERE rowid = ?', id)
  })
  touch(id, conv.mailbox_id, 'deleted', actor)
  return files.map((f) => f.storage_key)
}

/** Fold `sourceId` into `targetId`: every message moves over and the source is removed. */
export function mergeConversations(sourceId: number, targetId: number, actor: Actor): ConversationSummary {
  if (sourceId === targetId) throw new AppError('Pick a different conversation to merge into.')
  const source = get<any>('SELECT * FROM conversations WHERE id = ?', sourceId)
  const target = get<any>('SELECT * FROM conversations WHERE id = ?', targetId)
  if (!source || !target) throw new AppError('Conversation not found.', 404)
  tx(() => {
    run('UPDATE threads SET conversation_id = ? WHERE conversation_id = ?', targetId, sourceId)
    // A visitor still chatting in the merged conversation keeps chatting, now in the target.
    if (run('UPDATE chat_visitors SET conversation_id = ? WHERE conversation_id = ?', targetId, sourceId).changes) run(`UPDATE conversations SET source = 'chat' WHERE id = ?`, targetId)
    run('INSERT OR IGNORE INTO conversation_tags (conversation_id, tag_id) SELECT ?, tag_id FROM conversation_tags WHERE conversation_id = ?', targetId, sourceId)
    addEvent(targetId, actor, { kind: 'merged', fromId: sourceId, fromSubject: source.subject })
    run(
      `UPDATE conversations SET thread_count = (SELECT COUNT(*) FROM threads WHERE conversation_id = ?1 AND type != 'event'),
         has_attachments = MAX(has_attachments, ?2), updated_at = MAX(updated_at, ?3),
         last_customer_at = NULLIF(MAX(COALESCE(last_customer_at, 0), ?4), 0), waiting_since = COALESCE(waiting_since, ?5),
         status = CASE WHEN ?6 = 'active' THEN 'active' ELSE status END
       WHERE id = ?1`,
      targetId,
      source.has_attachments,
      source.updated_at,
      source.last_customer_at ?? 0,
      source.waiting_since,
      source.status,
    )
    run('DELETE FROM conversations WHERE id = ?', sourceId)
    run('DELETE FROM search WHERE rowid = ?', sourceId)
    reindex(targetId)
  })
  touch(sourceId, source.mailbox_id, 'deleted', actor)
  touch(targetId, target.mailbox_id, 'updated', actor)
  return getSummary(targetId)
}

/**
 * Delete an internal note. Its author or an admin may; customers never saw it, so nothing else changes.
 * Returns the storage keys of its attachments, for the caller to remove once the rows are gone.
 */
export function deleteNote(threadId: number, actor: Actor, isAdmin: boolean): string[] {
  const t = get<{ conversation_id: number; type: string; user_id: number | null }>('SELECT conversation_id, type, user_id FROM threads WHERE id = ?', threadId)
  if (!t) throw new AppError('Note not found.', 404)
  if (t.type !== 'note') throw new AppError('Only notes can be deleted. Messages to and from the customer stay.')
  if (!isAdmin && t.user_id !== actor.userId) throw new AppError('Only the person who wrote this note, or an admin, can delete it.', 403)
  const files = all<{ storage_key: string }>('SELECT storage_key FROM attachments WHERE thread_id = ?', threadId).map((f) => f.storage_key)
  const mailboxId = tx(() => {
    run('DELETE FROM reactions WHERE thread_id = ?', threadId)
    run('DELETE FROM threads WHERE id = ?', threadId) // mentions and attachments go with it
    // The inbox shows the note before it, if nothing has been said since. Events (assigned, closed…) do not count.
    const newest = get<{ type: string; body_text: string }>(`SELECT type, body_text FROM threads WHERE conversation_id = ? AND type IN ('customer', 'reply', 'note') ORDER BY created_at DESC, id DESC LIMIT 1`, t.conversation_id)
    run('UPDATE conversations SET note_preview = ? WHERE id = ?', newest?.type === 'note' ? previewOf(newest.body_text) || 'Attached a file' : '', t.conversation_id)
    run(
      `UPDATE conversations SET thread_count = MAX(0, thread_count - 1),
         has_attachments = EXISTS (SELECT 1 FROM attachments a JOIN threads th ON th.id = a.thread_id WHERE th.conversation_id = ?1)
       WHERE id = ?1`,
      t.conversation_id,
    )
    reindex(t.conversation_id)
    return get<{ mailbox_id: number }>('SELECT mailbox_id FROM conversations WHERE id = ?', t.conversation_id)!.mailbox_id
  })
  touch(t.conversation_id, mailboxId, 'updated', actor)
  return files
}

/**
 * Change the text of an internal note. Only its author may: the words are theirs.
 * Teammates newly @mentioned are told; files attached to it stay.
 */
export function editNote(threadId: number, bodyHtml: string, actor: Actor) {
  const t = get<{ conversation_id: number; type: string; user_id: number | null }>('SELECT conversation_id, type, user_id FROM threads WHERE id = ?', threadId)
  if (!t) throw new AppError('Note not found.', 404)
  if (t.type !== 'note') throw new AppError('Only notes can be edited. Messages to and from the customer stay as they were sent.')
  if (!actor.userId || t.user_id !== actor.userId) throw new AppError('Only the person who wrote this note can edit it.', 403)
  const html = cleanHtml(bodyHtml)
  const text = htmlToText(html)
  const files = get<{ n: number }>('SELECT COUNT(*) AS n FROM attachments WHERE thread_id = ? AND inline = 0', threadId)?.n ?? 0
  if (blank(html, text) && !files) throw new AppError('A note needs some text. To remove it, delete the note.')
  const mailboxId = tx(() => {
    run('UPDATE threads SET body_html = ?, body_text = ?, edited_at = ? WHERE id = ?', html, text, now(), threadId)
    // Images pasted while editing belong to the note now.
    attach(threadId, t.conversation_id, undefined, html)
    // The inbox shows the note's new text, if it is still the newest thing said.
    const newest = get<{ id: number }>(`SELECT id FROM threads WHERE conversation_id = ? AND type IN ('customer', 'reply', 'note') ORDER BY created_at DESC, id DESC LIMIT 1`, t.conversation_id)
    if (newest?.id === threadId) run('UPDATE conversations SET note_preview = ? WHERE id = ?', previewOf(text) || 'Attached a file', t.conversation_id)
    reindex(t.conversation_id)
    return get<{ mailbox_id: number }>('SELECT mailbox_id FROM conversations WHERE id = ?', t.conversation_id)!.mailbox_id
  })
  const mentioned = recordMentions(t.conversation_id, threadId, text, actor.userId)
  touch(t.conversation_id, mailboxId, 'updated', actor)
  for (const userId of mentioned) notifyMentioned(t.conversation_id, userId, actor.userId)
}

/** One emoji: a pictograph, perhaps with skin tone, joiners or a flag's letters. Not text. */
const EMOJI = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|\uFE0F|\u200D|\u20E3|[#*0-9])+$/u

/** Add the teammate's reaction to a note, or take it back if it is there. Returns whether it is now on. */
export function toggleReaction(threadId: number, emoji: string, actor: Actor): boolean {
  const value = String(emoji ?? '').trim()
  if (!value || value.length > 16 || !EMOJI.test(value) || !/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(value)) throw new AppError('Pick an emoji to react with.')
  if (!actor.userId) throw new AppError('Only a teammate can react to a note.', 403)
  const t = get<{ conversation_id: number; type: string }>('SELECT conversation_id, type FROM threads WHERE id = ?', threadId)
  if (!t) throw new AppError('Note not found.', 404)
  if (t.type !== 'note') throw new AppError('You can react to notes only.')
  const removed = run('DELETE FROM reactions WHERE thread_id = ? AND user_id = ? AND emoji = ?', threadId, actor.userId, value).changes > 0
  if (!removed) {
    const kinds = get<{ n: number }>('SELECT COUNT(DISTINCT emoji) AS n FROM reactions WHERE thread_id = ?', threadId)?.n ?? 0
    const known = get('SELECT 1 FROM reactions WHERE thread_id = ? AND emoji = ?', threadId, value)
    if (!known && kinds >= 20) throw new AppError('This note has as many different reactions as it can take.')
    run('INSERT INTO reactions (thread_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)', threadId, actor.userId, value, now())
  }
  const mailboxId = get<{ mailbox_id: number }>('SELECT mailbox_id FROM conversations WHERE id = ?', t.conversation_id)!.mailbox_id
  touch(t.conversation_id, mailboxId, 'updated', actor)
  return !removed
}

/** Retry a reply that failed to send. */
export function retryDelivery(threadId: number) {
  const t = get<any>(`SELECT id, conversation_id FROM threads WHERE id = ? AND type = 'reply' AND state = 'failed'`, threadId)
  if (!t) throw new AppError('That message is not waiting to be re-sent.')
  run(`UPDATE threads SET state = 'sending', error = NULL WHERE id = ?`, threadId)
  queueDelivery(threadId)
}

/** Wake conversations whose snooze time has passed. Runs on a timer. */
export function wakeSnoozed() {
  const due = all<{ id: number; mailbox_id: number }>('SELECT id, mailbox_id FROM conversations WHERE snoozed_until IS NOT NULL AND snoozed_until <= ?', now())
  for (const conv of due) {
    tx(() => {
      run(`UPDATE conversations SET snoozed_until = NULL, status = 'active', updated_at = ? WHERE id = ?`, now(), conv.id)
      addEvent(conv.id, { userId: null, via: 'system' }, { kind: 'unsnoozed', auto: true })
    })
    touch(conv.id, conv.mailbox_id, 'updated', { userId: null, via: 'system' })
  }
}

/**
 * Save a user's draft. `attachmentIds` are the files attached to it (images shown in the body are not listed:
 * the body holds them). Left out, the files already on the draft stay.
 */
export function saveDraft(conversationId: number, userId: number, kind: 'reply' | 'note', bodyHtml: string, attachmentIds?: number[]) {
  const clean = cleanHtml(bodyHtml)
  // Only the writer's own files that are not on a message yet.
  const files =
    attachmentIds === undefined
      ? draftFileIds(conversationId, userId)
      : [...new Set(attachmentIds)].filter((id) => get('SELECT 1 FROM attachments WHERE id = ? AND thread_id IS NULL AND uploaded_by = ?', id, userId))
  if (blank(clean, htmlToText(clean)) && files.length === 0) {
    run('DELETE FROM drafts WHERE conversation_id = ? AND user_id = ?', conversationId, userId)
    return
  }
  run(
    `INSERT INTO drafts (conversation_id, user_id, kind, body_html, attachment_ids, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(conversation_id, user_id) DO UPDATE SET kind = excluded.kind, body_html = excluded.body_html, attachment_ids = excluded.attachment_ids, updated_at = excluded.updated_at`,
    conversationId,
    userId,
    kind,
    clean,
    JSON.stringify(files),
    now(),
  )
}

const draftFileIds = (conversationId: number, userId: number) =>
  parseJson<number[]>(get<{ attachment_ids: string }>('SELECT attachment_ids FROM drafts WHERE conversation_id = ? AND user_id = ?', conversationId, userId)?.attachment_ids, [])

/** The files attached to a draft, skipping any that have since gone out on a message or been removed. */
function draftFiles(ids: number[]) {
  return ids.flatMap((id) => {
    const a = get<any>('SELECT id, filename, mime, size FROM attachments WHERE id = ? AND thread_id IS NULL', id)
    return a ? [{ id: a.id as number, filename: a.filename as string, mime: a.mime as string, size: a.size as number, inline: false, url: attachmentUrl(a.id, a.filename) }] : []
  })
}
