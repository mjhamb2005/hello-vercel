'use client'
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { sbBrowser } from '@/lib/sb/browser'
import { leaderOf, type Meme, type User } from '@/lib/types'
import TopBar from '../ui/TopBar'
import MemeImage, { captionSize } from '../ui/MemeImage'
import { reauth } from '../ui/MakeMemeDialog'
import DeleteMeme from '../ui/DeleteMeme'
import { useGeneration } from '../ui/Generation'
import { reportError } from '@/lib/report'

// Draw the photo plus caption onto a canvas and return it as a PNG file
async function renderMeme(url: string, caption: string, id: number): Promise<File> {
  const img = new Image()
  img.crossOrigin = 'anonymous'
  img.src = url
  await img.decode()
  await document.fonts.ready

  const canvas = document.createElement('canvas')
  canvas.width = img.naturalWidth
  canvas.height = img.naturalHeight
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('No canvas')
  ctx.drawImage(img, 0, 0)

  const family = getComputedStyle(document.querySelector('.c-page')!).getPropertyValue('--c-meme').trim() || 'Impact'
  const size = (canvas.width * captionSize(caption)) / 100
  ctx.font = `${size}px ${family}, Impact, sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'bottom'
  ctx.lineJoin = 'round'
  ctx.lineWidth = size * 0.14
  ctx.strokeStyle = '#000'
  ctx.fillStyle = '#fff'

  const words = caption.toUpperCase().split(/\s+/)
  const maxWidth = canvas.width * 0.92
  const lines: string[] = []
  let line = ''
  for (const w of words) {
    const test = line ? `${line} ${w}` : w
    if (ctx.measureText(test).width > maxWidth && line) {
      lines.push(line)
      line = w
    } else line = test
  }
  if (line) lines.push(line)

  lines.reverse().forEach((l, i) => {
    const y = canvas.height - canvas.height * 0.04 - i * size * 1.05
    ctx.strokeText(l, canvas.width / 2, y)
    ctx.fillText(l, canvas.width / 2, y)
  })

  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'))
  if (!blob) throw new Error('Export failed')
  return new File([blob], `caption-club-${id}.png`, { type: 'image/png' })
}

function saveFile(file: File) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(file)
  a.download = file.name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

// Get the finished meme into a group chat the quickest way this device allows:
// the share sheet on phones, the clipboard on laptops, a download as a last resort.
async function sendMeme(file: File): Promise<'shared' | 'copied' | 'saved' | 'cancelled'> {
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] })
      return 'shared'
    } catch (e) {
      if ((e as Error).name === 'AbortError') return 'cancelled'
    }
  }
  if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': file })])
      return 'copied'
    } catch { /* fall through to a download */ }
  }
  saveFile(file)
  return 'saved'
}

const CONFETTI_COLORS = ['#FFD25A', '#FFE7A3', '#C2183F', '#F7F0E3', '#FF8FA6']
const PIECES = Array.from({ length: 28 }, (_, i) => ({
  x: Math.round(Math.cos((i / 28) * Math.PI * 2) * (120 + (i % 5) * 28)),
  y: Math.round(Math.sin((i / 28) * Math.PI * 2) * (90 + (i % 4) * 26) - 40),
  r: (i * 47) % 360,
  c: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
  d: 650 + (i % 6) * 70,
}))

export default function Detail({
  meme,
  initialScores,
  initialVotes,
  user,
  prevId,
  nextId,
}: {
  meme: Meme
  initialScores: Record<number, number>
  initialVotes: Record<number, number>
  user: User
  prevId: number | null
  nextId: number | null
}) {
  const supabase = sbBrowser()
  const router = useRouter()
  const { markDeleted, notify } = useGeneration()
  const isOwner = meme.ownerId === user.id
  const [scores, setScores] = useState(initialScores)
  const [votes, setVotes] = useState(initialVotes)
  const [pending, setPending] = useState<Record<number, boolean>>({})
  const [preview, setPreview] = useState<number | null>(null)
  // The caption you clicked stays on the photo, and it's the one that gets shared
  const [picked, setPicked] = useState<number | null>(null)
  const [toast, setToast] = useState('')
  const [busy, setBusy] = useState<'send' | 'save' | null>(null)
  const [burst, setBurst] = useState(0)

  function celebrate() {
    setBurst(Date.now())
    setToast('New headliner! Your vote just changed the meme.')
    setTimeout(() => setBurst(0), 1300)
  }

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(''), 4000)
    return () => clearTimeout(t)
  }, [toast])

  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((event: string) => {
      if (event === 'SIGNED_OUT') window.location.href = '/'
    })
    return () => data.subscription.unsubscribe()
  }, [supabase])

  // ← / → move to the newer / older meme, like flipping through the feed
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
      if ((e.target as HTMLElement)?.closest('input, textarea, select, dialog, [contenteditable]')) return
      if (document.querySelector('dialog[open]')) return
      if (e.key === 'ArrowLeft' && prevId) router.push(`/memes/${prevId}`)
      if (e.key === 'ArrowRight' && nextId) router.push(`/memes/${nextId}`)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [prevId, nextId, router])

  const votedCount = meme.captions.filter((c) => (votes[c.id] ?? 0) !== 0).length

  const leader = leaderOf(meme.captions, scores)
  const leaderScore = leader ? scores[leader.id] ?? 0 : 0
  const chosen = meme.captions.find((c) => c.id === picked) ?? leader ?? meme.captions[0]
  const shown = meme.captions.find((c) => c.id === preview) ?? chosen
  const isPreview = shown !== undefined && shown.id !== leader?.id

  // The lineup always reads 1 to 5 from the top: most votes first, ties keep the AI's original order
  const ordered = [...meme.captions].sort((a, b) => (scores[b.id] ?? 0) - (scores[a.id] ?? 0) || a.id - b.id)
  const orderKey = ordered.map((c) => c.id).join(',')

  // When a vote changes the order, slide each caption from its old spot to its new one
  const rowRefs = useRef(new Map<number, HTMLLIElement>())
  const lastTops = useRef(new Map<number, number>())
  useLayoutEffect(() => {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    rowRefs.current.forEach((el, id) => {
      const top = el.getBoundingClientRect().top
      const prev = lastTops.current.get(id)
      lastTops.current.set(id, top)
      if (reduce || prev === undefined || Math.abs(prev - top) < 1) return
      el.style.transition = 'none'
      el.style.transform = `translateY(${prev - top}px)`
      el.getBoundingClientRect() // apply the jump before animating back
      el.style.transition = 'transform .45s cubic-bezier(.2, .9, .25, 1)'
      el.style.transform = ''
    })
  }, [orderKey])

  async function vote(captionId: number, value: 1 | -1) {
    if (pending[captionId]) return
    const prev = votes[captionId] ?? 0
    const next = prev === value ? 0 : value // clicking the same arrow again removes your vote

    // Did this vote crown a new leader? Celebrate it.
    const nextScores = { ...scores, [captionId]: (scores[captionId] ?? 0) - prev + next }
    const before = leaderOf(meme.captions, scores)
    const after = leaderOf(meme.captions, nextScores)
    if (next === 1 && after?.id === captionId && before?.id !== captionId && (nextScores[captionId] ?? 0) > 0) celebrate()

    setPending((p) => ({ ...p, [captionId]: true }))
    setVotes((v) => ({ ...v, [captionId]: next }))
    setScores((s) => ({ ...s, [captionId]: (s[captionId] ?? 0) - prev + next }))

    const { error } =
      next === 0
        ? await supabase.from('meme_votes').delete().eq('caption_id', captionId).eq('user_id', user.id)
        : await supabase
            .from('meme_votes')
            .upsert({ caption_id: captionId, user_id: user.id, value: next }, { onConflict: 'caption_id,user_id' })

    setPending((p) => ({ ...p, [captionId]: false }))
    if (error) {
      setVotes((v) => ({ ...v, [captionId]: prev }))
      setScores((s) => ({ ...s, [captionId]: (s[captionId] ?? 0) - next + prev }))
      if (/jwt|auth|401/i.test(error.message)) return reauth()
      reportError('vote', error.message, { memeId: meme.id, captionId, value: next })
      setToast('Your vote didn’t save. Try again.')
    }
  }

  async function exportMeme(kind: 'send' | 'save') {
    if (!meme.url || !chosen || busy) return
    setBusy(kind)
    try {
      const file = await renderMeme(meme.url, chosen.content, meme.id)
      if (kind === 'save') {
        saveFile(file)
        setToast('Meme saved to your downloads.')
      } else {
        const how = await sendMeme(file)
        if (how === 'copied') setToast('Meme copied. Paste it into your group chat.')
        if (how === 'saved') setToast('Meme saved. Drop it into your group chat.')
      }
    } catch (e) {
      reportError('download', e, { memeId: meme.id, kind })
      setToast('Couldn’t create the meme image. Refresh and try again.')
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      <TopBar user={user} />

      <div className="c-detail">
        <div className="c-detail-meme">
          <nav className="c-detail-nav" aria-label="Move between memes">
            <Link href="/memes" className="c-back"><span aria-hidden="true">←</span> All memes</Link>
            <span className="c-stepper">
              {prevId ? <Link href={`/memes/${prevId}`} className="c-step" aria-label="Newer meme" title="Newer meme (←)">‹</Link> : <span className="c-step is-off" aria-hidden="true">‹</span>}
              {nextId ? <Link href={`/memes/${nextId}`} className="c-step" aria-label="Older meme" title="Older meme (→)">›</Link> : <span className="c-step is-off" aria-hidden="true">›</span>}
            </span>
          </nav>
          <div className="c-meme-wrap c-lit">
            <MemeImage
              url={meme.url}
              caption={shown?.content ?? ''}
              alt={meme.description}
              label={isPreview ? (shown?.id === picked ? 'Your pick' : 'Preview') : leaderScore > 0 ? 'Headliner' : isOwner ? 'Yours' : undefined}
            />
            {burst > 0 && (
              <div className="c-confetti" key={burst} aria-hidden="true">
                {PIECES.map((p, i) => (
                  <span
                    key={i}
                    style={{ '--x': `${p.x}px`, '--y': `${p.y}px`, '--r': `${p.r}deg`, '--d': `${p.d}ms`, background: p.c } as CSSProperties}
                  />
                ))}
              </div>
            )}
          </div>
          <div className="c-detail-actions">
            <button className="c-btn c-btn-primary" onClick={() => exportMeme('send')} disabled={!meme.url || !!busy}>
              <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7M12 3v12M7 8l5-5 5 5" /></svg>
              {busy === 'send' ? 'Getting it ready…' : 'Send to group chat'}
            </button>
            <button className="c-btn c-btn-outline" onClick={() => exportMeme('save')} disabled={!meme.url || !!busy}>
              {busy === 'save' ? 'Preparing…' : 'Download'}
            </button>
            {isOwner && (
              <DeleteMeme
                memeId={meme.id}
                preview={{ url: meme.url, caption: leader?.content ?? '', alt: meme.description }}
                variant="button"
                onDeleted={(id) => { markDeleted(id); notify('Meme deleted.'); router.replace('/memes') }}
              />
            )}
          </div>
          {chosen && (
            <p className="c-share-note">
              Sharing with <q>{chosen.content}</q>
              {picked === null ? ' (the current headliner). Click another caption to use it instead.' : '.'}
            </p>
          )}
          <details className="c-desc">
            <summary>What the AI saw</summary>
            <p>{meme.description}</p>
          </details>
        </div>

        <section className="c-captions" aria-labelledby="captions-title">
          <h1 id="captions-title">The lineup</h1>
          <p className="c-sub">Five captions, ranked by votes. Vote up the funny ones and down the duds, and the top caption becomes the meme.{' '}
            <span className="c-mouse">Hover a caption to try it on the photo, click to pick it.</span>
            <span className="c-touch">Tap a caption to put it on the photo.</span></p>

          <ol className="c-cap-list">
            {ordered.map((c, i) => {
              const score = scores[c.id] ?? 0
              const rank = i + 1
              const mine = votes[c.id] ?? 0
              const leading = c.id === leader?.id && score > 0
              return (
                <li
                  key={c.id}
                  ref={(el) => { if (el) rowRefs.current.set(c.id, el); else rowRefs.current.delete(c.id) }}
                  className={`c-cap${leading ? ' is-leading' : ''}${preview === c.id ? ' is-preview' : ''}${picked === c.id ? ' is-picked' : ''}`}
                  onClick={(e) => {
                    // Clicking (or tapping) a caption, not its vote buttons, puts it on the photo to share
                    if ((e.target as HTMLElement).closest('.c-vote')) return
                    setPicked((p) => (p === c.id ? null : c.id))
                  }}
                  onMouseEnter={() => setPreview(c.id)}
                  onMouseLeave={() => setPreview(null)}
                  onFocus={() => setPreview(c.id)}
                  onBlur={() => setPreview(null)}
                >
                  <span className="c-rank" aria-label={`Rank ${rank}`}>{rank}</span>
                  <div className="c-cap-body">
                    {leading && <span className="c-badge">Headliner</span>}
                    <p>{c.content}</p>
                  </div>
                  <div className="c-vote" role="group" aria-label={`Vote on: ${c.content}`}>
                    <button
                      className={mine === 1 ? 'on up' : 'up'}
                      aria-label="Upvote"
                      aria-pressed={mine === 1}
                      disabled={pending[c.id]}
                      onClick={() => vote(c.id, 1)}
                    >
                      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3l5.5 7h-11z" fill="currentColor" /></svg>
                    </button>
                    <span key={score} className="c-score" aria-live="polite">{score}</span>
                    <button
                      className={mine === -1 ? 'on down' : 'down'}
                      aria-label="Downvote"
                      aria-pressed={mine === -1}
                      disabled={pending[c.id]}
                      onClick={() => vote(c.id, -1)}
                    >
                      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13l5.5-7h-11z" fill="currentColor" /></svg>
                    </button>
                  </div>
                </li>
              )
            })}
          </ol>

          <div className="c-up-next">
            <p>
              {votedCount === 0
                ? 'No votes from you yet on this photo.'
                : `You voted on ${votedCount} of ${meme.captions.length} captions. Your votes are saved.`}
            </p>
            {nextId ? (
              <Link href={`/memes/${nextId}`} className={`c-btn ${votedCount > 0 ? 'c-btn-primary' : 'c-btn-outline'}`}>
                Next meme <span aria-hidden="true">→</span>
              </Link>
            ) : (
              <Link href="/memes/battle" className="c-btn c-btn-outline">That’s the last one. Play Battle <span aria-hidden="true">→</span></Link>
            )}
          </div>
        </section>
      </div>


      {toast && <div className="c-toast" role="status">{toast}</div>}
    </>
  )
}