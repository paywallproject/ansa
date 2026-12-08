import { ImapFlow } from 'imapflow'
import { all, get, run, now, getSetting, setSetting } from '../db.ts'
import { config } from '../config.ts'
import { decrypt } from '../crypto.ts'
import { publish } from '../events.ts'
import { explainMailError, type MailboxRow, loginUser } from './outbound.ts'
import { ingestRaw } from './ingest.ts'

export interface ImapSettings {
  host: string
  port: number
  security: 'ssl' | 'starttls' | 'none'
  user: string
  pass: string
  folder: string
}

function clientFor(s: ImapSettings) {
  return new ImapFlow({
    host: s.host,
    port: s.port,
    secure: s.security === 'ssl',
    doSTARTTLS: s.security === 'starttls' ? true : s.security === 'none' ? false : undefined,
    auth: { user: s.user, pass: s.pass },
    logger: false,
    socketTimeout: 5 * 60_000,
    connectionTimeout: 20_000,
    greetingTimeout: 20_000,
  } as ConstructorParameters<typeof ImapFlow>[0])
}

export async function testImap(s: ImapSettings): Promise<{ messages: number }> {
  if (!s.host) throw new Error('Enter the IMAP host.')
  const client = clientFor(s)
  client.on('error', () => {})
  try {
    await client.connect()
    const folder = s.folder || 'INBOX'
    let status
    try {
      status = await client.status(folder, { messages: true })
    } catch (err) {
      if (!client.usable) throw err
      // Most often the folder name is wrong. Show the real names so the person can pick one.
      const names = (await client.list().catch(() => [])).map((box) => box.path).filter((path) => !/^\[Gmail\]$/i.test(path))
      if (names.length === 0 || names.includes(folder)) throw err
      throw new Error(`The folder "${folder}" was not found. Folders in this account: ${names.slice(0, 25).join(', ')}${names.length > 25 ? ', …' : ''}.`)
    }
    return { messages: (status && status.messages) || 0 }
  } finally {
    await client.logout().catch(() => client.close())
  }
}

const IMPORT_DAYS = 30

/**
 * Mail servers drop connections now and then. While the last good check is this recent, a dropped connection is only
 * logged: the next check almost always gets through, and a red banner that clears itself a minute later just worries
 * people. A drop that keeps happening for longer than this is shown.
 */
export const BRIEF_DROP_MS = 5 * 60_000

/**
 * True for a network hiccup (connection closed or reset, a timeout, or Cloudflare's "proxy request failed, cannot connect
 * to the specified address" when a Worker socket cannot open), as opposed to a wrong password, host or folder.
 */
export function isBriefDrop(err: unknown): boolean {
  const e = (err ?? {}) as { code?: string; message?: string; authenticationFailed?: boolean; responseText?: string }
  if (e.authenticationFailed) return false
  if (['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ETIMEOUT', 'ESOCKET', 'NoConnection', 'ClosedAfterConnectTLS', 'ClosedAfterConnectText', 'CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT'].includes(e.code ?? '')) return true
  return /connection (?:closed|reset|not available|lost)|socket (?:closed|hang up|timeout)|unexpected close|timed? ?out|proxy request failed|cannot connect to the specified address/i.test(`${e.message ?? ''} ${e.responseText ?? ''}`)
}

/** Record a failed check, unless it is a brief drop and mail was fetched a moment ago. Returns true when it was shown. */
function reportFailure(mailboxId: number, message: string, brief: boolean): boolean {
  const mailbox = get<Pick<MailboxRow, 'email' | 'last_sync_at'>>('SELECT email, last_sync_at FROM mailboxes WHERE id = ?', mailboxId)
  if (brief && mailbox?.last_sync_at && Date.now() - mailbox.last_sync_at < BRIEF_DROP_MS) {
    console.warn(`[imap ${mailbox.email}] ${message}; trying again (last good check ${Math.round((Date.now() - mailbox.last_sync_at) / 1000)}s ago)`)
    return false
  }
  run('UPDATE mailboxes SET sync_status = ?, sync_error = ? WHERE id = ?', 'error', message, mailboxId)
  publish({ type: 'mailbox', id: mailboxId })
  return true
}

