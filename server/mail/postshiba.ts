/**
 * Receiving through a PostShiba inbox, as well as or instead of IMAP. Under /api/inbound, with no sign-in:
 * each request proves it came from PostShiba with the inbox's signing secret.
 *
 * PostShiba POSTs every message to the inbox's webhook as JSON, signed with X-Capsule-Signature
 * (sha256= HMAC of "{timestamp}.{body}"). The JSON has no raw MIME, so Ansa asks PostShiba's API for the
 * message and files its `raw` exactly as IMAP mail is filed. PostShiba keeps `raw` until the webhook is
 * answered with a 2xx, so the fetch happens before Ansa answers. Anything that fails answers 5xx, and
 * PostShiba retries. Ansa skips a message it already has (same Message-ID), so retries and IMAP running
 * alongside are both safe.
 */
import crypto from 'node:crypto'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { get, run, now } from '../db.ts'
import { decrypt } from '../crypto.ts'
import { publish } from '../events.ts'
import { ingestRaw } from './ingest.ts'
import type { MailboxRow } from './outbound.ts'

/** PostShiba's API. Changed only by tests. */
export const postshibaApi = { base: 'https://app.postshiba.com' }

/** A signature older or newer than this is refused, so a captured request cannot be replayed later. */
const MAX_SKEW_SECONDS = 15 * 60

export interface PostShibaMailbox extends MailboxRow {
  postshiba_secret_enc: string
  postshiba_api_key_enc: string
  postshiba_last_at: number | null
  postshiba_error: string | null
}

export const postshibaConfigured = (m: MailboxRow) => !!((m as PostShibaMailbox).postshiba_secret_enc && (m as PostShibaMailbox).postshiba_api_key_enc)

/** True when `signature` is PostShiba's HMAC of this exact body and timestamp. */
export function verifySignature(secret: string, timestamp: string, body: string, signature: string): boolean {
  const given = signature.replace(/^sha256=/i, '')
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
  return given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))
}

/** A path segment PostShiba made: its ids are letters only. */
const safeId = (value: unknown) => (typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : null)

function setError(mailboxId: number, error: string | null) {
  run('UPDATE mailboxes SET postshiba_error = ? WHERE id = ?', error, mailboxId)
  publish({ type: 'mailbox', id: mailboxId })
}

export const inbound = new Hono()

// A message with its attachments can approach PostShiba's 4 MB webhook cap.
inbound.use('*', bodyLimit({ maxSize: 6 * 1024 * 1024, onError: (c) => c.json({ error: 'Too large.' }, 413) }))

inbound.post('/postshiba/:mailbox', async (c) => {
  const mailboxId = Number(c.req.param('mailbox'))
  const mailbox = Number.isInteger(mailboxId) ? get<PostShibaMailbox>('SELECT * FROM mailboxes WHERE id = ?', mailboxId) : undefined
  // The same answer for "no such mailbox" and "not set up", so the URL tells a stranger nothing.
  if (!mailbox || !postshibaConfigured(mailbox)) return c.json({ error: 'Not found.' }, 404)

  const body = await c.req.text()
  const timestamp = c.req.header('x-capsule-timestamp') ?? ''
  const signature = c.req.header('x-capsule-signature') ?? ''
  let secret: string
  try {
    secret = decrypt(mailbox.postshiba_secret_enc)
  } catch {
    setError(mailbox.id, 'The saved PostShiba signing secret cannot be read. Enter it again.')
    return c.json({ error: 'Not set up.' }, 500)
  }
  if (!verifySignature(secret, timestamp, body, signature)) {
    // Only logged: anyone can post to this URL, and a stranger must not be able to put a warning on the mailbox.
    // A wrong secret shows in PostShiba's webhook dialog as failures, and in the mailbox as no new mail.
    console.warn(`[postshiba ${mailbox.email}] refused a webhook with a bad signature`)
    return c.json({ error: 'Bad signature.' }, 401)
  }
  if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) return c.json({ error: 'Stale request.' }, 401)

  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(body)
  } catch {
    return c.json({ error: 'Expected JSON. Set the inbox’s webhook format to PostShiba JSON.' }, 400)
  }
  const inboxId = safeId(payload.inbox_id)
  const messageId = safeId(payload.id)
  // A test send from the dashboard, or a format Ansa does not read. Nothing to file.
  if (!inboxId || !messageId) return c.json({ ok: true, skipped: 'no message id' })

  let apiKey: string
  try {
    apiKey = decrypt(mailbox.postshiba_api_key_enc)
  } catch {
    setError(mailbox.id, 'The saved PostShiba API key cannot be read. Enter it again.')
    return c.json({ error: 'Not set up.' }, 500)
  }
  const res = await fetch(`${postshibaApi.base}/api/v1/inboxes/${inboxId}/inbound_messages/${messageId}`, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
  }).catch((err: Error) => err)
  if (res instanceof Error || !res.ok) {
    const why = res instanceof Error ? res.message : res.status === 401 || res.status === 403 ? 'the API key was refused' : `PostShiba answered ${res.status}`
    setError(mailbox.id, `Could not fetch a message from PostShiba: ${why}. PostShiba will send it again.`)
    return c.json({ error: 'Could not fetch the message.' }, 502)
  }
  const message = (await res.json().catch(() => ({}))) as { raw?: string | null }
  if (typeof message.raw !== 'string' || !message.raw) {
    // PostShiba hides raw from a token whose user is not a team admin.
    setError(mailbox.id, 'PostShiba did not return the original email. The API key must belong to a PostShiba team admin.')
    return c.json({ error: 'No raw message.' }, 502)
  }

  try {
    await ingestRaw(mailbox.id, message.raw)
  } catch (err) {
    console.error(`[postshiba ${mailbox.email}] could not import ${messageId}:`, (err as Error).message)
    setError(mailbox.id, `Could not import a message: ${(err as Error).message}`)
    return c.json({ error: 'Could not import the message.' }, 500)
  }
  run('UPDATE mailboxes SET postshiba_last_at = ?, postshiba_error = NULL WHERE id = ?', now(), mailbox.id)
  publish({ type: 'mailbox', id: mailbox.id })
  return c.json({ ok: true })
})
