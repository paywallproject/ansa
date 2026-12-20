/**
 * Draws a PDF's pages with pdf.js. Loaded only when a PDF is opened (see DocumentViewer).
 * Used where the browser's own viewer cannot be: the iPhone home screen app shows a PDF only as a page of its
 * own, with no way back, and draws nothing for one in a frame.
 */
import { useEffect, useRef, useState } from 'react'
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

GlobalWorkerOptions.workerSrc = workerUrl

export default function PdfView({ url }: { url: string }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null)
  const [error, setError] = useState<string | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)

  useEffect(() => {
    let cancelled = false
    let task: ReturnType<typeof getDocument> | null = null
    setPdf(null)
    setError(null)
    fetch(url, { credentials: 'same-origin' })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return response.arrayBuffer()
      })
      .then((data) => {
        if (cancelled) return null
        task = getDocument({ data: new Uint8Array(data) })
        return task.promise
      })
      .then((loaded) => {
        if (loaded && !cancelled) setPdf(loaded)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        console.error('[pdf]', err)
        setError((err as { name?: string })?.name === 'PasswordException' ? 'This PDF is protected by a password. Download it to open it.' : 'This PDF could not be shown. Download it to open it.')
      })
    return () => {
      cancelled = true
      // Stops the worker and frees the document.
      void task?.destroy()
    }
  }, [url])

  // Pages are drawn as wide as the viewer, and again when that changes (a phone turned on its side).
  useEffect(() => {
    const el = box.current
    if (!el) return
    const observer = new ResizeObserver(() => setWidth(Math.floor(el.clientWidth)))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  return (
    <div ref={box} className="mx-auto flex w-full max-w-4xl flex-col gap-3 p-3">
      {error ? (
        <p className="py-16 text-center text-sm text-white/70">{error}</p>
      ) : !pdf || !width ? (
        <p className="py-16 text-center text-sm text-white/60">Loading…</p>
      ) : (
        Array.from({ length: pdf.numPages }, (_, i) => <Page key={i} pdf={pdf} number={i + 1} width={width - 24} />)
      )}
    </div>
  )
}

/** One page. It is drawn when it scrolls near the screen and let go when far from it, so a long PDF does not run a phone out of memory. */
function Page({ pdf, number, width }: { pdf: PDFDocumentProxy; number: number; width: number }) {
  const holder = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [page, setPage] = useState<PDFPageProxy | null>(null)
  const [near, setNear] = useState(number <= 2)

  useEffect(() => {
    let cancelled = false
    pdf.getPage(number).then((p) => !cancelled && setPage(p), () => {})
    return () => {
      cancelled = true
    }
  }, [pdf, number])

  useEffect(() => {
    const el = holder.current
    if (!el) return
    const observer = new IntersectionObserver(([entry]) => setNear(entry.isIntersecting), { rootMargin: '150% 0px' })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const base = page?.getViewport({ scale: 1 })
  const height = base ? Math.round((width * base.height) / base.width) : Math.round(width * 1.294)

  useEffect(() => {
    const el = canvas.current
    if (!page || !el || !near || width <= 0) return
    const ratio = Math.min(window.devicePixelRatio || 1, 2)
    const viewport = page.getViewport({ scale: (width / page.getViewport({ scale: 1 }).width) * ratio })
    el.width = Math.floor(viewport.width)
    el.height = Math.floor(viewport.height)
    const task = page.render({ canvas: el, viewport })
    task.promise.catch(() => {})
    return () => {
      task.cancel()
      // Give the memory back: iOS limits how much all canvases on a page may hold.
      el.width = 0
      el.height = 0
    }
  }, [page, near, width])

  return (
    <div ref={holder} className="relative shrink-0 overflow-hidden rounded-sm bg-white shadow-lg" style={{ width, height }}>
      <canvas ref={canvas} aria-label={`Page ${number} of ${pdf.numPages}`} className="block h-full w-full" />
    </div>
  )
}