class MailboxWorker {
  private client: ImapFlow | null = null
  private stopped = false
  private syncing = false
  private again = false
  private timer: NodeJS.Timeout | null = null
  private retry: NodeJS.Timeout | null = null
  private failures = 0
  constructor(readonly mailboxId: number) {}

  private mailbox() {
    return get<MailboxRow>('SELECT * FROM mailboxes WHERE id = ?', this.mailboxId)
  }

  private setStatus(status: string, error: string | null = null) {
    run('UPDATE mailboxes SET sync_status = ?, sync_error = ?, last_sync_at = CASE WHEN ? = \'ok\' THEN ? ELSE last_sync_at END WHERE id = ?', status, error, status, now(), this.mailboxId)
    publish({ type: 'mailbox', id: this.mailboxId })
  }

  async start() {
    const mailbox = this.mailbox()
    if (this.stopped || !mailbox || !mailbox.imap_enabled || !mailbox.imap_host) return
    this.teardown()
    // In poll-only mode this runs every minute, so skip the status write when all is well.
    if (!config.imapPollOnly || mailbox.sync_status !== 'ok') this.setStatus('connecting')
    const client = clientFor({
      host: mailbox.imap_host,
      port: mailbox.imap_port,
      security: mailbox.imap_security,
      // IMAP always needs a username: a blank one falls back to the SMTP login, then to the mailbox address.
      user: mailbox.imap_user.trim() || loginUser(mailbox.smtp_user, true, mailbox.email),
      pass: decrypt(mailbox.imap_pass_enc),
      folder: mailbox.imap_folder,
    })
    this.client = client
    client.on('error', (err) => console.error(`[imap ${mailbox.email}]`, err.message))
    client.on('close', () => {
      if (this.client === client) this.reconnect('Connection closed', true)
    })
    client.on('exists', () => void this.sync())
    try {
      await client.connect()
      await client.mailboxOpen(mailbox.imap_folder || 'INBOX')
      this.failures = 0
      await this.sync()
      if (this.stopped || this.client !== client) return // dropped during the first sync; a reconnect is already scheduled
      if (config.imapPollOnly) {
        this.client = null
        await client.logout().catch(() => client.close())
        return
      }
      this.timer = setInterval(() => void this.sync(), config.imapPollSeconds * 1000)
    } catch (err) {
      this.reconnect(explainMailError(err), isBriefDrop(err))
    }
  }

  private reconnect(reason: string, brief = false) {
    if (this.stopped) return
    this.teardown()
    this.failures++
    const delay = Math.min(5 * 60_000, 5000 * 2 ** Math.min(this.failures - 1, 6))
    reportFailure(this.mailboxId, reason, brief)
    if (config.imapPollOnly) return // the next scheduled check tries again
    this.retry = setTimeout(() => void this.start(), delay)
  }

  private teardown() {
    if (this.timer) clearInterval(this.timer)
    if (this.retry) clearTimeout(this.retry)
    this.timer = this.retry = null
    const client = this.client
    this.client = null
    if (client) {
      try {
        client.close()
      } catch {
        /* already closed */
      }
    }
  }

  async stop() {
    this.stopped = true
    this.teardown()
  }

