import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Clock, Mail, StickyNote, X } from 'lucide-react'
import { useIsPhone } from './Composer'
import { SendLaterDialog } from './SendLater'
import { api, qs } from '../lib/api'
import { canSee } from '../lib/access'
import { useDebounced, useSession, useUsers } from '../lib/hooks'
import type { Conversation, Customer, Forward, Mailbox } from '../lib/types'
import { Banner, Button, Field, Input, Modal, Select, cx, useFeedback } from '../ui'
import { AttachButton, EditorArea, EditorToolbar, ImageButton, UploadList, editorHtml, isBodyImage, lineHtml, useBodyImages, useFileDrop, useRichEditor, useUploads } from './Editor'

const splitEmails = (value: string) => value.split(/[,;\s]+/).filter(Boolean)

export interface ComposePrefill {
  mailboxId?: number
  customerEmail?: string
  customerName?: string
  /** Send this message on to someone, instead of writing a new one. */
  forward?: Forward & { threadId: number }
}

export function NewConversation({ prefill, mailboxes, onClose }: { prefill: ComposePrefill; mailboxes: Mailbox[]; onClose: () => void }) {
  const navigate = useNavigate()
  const client = useQueryClient()
  const { toast } = useFeedback()
  const { forward } = prefill
  const [kind, setKind] = useState<'reply' | 'note'>('reply')
  const [mailboxId, setMailboxId] = useState(prefill.mailboxId ?? mailboxes[0]?.id ?? 0)
  const [email, setEmail] = useState(prefill.customerEmail ?? '')
  const [name, setName] = useState(prefill.customerName ?? '')
  const [subject, setSubject] = useState(forward?.subject ?? '')
  // Cc and Bcc, for an email only: a logged call or chat sends nothing.
  const [showCc, setShowCc] = useState(false)
  const [showBcc, setShowBcc] = useState(false)
  const [cc, setCc] = useState('')
  const [bcc, setBcc] = useState('')
  const sendsCc = kind === 'reply' && showCc
  const sendsBcc = kind === 'reply' && showBcc
  const [error, setError] = useState<string | null>(null)
  const uploads = useUploads()
  // The forwarded message's own files, all sent unless removed here. Apart from files added now.
  const originals = useUploads(forward?.attachments)
  const drop = useFileDrop(uploads.add)
  const term = useDebounced(email.trim(), 200)
  const suggestions = useQuery({
    queryKey: ['customers', 'suggest', term],
    queryFn: () => api.get<{ items: Customer[] }>(`/customers${qs({ q: term, limit: 5 })}`).then((r) => r.items),
    enabled: term.length > 1 && !prefill.customerEmail,
  })
  const mailbox = mailboxes.find((m) => m.id === mailboxId)
  const { user: me } = useSession()
  const users = useUsers()
  // With the mailbox set to "choose when sending", pick the assignee here. It starts on you.
  const chooseAssignee = kind === 'reply' && mailbox?.assignAfterReply === 'choose'
  const [assigneeId, setAssigneeId] = useState<number | null>(me.id)

  const [later, setLater] = useState(false)
  const create = useMutation({
    mutationFn: (sendAt?: number) => {
      if (forward) {
        return api.post<{ conversation: Conversation }>(`/threads/${forward.threadId}/forward`, {
          mailboxId,
          to: email.trim(),
          subject: subject.trim(),
          bodyHtml: lineHtml(editorHtml(editor)),
          attachmentIds: uploads.ids,
          forwardAttachmentIds: originals.ids,
          cc: sendsCc ? splitEmails(cc) : [],
          bcc: sendsBcc ? splitEmails(bcc) : [],
          ...(chooseAssignee ? { assigneeId } : {}),
        })
      }
      return api.post<{ conversation: Conversation }>('/conversations', {
        ...(sendAt ? { sendAt } : {}),
        mailboxId,
        customerEmail: email.trim(),
        customerName: name.trim(),
        subject: subject.trim(),
        bodyHtml: lineHtml(editorHtml(editor)),
        kind,
        // Sent: nothing more to do until the customer answers, which reopens it.
        status: kind === 'reply' ? 'closed' : 'active',
        attachmentIds: uploads.ids,
        cc: sendsCc ? splitEmails(cc) : [],
        bcc: sendsBcc ? splitEmails(bcc) : [],
        ...(chooseAssignee ? { assigneeId } : {}),
      })
    },
    onSuccess: ({ conversation }) => {
      void client.invalidateQueries({ queryKey: ['conversations'] })
      void client.invalidateQueries({ queryKey: ['mailboxes'] })
      onClose()
      if (forward) {
        // Stay where you were: its timeline links to the forward.
        void client.invalidateQueries({ queryKey: ['conversation'] })
        toast(`Forwarded to ${conversation.customer.email}`)
        return
      }
      navigate(`/c/${conversation.id}`)
    },
    onError: (err: Error) => setError(err.message),
  })
  /** Check what can be checked here, so Send later does not open for an email that cannot go out. */
  const ready = () => {
    if (create.isPending || uploads.busy || bodyImages.busy) return false
    setError(null)
    // A forward can go without a word of your own.
    if (!forward && !editorHtml(editor)) {
      setError(kind === 'reply' ? 'Write your message before sending.' : 'Write the note before saving.')
      return false
    }
    const wrong = [...(sendsCc ? splitEmails(cc) : []), ...(sendsBcc ? splitEmails(bcc) : [])].find((e) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e))
    if (wrong) {
      setError(`"${wrong}" is not an email address.`)
      return false
    }
    if (forward && !email.trim()) {
      setError('Add who to forward this to.')
      return false
    }
    if (!subject.trim()) {
      setError('Add a subject.')
      return false
    }
    return true
  }
  const submit = () => {
    if (ready()) create.mutate(undefined)
  }
  const editor = useRichEditor({
    placeholder: forward ? 'Add a message (optional)' : kind === 'reply' ? 'Write your message' : 'What happened? For example, notes from a phone call',
    onSubmit: submit,
    // Images go into the text where they were pasted or dropped; other files are attached.
    onFiles: (files, at) => {
      const images = files.filter(isBodyImage)
      if (images.length) bodyImages.insert(images, at)
      const others = files.filter((f) => !isBodyImage(f))
      if (others.length) uploads.add(others)
    },
  })
  const bodyImages = useBodyImages(editor)
  const existing = suggestions.data?.find((c) => c.emails.some((e) => e.toLowerCase() === email.trim().toLowerCase()))
  const addressButton = 'h-7 rounded-md px-1.5 text-[13px] font-medium text-fg-3 transition-colors hover:bg-sunken hover:text-fg'
  const addressRow = (label: 'Cc' | 'Bcc', value: string, onChange: (value: string) => void, onRemove: () => void) => (
    <Field label={label}>
      {(id) => (
        <div className="relative">
          <Input id={id} autoFocus={!value} value={value} onChange={(e) => onChange(e.target.value)} placeholder="name@example.com, another@example.com" className="pr-10" />
          <button type="button" aria-label={`Remove ${label}`} onClick={onRemove} className="absolute top-1/2 right-1.5 flex size-7 -translate-y-1/2 items-center justify-center rounded-md text-fg-3 transition-colors hover:bg-sunken hover:text-fg">
            <X className="size-3.5" aria-hidden />
          </button>
        </div>
      )}
    </Field>
  )

  const phone = useIsPhone()
  // The error shows at the top of the form, which may be scrolled away.
  const sheetBody = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (error) sheetBody.current?.scrollTo({ top: 0 })
  }, [error])
  const form = (
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        {error && <Banner kind="danger">{error}</Banner>}
        {!forward && (
        <div role="radiogroup" aria-label="Conversation type" className="grid grid-cols-2 gap-2">
          {(
            [
              ['reply', 'Email a customer', 'Sends from the mailbox', Mail],
              ['note', 'Log a conversation', 'A call or chat. Nothing is sent', StickyNote],
            ] as const
          ).map(([id, title, hint, Icon]) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={kind === id}
              onClick={() => setKind(id)}
              className={cx('flex items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors', kind === id ? 'border-accent bg-accent-soft' : 'border-line-strong hover:bg-sunken')}
            >
              <Icon className={cx('size-4 shrink-0', kind === id ? 'text-accent-fg' : 'text-fg-3')} aria-hidden />
              <span>
                <span className={cx('block text-[13px] font-medium', kind === id && 'text-accent-fg')}>{title}</span>
                <span className="block text-xs text-fg-3">{hint}</span>
              </span>
            </button>
          ))}
        </div>
        )}
        {kind === 'reply' && mailbox && !mailbox.smtpConfigured && (
          <Banner kind="warn">{mailbox.name} has no SMTP server yet, so this email will fail to send. Add one in Settings → Mailboxes.</Banner>
        )}
        {chooseAssignee && (
          <Field label="Assign to">
            {(id) => (
              <Select id={id} value={assigneeId ?? ''} onChange={(e) => setAssigneeId(e.target.value ? Number(e.target.value) : null)}>
                {(users.data ?? [])
                  .filter((u) => !u.disabled && canSee(u, mailboxId))
                  .map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.id === me.id ? `${u.name} (you)` : u.name}
                    </option>
                  ))}
                <option value="">Unassigned</option>
              </Select>
            )}
          </Field>
        )}
        {mailboxes.length > 1 && (
          <Field label="Mailbox">
            {(id) => (
              <Select id={id} value={mailboxId} onChange={(e) => setMailboxId(Number(e.target.value))}>
                {mailboxes.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} ({m.email})
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}
        <div className={cx('grid gap-4', !forward && 'sm:grid-cols-2')}>
          <Field label={forward ? 'To' : 'Customer email'}>
            {(id) => (
              <>
                <div className="relative">
                  <Input
                    id={id}
                    type="email"
                    required
                    autoFocus={!prefill.customerEmail}
                    list={`${id}-list`}
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="jane@example.com"
                    className={kind === 'reply' && !(showCc && showBcc) ? 'pr-20' : undefined}
                  />
                  {/* Cc and Bcc sit inside the address, as in Gmail, and open a row each. */}
                  {kind === 'reply' && (
                    <div className="absolute top-1/2 right-1.5 flex -translate-y-1/2 items-center">
                      {!showCc && (
                        <button type="button" className={addressButton} onClick={() => setShowCc(true)}>
                          Cc
                        </button>
                      )}
                      {!showBcc && (
                        <button type="button" className={addressButton} onClick={() => setShowBcc(true)}>
                          Bcc
                        </button>
                      )}
                    </div>
                  )}
                </div>
                <datalist id={`${id}-list`}>
                  {suggestions.data?.map((c) => (
                    <option key={c.id} value={c.email}>
                      {c.name}
                    </option>
                  ))}
                </datalist>
              </>
            )}
          </Field>
          {/* An existing customer's name shows as the placeholder, not as a line under the box, so the two boxes
              stay level and nothing below jumps when the address matches someone. */}
          {!forward && (
          <Field label="Customer name">
            {(id) => (
              <Input
                id={id}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={existing ? `${existing.name || 'Existing customer'} (leave blank to keep)` : 'Optional'}
                title={existing ? 'Existing customer. Leave blank to keep their name.' : undefined}
              />
            )}
          </Field>
          )}
        </div>
        {sendsCc &&
          addressRow('Cc', cc, setCc, () => {
            setShowCc(false)
            setCc('')
          })}
        {sendsBcc &&
          addressRow('Bcc', bcc, setBcc, () => {
            setShowBcc(false)
            setBcc('')
          })}
        <Field label="Subject">{(id) => <Input id={id} required autoFocus={!!prefill.customerEmail} value={subject} onChange={(e) => setSubject(e.target.value)} />}</Field>
        <div {...drop.handlers} className={cx('rounded-lg border border-line-strong focus-within:border-accent focus-within:ring-3 focus-within:ring-accent/20', drop.over && 'border-accent ring-3 ring-accent/20')}>
          <EditorArea editor={editor} className={cx('max-h-64 px-3 py-2.5', forward ? 'min-h-20 phone:max-h-none' : 'min-h-32')} />
          {uploads.uploads.length > 0 && (
            <div className="px-3 pb-2">
              <UploadList uploads={uploads.uploads} onRemove={uploads.remove} />
            </div>
          )}
          <div className="border-t border-line px-2 py-1.5">
            <EditorToolbar editor={editor}>
              <span className="mx-1 h-4 w-px bg-line" aria-hidden />
              <AttachButton onFiles={uploads.add} />
              <ImageButton onFiles={(files) => bodyImages.insert(files)} />
            </EditorToolbar>
          </div>
        </div>
        {forward && (
          <section aria-label="Forwarded message" className="rounded-lg border border-line bg-sunken">
            {/* Files first: under a long message they would be easy to miss. */}
            {originals.uploads.length > 0 && (
              <div className="border-b border-line px-3 py-2">
                <UploadList uploads={originals.uploads} onRemove={originals.remove} />
              </div>
            )}
            <div className="prose-mail max-h-64 overflow-y-auto px-3 py-2.5 phone:max-h-none" dangerouslySetInnerHTML={{ __html: forward.html }} />
          </section>
        )}
      </form>
  )

  // On a phone a forward fills the screen, like a reply: Forward stays at the top, clear of the keyboard.
  if (forward && phone) {
    return (
      <div className="sheet-safe fixed inset-x-0 top-0 z-40 flex flex-col bg-surface" style={{ height: 'var(--app-height, 100dvh)' }} role="dialog" aria-modal="true" aria-label="Forward message">
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line px-2">
          <button type="button" aria-label="Close" onClick={onClose} className="flex size-11 items-center justify-center rounded-full text-fg-2">
            <X className="size-6" aria-hidden />
          </button>
          <h2 className="min-w-0 flex-1 truncate text-center text-[17px] font-semibold">Forward message</h2>
          <Button variant="primary" size="lg" loading={create.isPending} disabled={uploads.busy || bodyImages.busy} onClick={submit} className={cx('mr-1 rounded-xl transition-opacity', !email.trim() && 'opacity-45')}>
            Forward
          </Button>
        </header>
        <div ref={sheetBody} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4">{form}</div>
      </div>
    )
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={forward ? 'Forward message' : 'New conversation'}
      width={640}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          {kind === 'reply' && !forward && (
            <Button icon={<Clock />} disabled={create.isPending || uploads.busy || bodyImages.busy} onClick={() => ready() && setLater(true)}>
              Send later
            </Button>
          )}
          <Button variant="primary" loading={create.isPending} disabled={uploads.busy || bodyImages.busy} onClick={submit}>
            {forward ? 'Forward' : kind === 'reply' ? 'Send email' : 'Save conversation'}
          </Button>
          <SendLaterDialog
            open={later}
            condition={false}
            onClose={() => setLater(false)}
            onPick={(sendAt) => {
              setLater(false)
              create.mutate(sendAt)
            }}
          />
        </>
      }
    >
      {form}
    </Modal>
  )
}