  /** Fetch every message newer than the last one we imported. */
  async sync(): Promise<void> {
    const client = this.client
    if (!client || !client.usable || this.stopped) return
    if (this.syncing) {
      this.again = true
      return
    }
    this.syncing = true
    try {
      const mailbox = this.mailbox()
      if (!mailbox) return
      const lock = await client.getMailboxLock(mailbox.imap_folder || 'INBOX')
      try {
        const box = client.mailbox
        if (!box) return
        const validity = String(box.uidValidity)
        let lastUid = mailbox.imap_last_uid
        let historicalUpTo = 0
        const firstConnection = lastUid === null
        if (lastUid === null || mailbox.imap_uidvalidity !== validity) {
          // First connection, or the server renumbered the folder: decide where to start.
          const top = Math.max(0, Number(box.uidNext) - 1)
          lastUid = top
          const renumbered = mailbox.imap_uidvalidity !== null
          // After a renumber, look back to the last good sync so nothing is skipped. Message-IDs prevent duplicates.
          const since = renumbered ? new Date((mailbox.last_sync_at ?? Date.now()) - 86_400_000) : mailbox.import_existing ? new Date(Date.now() - IMPORT_DAYS * 86_400_000) : null
          if (since) {
            const found = await client.search({ since }, { uid: true })
            if (found && found.length) {
              lastUid = Math.min(...found) - 1
              historicalUpTo = top
            }
          }
          run('UPDATE mailboxes SET imap_uidvalidity = ?, imap_last_uid = ? WHERE id = ?', validity, lastUid, this.mailboxId)
        }
        {
          // Always ask the server: the cached uidNext is not refreshed when new mail arrives.
          const uids = ((await client.search({ uid: `${lastUid + 1}:*` }, { uid: true })) || []).filter((uid) => uid > lastUid!).sort((a, b) => a - b)
          for (const uid of uids) {
            if (this.stopped) break
            const message = await client.fetchOne(String(uid), { source: true }, { uid: true })
            if (message && message.source) {
              try {
                await ingestRaw(this.mailboxId, message.source, { historical: uid <= historicalUpTo })
              } catch (err) {
                // Stop here and try this message again on the next pass (a full disk recovers; a bad message is skipped after 3 tries).
                // Kept in the database: in poll-only mode the process does not live between checks.
                const badKey = `imap_bad_uid_${this.mailboxId}`
                const bad = getSetting<{ uid: number; tries: number }>(badKey, { uid: 0, tries: 0 })
                const tries = (bad.uid === uid ? bad.tries : 0) + 1
                console.error(`[imap ${mailbox.email}] could not import message uid ${uid} (try ${tries}):`, (err as Error).message)
                if (tries < 3) {
                  setSetting(badKey, { uid, tries })
                  this.setStatus('error', `Could not import a message: ${(err as Error).message}`)
                  return
                }
              }
            }
            run('UPDATE mailboxes SET imap_last_uid = ? WHERE id = ?', uid, this.mailboxId)
          }
        }
        await this.backfillOwnMail(client, validity, firstConnection)
        // A check that was stopped for taking too long must not report success when it finally returns.
        if (!this.stopped) this.setStatus('ok')
      } finally {
        lock.release()
      }
    } catch (err) {
      console.error(`[imap] sync failed for mailbox ${this.mailboxId}:`, (err as Error).message)
      if (this.client === client && !client.usable) this.reconnect(explainMailError(err), isBriefDrop(err))
    } finally {
      this.syncing = false
      if (this.again) {
        this.again = false
        void this.sync()
      }
    }
  }

  /**
   * One-off catch-up: mail sent as the mailbox's own address (a store's "New purchase!", WordPress notices) used to be
   * skipped. Import what was skipped since the mailbox was added. Progress is kept, so a check that runs out of time
   * carries on next time; Message-IDs keep anything already imported from coming in twice.
   */
  private async backfillOwnMail(client: ImapFlow, validity: string, firstConnection: boolean) {
    const key = `own_mail_backfill_${this.mailboxId}`
    const mailbox = this.mailbox()
    if (!mailbox || mailbox.imap_last_uid === null) return
    let state = getSetting<{ validity: string; until: number; after: number; done?: boolean } | null>(key, null)
    if (state?.done) return
    // A newly connected mailbox never skipped anything; a renumbered folder already looked back on its own.
    if (firstConnection || (state && state.validity !== validity)) {
      setSetting(key, { validity, until: 0, after: 0, done: true })
      return
    }
    if (!state) {
      state = { validity, until: mailbox.imap_last_uid, after: 0 }
      setSetting(key, state)
    }
    const { until } = state
    let after = state.after
    if (until > after) {
      const since = new Date(mailbox.created_at - (mailbox.import_existing ? IMPORT_DAYS : 1) * 86_400_000)
      const found = ((await client.search({ uid: `${after + 1}:${until}`, since, from: mailbox.email }, { uid: true })) || [])
        .filter((uid) => uid > after && uid <= until)
        .sort((a, b) => a - b)
      if (found.length) console.log(`[imap ${mailbox.email}] checking ${found.length} earlier message(s) sent as the mailbox's own address`)
      for (const uid of found) {
        if (this.stopped) return
        const message = await client.fetchOne(String(uid), { source: true }, { uid: true })
        if (message && message.source) {
          try {
            await ingestRaw(this.mailboxId, message.source, { historical: true })
          } catch (err) {
            // A catch-up must not hold up new mail: skip a message that will not import.
            console.error(`[imap ${mailbox.email}] could not import earlier message uid ${uid}:`, (err as Error).message)
          }
        }
        after = uid
        setSetting(key, { validity, until, after })
      }
    }
    setSetting(key, { validity, until, after, done: true })
  }
}

const workers = new Map<number, MailboxWorker>()

/** (Re)start the IMAP worker for one mailbox after its settings change. */
export async function restartMailbox(mailboxId: number) {
  await workers.get(mailboxId)?.stop()
  workers.delete(mailboxId)
  if (config.mailDisabled) return
  const mailbox = get<MailboxRow>('SELECT * FROM mailboxes WHERE id = ?', mailboxId)
  if (!mailbox) return
  if (!mailbox.imap_enabled || !mailbox.imap_host) {
    run(`UPDATE mailboxes SET sync_status = 'idle', sync_error = NULL WHERE id = ?`, mailboxId)
    return
  }
  const worker = new MailboxWorker(mailboxId)
  workers.set(mailboxId, worker)
  if (config.imapPollOnly) await worker.start()
  else void worker.start()
}

/** How long one mailbox check may take before it is stopped. A server that stops answering must not hold up the next check. */
export const POLL_LIMIT_MS = 2 * 60_000

/** Poll-only platforms call this on a schedule: check every connected mailbox once. */
export async function pollAllMailboxes(limitMs = POLL_LIMIT_MS) {
  if (config.mailDisabled) return
  const ids = all<{ id: number }>(`SELECT id FROM mailboxes WHERE imap_enabled = 1 AND imap_host != ''`).map((m) => m.id)
  await Promise.allSettled(ids.map((id) => checkWithLimit(id, limitMs)))
}

async function checkWithLimit(mailboxId: number, limitMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), limitMs)
  })
  try {
    const result = await Promise.race([restartMailbox(mailboxId).then(() => 'done' as const), timedOut])
    if (result !== 'timeout') return
    // Close the connection so the stuck check gives up, and say so on the mailbox.
    const worker = workers.get(mailboxId)
    if (worker) {
      await worker.stop()
      if (workers.get(mailboxId) === worker) workers.delete(mailboxId)
    }
    console.error(`[imap] mail check for mailbox ${mailboxId} took longer than ${Math.round(limitMs / 1000)}s and was stopped`)
    reportFailure(mailboxId, 'The mail server stopped answering. Ansa tries again at the next check.', true)
  } finally {
    clearTimeout(timer)
  }
}

export function startAllMailboxes() {
  for (const { id } of all<{ id: number }>('SELECT id FROM mailboxes')) void restartMailbox(id)
}

export async function syncMailboxNow(mailboxId: number) {
  const worker = workers.get(mailboxId)
  if (!worker || config.imapPollOnly) return restartMailbox(mailboxId)
  await worker.sync()
}

export async function stopAllMailboxes() {
  await Promise.all([...workers.values()].map((w) => w.stop()))
  workers.clear()
}
