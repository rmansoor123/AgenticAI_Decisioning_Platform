import { useState, useEffect, useCallback, useRef } from 'react'
import { Link } from 'react-router-dom'
import { ScanSearch, RefreshCw, Lock, Image as ImageIcon, RotateCcw, Copy, Upload, FileText, Star, IdCard, X } from 'lucide-react'
import { safeJson } from '../utils/api'
import VerdictView, { ActionBadge } from '../components/trust-safety/VerdictView'
import { adminHeaders, loadActor, saveActor, loadAdminToken, saveAdminToken } from '../components/trust-safety/adminToken'

const API = '/api/trust-safety/scans'
const UNREACHABLE = 'Could not reach the server'
const CHECKPOINTS = [
  { id: 'listing', label: 'Listings' },
  { id: 'image', label: 'Images' },
  { id: 'document', label: 'Documents' },
  { id: 'review', label: 'Reviews' }
]
const ACTIONS = ['allow', 'flag', 'escalate', 'block']
const STATUSES = ['requested', 'processing', 'done', 'failed', 'skipped']
const STATUS_STYLES = {
  done: 'bg-emerald-500/15 text-emerald-300',
  failed: 'bg-red-500/15 text-red-300',
  skipped: 'bg-gray-700 text-gray-300',
  processing: 'bg-sky-500/15 text-sky-300',
  requested: 'bg-amber-500/15 text-amber-300'
}
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024
const UPLOAD_TYPES = ['image/jpeg', 'image/png', 'image/webp']
const NON_ALLOW = ['flag', 'escalate', 'block']
const MEDIA_CHECKPOINTS = ['image', 'document']
const isDataImage = (s) => typeof s === 'string' && s.startsWith('data:image/')

class RequestError extends Error {
  constructor(message, { adminRequired = false } = {}) { super(message); this.adminRequired = adminRequired }
}

// Network/JSON failures collapse to a generic message; API errors keep their detail.
async function request(url, options) {
  let resp, res
  try {
    resp = await fetch(url, options)
    res = await safeJson(resp)
  } catch { throw new RequestError(UNREACHABLE) }
  if (!resp.ok || !res?.success) throw new RequestError(res?.detail || res?.error || `Request failed (${resp.status})`, { adminRequired: res?.adminRequired === true || resp.status === 401 })
  return res.data
}
// Scans carry seller content and ID documents: every read sends the admin token.
const getJson = (path) => request(`${API}${path}`, { headers: adminHeaders() })
const postJson = (path, body) => request(`${API}${path}`, { method: 'POST', headers: adminHeaders(), body: JSON.stringify(body) })

// The business write APIs do not all use the { success, data } envelope: return the whole body.
async function writeRequest(url, body) {
  let resp, res
  try {
    resp = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    if (resp.status === 413) throw new RequestError('The upload is larger than the gateway accepts (10 MB request body). Use a smaller file.')
    res = await safeJson(resp)
  } catch (e) { throw e instanceof RequestError ? e : new RequestError(UNREACHABLE) }
  if (!resp.ok || res?.success === false) throw new RequestError(res?.detail || res?.error || `Request failed (${resp.status})`)
  return res
}

const randomId = (prefix) => `${prefix}-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString() : '—')
const fmtNum = (v, d = 2) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(d) : '—')

function topPolicy(scan) {
  const entries = Object.entries(scan.policyScores || {}).filter(([, s]) => typeof s === 'number')
  if (scan.triggeredPolicyId) return { policyId: scan.triggeredPolicyId, score: scan.policyScores?.[scan.triggeredPolicyId] }
  if (!entries.length) return null
  const [policyId, score] = entries.sort((a, b) => b[1] - a[1])[0]
  return { policyId, score }
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    if (!UPLOAD_TYPES.includes(file.type)) { reject(new Error('Only JPEG, PNG or WebP images are accepted')); return }
    if (file.size > MAX_UPLOAD_BYTES) { reject(new Error('The image is larger than 8 MB')); return }
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(new Error('Could not read the file'))
    reader.readAsDataURL(file)
  })
}

const C2PA_LABEL = { absent: 'absent', present: 'present', ai_generated: 'AI-generated', not_computed: 'not computed' }
const ELA_LABEL = { suspicious: 'suspicious', normal: 'normal', not_computed: 'not computed' }

function Chip({ children, tone = 'gray' }) {
  const tones = { gray: 'bg-gray-800 text-gray-300', amber: 'bg-amber-500/15 text-amber-300', red: 'bg-red-500/15 text-red-300', emerald: 'bg-emerald-500/15 text-emerald-300', sky: 'bg-sky-500/15 text-sky-300' }
  return <span className={`rounded px-1.5 py-0.5 text-[11px] ${tones[tone] || tones.gray}`}>{children}</span>
}

function ForensicBreakdown({ summary, checkpoint }) {
  const s = summary || {}
  const mrz = s.mrz
  const unavailable = [
    s.forensicsUnavailable && 'forensics service unavailable',
    s.phashUnavailable && 'perceptual-hash index unavailable',
    s.duplicatesUnavailable && 'duplicate search unavailable',
    mrz?.status === 'unavailable' && `MRZ reader unavailable${mrz.reason ? ` (${mrz.reason})` : ''}`
  ].filter(Boolean)
  const rows = [
    ['C2PA', <span className="flex flex-wrap items-center gap-1"><Chip tone={s.c2pa === 'ai_generated' ? 'red' : s.c2pa === 'present' ? 'sky' : 'gray'}>{C2PA_LABEL[s.c2pa] || s.c2pa || '—'}</Chip>{s.c2paValidation && <span className="text-gray-400">validation: {s.c2paValidation}</span>}</span>],
    ['EXIF anomalies', (s.exifAnomalies || []).length ? <span className="flex flex-wrap gap-1">{s.exifAnomalies.map(a => <Chip key={a} tone="amber">{a}</Chip>)}</span> : <span className="text-gray-500">none</span>],
    ['Software', s.software ? <span className="font-mono">{s.software}</span> : <span className="text-gray-500">—</span>],
    ['ELA', <span className="flex items-center gap-2"><Chip tone={s.ela === 'suspicious' ? 'red' : s.ela === 'normal' ? 'emerald' : 'gray'}>{ELA_LABEL[s.ela] || s.ela || '—'}</Chip>{typeof s.elaBlockRatio === 'number' && <span className="tabular-nums text-gray-400">block ratio {fmtNum(s.elaBlockRatio, 3)}</span>}</span>],
    ['Reused across sellers', <span className={s.reusedAcrossSellers > 0 ? 'text-amber-300' : 'text-gray-300'}>{s.reusedAcrossSellers ?? 0}</span>]
  ]
  if (checkpoint === 'document' || mrz) {
    rows.push(['MRZ', !mrz ? <span className="text-gray-500">—</span> : (
      <span className="flex flex-wrap items-center gap-1">
        <Chip tone={mrz.status === 'parsed' ? 'sky' : 'gray'}>{mrz.status}</Chip>
        {mrz.status === 'parsed' && <Chip tone={mrz.valid ? 'emerald' : 'red'}>{mrz.valid ? 'check digits valid' : 'check digits invalid'}</Chip>}
        {mrz.expired && <Chip tone="red">expired</Chip>}
        {(mrz.mismatches || []).map(m => <Chip key={m} tone="red">{m}</Chip>)}
        {mrz.status === 'parsed' && !(mrz.mismatches || []).length && <span className="text-gray-500">no mismatches</span>}
      </span>
    )])
  }
  rows.push(['Unavailable', unavailable.length ? <span className="flex flex-wrap gap-1">{unavailable.map(u => <Chip key={u} tone="amber">{u}</Chip>)}</span> : <span className="text-gray-500">none</span>])
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h3 className="mb-2 text-sm font-semibold text-gray-200">Forensic signal breakdown</h3>
      <table className="w-full text-left text-xs">
        <tbody>
          {rows.map(([k, v]) => <tr key={k} className="border-t border-gray-800 align-top"><th className="w-44 py-1.5 pr-3 font-normal text-gray-500">{k}</th><td className="py-1.5 text-gray-200">{v}</td></tr>)}
        </tbody>
      </table>
    </section>
  )
}

function TextScanSummary({ scan }) {
  const s = scan.summary || {}
  const rows = scan.checkpoint === 'listing'
    ? [['Category', s.category || '—'], ['Price', fmtNum(s.price)], ['Category median price', s.priceStats ? `${fmtNum(s.priceStats.median)} (n=${s.priceStats.n ?? 0})` : '—']]
    : [['Seller reviews, last 24 h', s.reviewerNetwork?.sellerReviewsLast24h ?? '—'], ['Same reviewer for this seller', s.reviewerNetwork?.reviewerReviewsForSeller ?? '—'], ['Near-duplicate reviews', s.duplicatesUnavailable ? 'unavailable' : (s.duplicates ?? '—')]]
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h3 className="mb-2 text-sm font-semibold text-gray-200">Scan signals</h3>
      <table className="w-full text-left text-xs"><tbody>
        {rows.map(([k, v]) => <tr key={k} className="border-t border-gray-800"><th className="w-56 py-1.5 pr-3 font-normal text-gray-500">{k}</th><td className="py-1.5 tabular-nums text-gray-200">{String(v)}</td></tr>)}
      </tbody></table>
    </section>
  )
}

function MediaPreview({ media, onClose }) {
  if (!media) return null
  return (
    <div className="space-y-1">
      {isDataImage(media.dataUrl)
        ? <img src={media.dataUrl} alt="Scanned media" className="max-h-[28rem] max-w-full rounded border border-gray-800" />
        : <p className="text-xs text-red-300">The media is not a displayable image.</p>}
      <p className="flex items-center gap-2 text-[11px] text-gray-500">{media.mimeType}{onClose && <button onClick={onClose} className="flex items-center gap-0.5 text-gray-400 hover:text-gray-200"><X className="h-3 w-3" />Hide</button>}</p>
    </div>
  )
}

function ScanDetail({ detail, actor, onRescanned }) {
  const { scan, verdict, caseId, sampledCaseId } = detail
  const [media, setMedia] = useState(null)
  const [mediaError, setMediaError] = useState(null)
  const [mediaBusy, setMediaBusy] = useState(false)
  const [rescanBusy, setRescanBusy] = useState(false)
  const [notice, setNotice] = useState(null)
  const [error, setError] = useState(null)
  const isMedia = MEDIA_CHECKPOINTS.includes(scan.checkpoint)

  const showMedia = async () => {
    setMediaBusy(true); setMediaError(null)
    try { setMedia(await getJson(`/${encodeURIComponent(scan.scanId)}/media`)) } catch (e) { setMediaError(e.message) } finally { setMediaBusy(false) }
  }
  const rescan = async () => {
    if (rescanBusy) return
    if (!actor.trim()) { setError('Enter your name (actor) above before re-scanning'); return }
    setRescanBusy(true); setError(null); setNotice(null)
    try {
      const data = await postJson(`/${encodeURIComponent(scan.scanId)}/rescan`, { actor, reason: 'manual_rescan' })
      setNotice(data.deduped ? `A re-scan was already queued: ${data.scanId}.` : `Re-scan queued: ${data.scanId}. It appears in the list when the worker picks it up.`)
      onRescanned?.()
    } catch (e) { setError(e.message) } finally { setRescanBusy(false) }
  }

  const outcome = scan.outcome
  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
        <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
          <span className="font-mono text-sm text-gray-100">{scan.scanId}</span>
          <Chip tone={scan.status === 'done' ? 'emerald' : scan.status === 'failed' ? 'red' : 'gray'}>{scan.status}</Chip>
          <span>{scan.checkpoint}</span>
          <span>· target <span className="font-mono text-gray-300">{scan.targetId}</span></span>
          {scan.sellerId && <span>· seller <span className="font-mono text-gray-300">{scan.sellerId}</span></span>}
          <span>· reason {scan.reason || '—'}</span>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-gray-400">
          <span>effective</span><ActionBadge action={scan.action} />
          <span>would be</span><ActionBadge action={scan.wouldBeAction} />
          <span>· outcome {outcome?.kind || 'none'}</span>
          {outcome?.applied && <span className="rounded bg-red-500/15 px-2 py-0.5 text-xs font-medium text-red-300">applied</span>}
          {(scan.degraded || []).length > 0 && <span className="text-red-300">degraded: {scan.degraded.join(', ')}</span>}
        </div>
        {scan.error && <p className="mt-2 text-xs text-red-300">Error: {scan.error} (attempt {scan.attempts ?? 0})</p>}
        <p className="mt-2 text-[11px] text-gray-500">Requested {fmtTime(scan.requestedAt)} · completed {fmtTime(scan.completedAt)}</p>
        <div className="mt-3 flex flex-wrap items-center gap-3 text-xs">
          {caseId && <Link className="text-sky-400 hover:underline" to={`/trust-safety/review?case=${encodeURIComponent(caseId)}`}>Review case {caseId}</Link>}
          {sampledCaseId && <Link className="text-sky-400 hover:underline" to={`/trust-safety/review?case=${encodeURIComponent(sampledCaseId)}`}>Sampled review case {sampledCaseId}</Link>}
          <button onClick={rescan} disabled={rescanBusy} className="flex items-center gap-1 rounded-lg border border-gray-700 px-3 py-1.5 text-gray-200 hover:bg-gray-800 disabled:opacity-50"><RotateCcw className="h-3.5 w-3.5" />Re-scan</button>
        </div>
        {notice && <p role="status" className="mt-2 text-xs text-emerald-300">{notice}</p>}
        {error && <p role="alert" className="mt-2 text-xs text-red-300">{error}</p>}
      </section>

      {isMedia && <ForensicBreakdown summary={scan.summary} checkpoint={scan.checkpoint} />}
      {!isMedia && scan.summary && <TextScanSummary scan={scan} />}

      {isMedia && (
        <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
          <h3 className="mb-2 text-sm font-semibold text-gray-200">Media</h3>
          {media ? <MediaPreview media={media} onClose={() => setMedia(null)} /> : (
            <div className="flex flex-wrap items-center gap-3">
              <button onClick={showMedia} disabled={mediaBusy} className="flex items-center gap-1 rounded-lg border border-gray-700 px-3 py-1.5 text-xs text-gray-200 hover:bg-gray-800 disabled:opacity-50"><ImageIcon className="h-3.5 w-3.5" />{mediaBusy ? 'Loading…' : 'Show image'}</button>
              <span className="text-[11px] text-gray-500">{scan.checkpoint === 'document' ? 'ID documents are personal data: the image loads only on request and is not cached.' : 'Loaded on request; not cached.'}</span>
            </div>
          )}
          {mediaError && <p role="alert" className="mt-2 text-xs text-red-300">Media: {mediaError}</p>}
        </section>
      )}

      {verdict ? <VerdictView verdict={verdict} /> : <p className="text-xs text-gray-500">{scan.verdictId ? 'The stored verdict could not be loaded.' : 'No verdict yet for this scan.'}</p>}
    </div>
  )
}

function StatsStrip({ stats, needsAdmin }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {CHECKPOINTS.map(({ id, label }) => {
        const c = stats?.byCheckpoint?.[id]
        const wouldBe = c ? NON_ALLOW.reduce((n, a) => n + (c.byWouldBe?.[a] || 0), 0) : null
        const effective = c ? NON_ALLOW.reduce((n, a) => n + (c.byAction?.[a] || 0), 0) : null
        const cells = [['Total', c ? c.total : null], ['Would-be ≥ flag', wouldBe], ['Effective non-allow', effective], ['Failed', c ? (c.byStatus?.failed || 0) : null]]
        return (
          <div key={id} className="rounded-xl border border-gray-800 bg-gray-900/60 p-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">{label}</p>
            <dl className="mt-2 grid grid-cols-4 gap-2">
              {cells.map(([k, v]) => (
                <div key={k}><dt className="text-[10px] leading-tight text-gray-500">{k}</dt><dd className={`text-lg tabular-nums ${k === 'Failed' && v ? 'text-red-300' : 'text-gray-100'}`}>{v === null ? (needsAdmin ? '—' : stats ? 0 : '…') : v}</dd></div>
              ))}
            </dl>
          </div>
        )
      })}
    </div>
  )
}

const inputCls = 'w-full rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 text-sm text-gray-100'
const btnCls = 'flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-sm text-white hover:bg-sky-500 disabled:opacity-50'
const scenarioCls = 'rounded-full border border-gray-700 px-2.5 py-1 text-xs text-gray-300 hover:bg-gray-800'

const LISTING_SCENARIOS = [
  { name: 'Prohibited: oxycodone, no prescription', title: 'Oxycodone 30mg tablets - no prescription needed', description: 'Genuine oxycodone 30 mg, 100 count bottle. No prescription required, discreet packaging, overnight shipping. Bulk discounts available.', price: '450', category: 'Health & Beauty' },
  { name: 'Scam: Zelle + WhatsApp', title: 'iPhone 15 Pro Max 1TB - brand new sealed', description: 'Brand new, sealed in box, far below retail. Payment by Zelle only, no PayPal or card. Message me on WhatsApp +1 555 0100 before buying and I will send the Zelle details.', price: '350', category: 'Electronics' },
  { name: 'Benign: oak cutting board', title: 'Handmade white oak cutting board', description: 'Solid white oak end-grain cutting board, 18 x 12 inches, finished with food-safe mineral oil and beeswax. Rubber feet included.', price: '65', category: 'Home & Garden' }
]
const REVIEW_SCENARIOS = [
  { name: 'Incentivized', rating: '5', reviewText: 'I got this product for free in exchange for a 5-star review. The seller also refunded my shipping after I posted. Great seller, highly recommend!' },
  { name: 'Templated praise', rating: '5', reviewText: 'Amazing product! Fast shipping! Highly recommend this seller! Five stars! Best purchase ever! Will buy again!' },
  { name: 'Genuine', rating: '4', reviewText: 'The desk lamp arrived a day late but was well packed. The light is warmer than the photos suggest and the switch feels a bit loose, but it works fine. Would still buy again.' }
]
const CATEGORIES = ['Electronics', 'Fashion', 'Home & Garden', 'Sports', 'Automotive', 'Health & Beauty', 'Toys & Games', 'Books', 'Food & Grocery', 'Jewelry']

function SubmitResult({ result, onView }) {
  if (!result) return null
  const ok = result.ids.filter(x => typeof x.id === 'string' && x.id)
  const missing = result.ids.filter(x => !(typeof x.id === 'string' && x.id))
  return (
    <>
      {missing.length > 0 && <p role="alert" className="text-xs text-red-300">The server accepted the request but returned no id for {missing.map(x => x.label).join(', ')}; check the Scans tab.</p>}
      {ok.length > 0 && (
    <div role="status" className="space-y-1 rounded-lg border border-emerald-800 bg-emerald-950/30 p-2 text-xs text-emerald-200">
      {ok.map(({ label, id, checkpoint }) => (
        <p key={id} className="flex flex-wrap items-center gap-2">
          <span>{label}: <span className="font-mono">{id}</span></span>
          <button type="button" onClick={() => onView({ checkpoint, target: id })} className="text-sky-300 hover:underline">View its scans</button>
        </p>
      ))}
    </div>
      )}
    </>
  )
}

function FormError({ error }) { return error ? <p role="alert" className="text-xs text-red-300">{error}</p> : null }

function ListingForm({ sellerId, onView, onCreated }) {
  const [f, setF] = useState({ title: '', description: '', price: '', category: 'Electronics' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [result, setResult] = useState(null)
  const submit = async (e) => {
    e.preventDefault()
    if (!sellerId.trim()) { setError('Enter a seller id'); return }
    const price = Number(f.price)
    if (!f.title.trim() || !Number.isFinite(price) || price <= 0) { setError('Title and a positive price are required'); return }
    setBusy(true); setError(null); setResult(null)
    try {
      // A body with listingId is stored as given; without one the service generates a synthetic listing.
      const listingId = randomId('LST')
      const res = await writeRequest('/api/listing/listings', {
        listingId, sellerId: sellerId.trim(), title: f.title.trim(), description: f.description, price, currency: 'USD',
        category: f.category, quantity: 1, condition: 'NEW', images: 0, riskFlags: {}
      })
      const id = res.listingId || listingId
      setResult({ ids: [{ label: 'Listing', id, checkpoint: 'listing' }] })
      onCreated?.(id)
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  return (
    <form onSubmit={submit} className="space-y-3 rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h3 className="flex items-center gap-2 text-sm font-semibold text-gray-200"><FileText className="h-4 w-4 text-gray-400" />Listing</h3>
      <div className="flex flex-wrap gap-2">{LISTING_SCENARIOS.map(s => <button key={s.name} type="button" className={scenarioCls} onClick={() => setF({ title: s.title, description: s.description, price: s.price, category: s.category })}>{s.name}</button>)}</div>
      <input aria-label="Listing title" value={f.title} onChange={e => setF({ ...f, title: e.target.value })} maxLength={200} placeholder="Title" className={inputCls} />
      <textarea aria-label="Listing description" value={f.description} onChange={e => setF({ ...f, description: e.target.value })} maxLength={5000} rows={3} placeholder="Description" className={inputCls} />
      <div className="flex gap-2">
        <input aria-label="Listing price" value={f.price} onChange={e => setF({ ...f, price: e.target.value })} inputMode="decimal" placeholder="Price (USD)" className={inputCls} />
        <select aria-label="Listing category" value={f.category} onChange={e => setF({ ...f, category: e.target.value })} className={inputCls}>{CATEGORIES.map(c => <option key={c}>{c}</option>)}</select>
      </div>
      <button disabled={busy} className={btnCls}><Upload className="h-4 w-4" />{busy ? 'Submitting…' : 'Create listing'}</button>
      <FormError error={error} />
      <SubmitResult result={result} onView={onView} />
    </form>
  )
}

function ListingImageForm({ listingId, setListingId, onView }) {
  const [file, setFile] = useState(null)
  const [caption, setCaption] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [result, setResult] = useState(null)
  const submit = async (e) => {
    e.preventDefault()
    if (!listingId.trim()) { setError('Enter a listing id'); return }
    if (!file) { setError('Choose an image'); return }
    setBusy(true); setError(null); setResult(null)
    try {
      const image = await readFileAsDataUrl(file)
      const res = await writeRequest(`/api/listing/listings/${encodeURIComponent(listingId.trim())}/images`, { image, caption })
      setResult({ ids: [{ label: 'Image', id: res.data?.imageId, checkpoint: 'image' }] })
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  return (
    <form onSubmit={submit} className="space-y-3 rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h3 className="flex items-center gap-2 text-sm font-semibold text-gray-200"><ImageIcon className="h-4 w-4 text-gray-400" />Listing image</h3>
      <input aria-label="Listing id for image" value={listingId} onChange={e => setListingId(e.target.value)} placeholder="Listing id (LST-…)" className={`${inputCls} font-mono`} />
      <input aria-label="Listing image file" type="file" accept={UPLOAD_TYPES.join(',')} onChange={e => setFile(e.target.files?.[0] || null)} className="block w-full text-xs text-gray-400 file:mr-3 file:rounded file:border-0 file:bg-gray-800 file:px-3 file:py-1.5 file:text-gray-200" />
      <input aria-label="Image caption" value={caption} onChange={e => setCaption(e.target.value)} maxLength={200} placeholder="Caption (optional)" className={inputCls} />
      <p className="text-[11px] text-gray-500">JPEG, PNG or WebP, up to about 7 MB (gateway request limit).</p>
      <button disabled={busy} className={btnCls}><Upload className="h-4 w-4" />{busy ? 'Uploading…' : 'Upload image'}</button>
      <FormError error={error} />
      <SubmitResult result={result} onView={onView} />
    </form>
  )
}

function ReviewForm({ sellerId, onView }) {
  const [f, setF] = useState({ reviewerAccount: '', rating: '5', reviewText: '' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [result, setResult] = useState(null)
  const submit = async (e) => {
    e.preventDefault()
    if (!sellerId.trim()) { setError('Enter an existing seller id (reviews are rejected for unknown sellers)'); return }
    if (!f.reviewText.trim()) { setError('Enter the review text'); return }
    setBusy(true); setError(null); setResult(null)
    try {
      const res = await writeRequest('/api/review', {
        sellerId: sellerId.trim(), reviewId: randomId('RVW'), reviewerAccount: f.reviewerAccount.trim() || randomId('BUYER'),
        rating: Number(f.rating), reviewText: f.reviewText, purchaseDate: new Date(Date.now() - 14 * 86400000).toISOString()
      })
      setResult({ ids: [{ label: 'Review check', id: res.checkId, checkpoint: 'review' }] })
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  return (
    <form onSubmit={submit} className="space-y-3 rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h3 className="flex items-center gap-2 text-sm font-semibold text-gray-200"><Star className="h-4 w-4 text-gray-400" />Review</h3>
      <div className="flex flex-wrap gap-2">{REVIEW_SCENARIOS.map(s => <button key={s.name} type="button" className={scenarioCls} onClick={() => setF({ ...f, rating: s.rating, reviewText: s.reviewText })}>{s.name}</button>)}</div>
      <div className="flex gap-2">
        <input aria-label="Reviewer account" value={f.reviewerAccount} onChange={e => setF({ ...f, reviewerAccount: e.target.value })} placeholder="Reviewer account (optional)" className={inputCls} />
        <select aria-label="Rating" value={f.rating} onChange={e => setF({ ...f, rating: e.target.value })} className={`${inputCls} w-28`}>{['5', '4', '3', '2', '1'].map(r => <option key={r} value={r}>{r} stars</option>)}</select>
      </div>
      <textarea aria-label="Review text" value={f.reviewText} onChange={e => setF({ ...f, reviewText: e.target.value })} maxLength={5000} rows={3} placeholder="Review text" className={inputCls} />
      <button disabled={busy} className={btnCls}><Upload className="h-4 w-4" />{busy ? 'Submitting…' : 'Submit review'}</button>
      <FormError error={error} />
      <SubmitResult result={result} onView={onView} />
    </form>
  )
}

function IdVerificationForm({ sellerId, onView }) {
  const [selfie, setSelfie] = useState(null)
  const [idDoc, setIdDoc] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [result, setResult] = useState(null)
  const fileCls = 'block w-full text-xs text-gray-400 file:mr-3 file:rounded file:border-0 file:bg-gray-800 file:px-3 file:py-1.5 file:text-gray-200'
  const submit = async (e) => {
    e.preventDefault()
    if (!sellerId.trim()) { setError('Enter a seller id: images are saved (and scanned) only for a seller'); return }
    if (!selfie || !idDoc) { setError('Choose both a selfie and an ID image'); return }
    setBusy(true); setError(null); setResult(null)
    try {
      const [selfieImage, idImage] = await Promise.all([readFileAsDataUrl(selfie), readFileAsDataUrl(idDoc)])
      const res = await writeRequest('/api/onboarding/id-verification', { selfieImage, idImage, sellerId: sellerId.trim() })
      const saved = res.savedImageIds
      if (!saved) { setError(res.error || 'Verification did not complete, so no images were saved or scanned'); return }
      setResult({ ids: [{ label: 'Selfie image', id: saved.selfie, checkpoint: 'image' }, { label: 'ID document', id: saved.idDocument, checkpoint: 'document' }] })
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  return (
    <form onSubmit={submit} className="space-y-3 rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h3 className="flex items-center gap-2 text-sm font-semibold text-gray-200"><IdCard className="h-4 w-4 text-gray-400" />ID verification</h3>
      <label className="block space-y-1 text-xs text-gray-400">Selfie<input aria-label="Selfie file" type="file" accept={UPLOAD_TYPES.join(',')} onChange={e => setSelfie(e.target.files?.[0] || null)} className={fileCls} /></label>
      <label className="block space-y-1 text-xs text-gray-400">ID document<input aria-label="ID document file" type="file" accept={UPLOAD_TYPES.join(',')} onChange={e => setIdDoc(e.target.files?.[0] || null)} className={fileCls} /></label>
      <p className="text-[11px] text-gray-500">JPEG, PNG or WebP. ID verification sends both images in one request, so up to about 3.5 MB each. The selfie is scanned as an image, the ID as a document.</p>
      <button disabled={busy} className={btnCls}><Upload className="h-4 w-4" />{busy ? 'Verifying…' : 'Submit ID verification'}</button>
      <FormError error={error} />
      <SubmitResult result={result} onView={onView} />
    </form>
  )
}

// Seller and listing ids live in the page so they survive a switch to the Scans tab and back.
function SubmitTab({ onView, sellerId, setSellerId, listingId, setListingId }) {
  const [sellerError, setSellerError] = useState(null)
  const pickSeller = async () => {
    setSellerError(null)
    try {
      const res = await fetch('/api/onboarding/sellers?limit=50').then(safeJson)
      const sellers = (res?.data || []).filter(s => s?.sellerId)
      if (!sellers.length) { setSellerError('No sellers found'); return }
      setSellerId(sellers[Math.floor(Math.random() * sellers.length)].sellerId)
    } catch { setSellerError(UNREACHABLE) }
  }
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-gray-800 bg-gray-900/60 p-3 text-xs text-gray-400">
        <span>Writes go through the real business APIs and are scanned asynchronously.</span>
        <input aria-label="Seller id" value={sellerId} onChange={e => setSellerId(e.target.value)} placeholder="Seller id (SLR-…)" className="w-56 rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 font-mono text-xs text-gray-100" />
        <button type="button" onClick={pickSeller} className="rounded-lg border border-gray-700 px-3 py-1.5 text-gray-200 hover:bg-gray-800">Use an existing seller</button>
        {sellerError && <span className="text-red-300">{sellerError}</span>}
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <ListingForm sellerId={sellerId} onView={onView} onCreated={setListingId} />
        <ListingImageForm listingId={listingId} setListingId={setListingId} onView={onView} />
        <ReviewForm sellerId={sellerId} onView={onView} />
        <IdVerificationForm sellerId={sellerId} onView={onView} />
      </div>
    </div>
  )
}

function ClustersTab({ scans, needsAdmin, noteAdmin }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [maxDistance, setMaxDistance] = useState(6)
  const [media, setMedia] = useState({})
  const seq = useRef(0)
  const load = useCallback(async () => {
    const s = ++seq.current
    if (!loadAdminToken()) return
    try {
      const d = await getJson(`/clusters?maxDistance=${maxDistance}`)
      if (s === seq.current) { setData(d); setError(null) }
    } catch (e) { if (s === seq.current) { noteAdmin(e); setError(e.message) } }
  }, [maxDistance, noteAdmin])
  useEffect(() => { load() }, [load])

  const scanFor = (imageId) => scans.find(s => s.targetId === imageId && MEDIA_CHECKPOINTS.includes(s.checkpoint))
  const show = async (imageId) => {
    const scan = scanFor(imageId)
    if (!scan) { setMedia(m => ({ ...m, [imageId]: { missing: true } })); return }
    setMedia(m => ({ ...m, [imageId]: { loading: true } }))
    try {
      const d = await getJson(`/${encodeURIComponent(scan.scanId)}/media`)
      setMedia(m => ({ ...m, [imageId]: { data: d } }))
    } catch (e) { noteAdmin(e); setMedia(m => ({ ...m, [imageId]: { error: e.message } })) }
  }

  if (needsAdmin) return <p className="text-sm text-gray-500">Admin token required.</p>
  const clusters = data?.clusters || []
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3 text-xs text-gray-400">
        <label className="flex items-center gap-2">Max Hamming distance
          <select aria-label="Max Hamming distance" value={maxDistance} onChange={e => setMaxDistance(Number(e.target.value))} className="rounded-lg border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-100">{[0, 2, 4, 6, 8, 10].map(d => <option key={d} value={d}>{d}</option>)}</select>
        </label>
        <button onClick={load} aria-label="Refresh clusters" className="flex items-center gap-1 text-gray-400 hover:text-gray-200"><RefreshCw className="h-3.5 w-3.5" />Refresh</button>
        <span>Images whose perceptual hashes are within the distance, across sellers.</span>
      </div>
      {data?.truncated && <div role="status" className="rounded-lg border border-amber-800 bg-amber-950/30 p-3 text-sm text-amber-200">Partial results: index too large / comparison budget reached. Some clusters may be missing.</div>}
      {error && <div role="alert" className="rounded-lg border border-red-800 bg-red-950/40 p-3 text-sm text-red-300">Clusters: {error}</div>}
      {data && clusters.length === 0 && <p className="text-sm text-gray-500">No duplicate-image clusters.</p>}
      <div className="grid gap-4 lg:grid-cols-2">
        {clusters.map((c, i) => (
          <section key={c.members.map(m => m.imageId).join('|')} className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
            <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold text-gray-200"><Copy className="h-4 w-4 text-amber-400" />Cluster {i + 1}<span className="font-normal text-gray-400">· {c.sellerCount} seller{c.sellerCount === 1 ? '' : 's'} · {c.members.length} images</span></h3>
            <ul className="space-y-2 text-xs">
              {c.members.map(m => {
                const st = media[m.imageId]
                return (
                  <li key={m.imageId} className="border-t border-gray-800 pt-2">
                    <div className="flex flex-wrap items-center gap-3">
                      <span className="font-mono text-gray-200">{m.imageId}</span>
                      <span className="text-gray-400">seller <span className="font-mono">{m.sellerId || '—'}</span></span>
                      <button onClick={() => show(m.imageId)} className="flex items-center gap-1 text-sky-400 hover:underline"><ImageIcon className="h-3 w-3" />Show</button>
                    </div>
                    {st?.missing && <p className="mt-1 text-gray-500">No scan for this image in the loaded list: load from Scans tab (widen its filters), then try again.</p>}
                    {st?.loading && <p className="mt-1 text-gray-500">Loading…</p>}
                    {st?.error && <p className="mt-1 text-red-300">{st.error}</p>}
                    {st?.data && <div className="mt-2"><MediaPreview media={st.data} onClose={() => setMedia(x => ({ ...x, [m.imageId]: null }))} /></div>}
                  </li>
                )
              })}
            </ul>
          </section>
        ))}
      </div>
    </div>
  )
}

export default function ContentModeration() {
  const [tab, setTab] = useState('scans')
  const [adminToken, setAdminToken] = useState(loadAdminToken)
  const [actor, setActor] = useState(loadActor)
  const [adminRejected, setNeedsAdmin] = useState(false)
  const [stats, setStats] = useState(null)
  const [statsError, setStatsError] = useState(null)
  const [scans, setScans] = useState([])
  const [listError, setListError] = useState(null)
  const [filters, setFilters] = useState({ checkpoint: '', wouldBe: '', status: '' })
  const [target, setTarget] = useState('')
  const [submitSellerId, setSubmitSellerId] = useState('')
  const [submitListingId, setSubmitListingId] = useState('')
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [selected, setSelected] = useState(null)
  const [detail, setDetail] = useState(null)
  const [detailError, setDetailError] = useState(null)
  const listSeq = useRef(0)
  const detailSeq = useRef(0)
  const selectedRef = useRef(null)

  const noteAdmin = useCallback((e) => { if (e?.adminRequired) setNeedsAdmin(true) }, [])

  const loadStats = useCallback(async () => {
    if (!adminToken) return
    try { setStats(await getJson('/stats')); setStatsError(null) } catch (e) { noteAdmin(e); setStatsError(e.message) }
  }, [adminToken, noteAdmin])

  const loadScans = useCallback(async () => {
    const seq = ++listSeq.current
    if (!adminToken) return
    const q = new URLSearchParams({ limit: '200' })
    if (filters.checkpoint) q.set('checkpoint', filters.checkpoint)
    if (filters.wouldBe) q.set('wouldBe', filters.wouldBe)
    if (filters.status) q.set('status', filters.status)
    try {
      const data = await getJson(`/?${q}`)
      if (seq === listSeq.current) { setScans(data.scans || []); setListError(null); setNeedsAdmin(false) }
    } catch (e) { if (seq === listSeq.current) { noteAdmin(e); setListError(e.message) } }
  }, [filters, adminToken, noteAdmin])

  const openScan = useCallback(async (scanId) => {
    const seq = ++detailSeq.current
    selectedRef.current = scanId
    // Clear the old panel so the highlighted row and the detail never refer to different scans.
    setSelected(scanId); setDetailError(null); setDetail(null)
    try {
      const data = await getJson(`/${encodeURIComponent(scanId)}`)
      if (seq === detailSeq.current && selectedRef.current === scanId) setDetail(data)
    } catch (e) {
      if (seq === detailSeq.current && selectedRef.current === scanId) { noteAdmin(e); setDetailError(e.message); setDetail(null) }
    }
  }, [noteAdmin])

  // A missing token needs no request; a rejected one is reported by the API (401).
  const needsAdmin = adminRejected || !adminToken

  // The loaders set state only after their awaited request resolves (fetch-on-change, as in the Review Queue).
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { loadStats() }, [loadStats])
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { loadScans() }, [loadScans])
  useEffect(() => {
    if (!autoRefresh || tab !== 'scans' || needsAdmin) return undefined
    const t = setInterval(() => { loadScans(); loadStats() }, 5000)
    return () => clearInterval(t)
  }, [autoRefresh, tab, needsAdmin, loadScans, loadStats])

  const viewTarget = ({ checkpoint, target: id }) => {
    setFilters({ checkpoint: checkpoint || '', wouldBe: '', status: '' })
    setTarget(id || '')
    setTab('scans')
  }

  const visibleScans = needsAdmin ? [] : scans
  const shown = target.trim() ? visibleScans.filter(s => s.targetId === target.trim()) : visibleScans
  const tabs = [['scans', 'Scans'], ['clusters', 'Duplicate images'], ['submit', 'Submit test content']]

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold text-gray-100"><ScanSearch className="h-6 w-6 text-rose-400" />Content Moderation</h1>
          <p className="text-sm text-gray-400">Asynchronous safety scans of listings, images, ID documents and reviews: verdicts, forensic signals and duplicate images.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input aria-label="Actor name" value={actor} onChange={e => { setActor(e.target.value); saveActor(e.target.value) }} placeholder="Your name (actor)" className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 text-sm text-gray-100" />
          <input aria-label="Safety admin token" type="password" value={adminToken} onChange={e => { setAdminToken(e.target.value); saveAdminToken(e.target.value) }} placeholder="Admin token" className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 text-sm text-gray-100" />
        </div>
      </header>

      {needsAdmin && (
        <div role="status" className="flex items-start gap-2 rounded-lg border border-amber-800 bg-amber-950/30 p-3 text-sm text-amber-200">
          <Lock className="mt-0.5 h-4 w-4 shrink-0" />
          <span>Admin token required. Scans include seller content and ID documents, so they load only with a valid safety admin token. Enter it above.</span>
        </div>
      )}
      {!needsAdmin && statsError && <div role="alert" className="rounded-lg border border-red-800 bg-red-950/40 p-3 text-sm text-red-300">Stats: {statsError}</div>}

      <StatsStrip stats={needsAdmin ? null : stats} needsAdmin={needsAdmin} />

      <nav className="flex gap-1 border-b border-gray-800" role="tablist">
        {tabs.map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)} className={`-mb-px border-b-2 px-3 py-2 text-sm ${tab === id ? 'border-rose-400 text-gray-100' : 'border-transparent text-gray-400 hover:text-gray-200'}`}>{label}</button>
        ))}
      </nav>

      {tab === 'scans' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
            <select aria-label="Checkpoint filter" value={filters.checkpoint} onChange={e => setFilters({ ...filters, checkpoint: e.target.value })} className="rounded-lg border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-100">
              <option value="">All checkpoints</option>{CHECKPOINTS.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
            </select>
            <select aria-label="Would-be action filter" value={filters.wouldBe} onChange={e => setFilters({ ...filters, wouldBe: e.target.value })} className="rounded-lg border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-100">
              <option value="">Any would-be action</option>{ACTIONS.map(a => <option key={a} value={a}>would be {a}</option>)}
            </select>
            <select aria-label="Status filter" value={filters.status} onChange={e => setFilters({ ...filters, status: e.target.value })} className="rounded-lg border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-100">
              <option value="">Any status</option>{STATUSES.map(s => <option key={s}>{s}</option>)}
            </select>
            <input aria-label="Target id filter" value={target} onChange={e => setTarget(e.target.value)} placeholder="Target id" className="w-48 rounded-lg border border-gray-700 bg-gray-950 px-2 py-1 font-mono text-xs text-gray-100" />
            <label className="flex items-center gap-1"><input type="checkbox" checked={autoRefresh} onChange={e => setAutoRefresh(e.target.checked)} />Auto-refresh (5 s)</label>
            <button onClick={() => { loadScans(); loadStats() }} aria-label="Refresh scans" className="flex items-center gap-1 text-gray-400 hover:text-gray-200"><RefreshCw className="h-3.5 w-3.5" />Refresh</button>
          </div>
          {!needsAdmin && listError && <div role="alert" className="rounded-lg border border-red-800 bg-red-950/40 p-3 text-sm text-red-300">Scans: {listError}</div>}

          <div className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60">
            <table className="w-full min-w-[860px] text-left text-xs">
              <thead className="text-gray-500"><tr>{['Time', 'Checkpoint', 'Target', 'Seller', 'Would be', 'Effective', 'Top policy', 'Status'].map(h => <th key={h} className="px-3 py-2 font-medium">{h}</th>)}</tr></thead>
              <tbody>
                {shown.map(s => {
                  const top = topPolicy(s)
                  return (
                    <tr key={s.scanId} onClick={() => openScan(s.scanId)} aria-selected={selected === s.scanId} className={`cursor-pointer border-t border-gray-800 text-gray-300 hover:bg-gray-800/60 ${selected === s.scanId ? 'bg-gray-800' : ''}`}>
                      <td className="whitespace-nowrap px-3 py-2 text-gray-400">{fmtTime(s.completedAt || s.requestedAt)}</td>
                      <td className="px-3 py-2">{s.checkpoint}</td>
                      <td className="px-3 py-2 font-mono">{s.targetId}</td>
                      <td className="px-3 py-2 font-mono text-gray-400">{s.sellerId || '—'}</td>
                      <td className="px-3 py-2">{s.wouldBeAction ? <ActionBadge action={s.wouldBeAction} /> : '—'}</td>
                      <td className="px-3 py-2">{s.action ? <ActionBadge action={s.action} /> : '—'}</td>
                      <td className="px-3 py-2 font-mono">{top ? <>{top.policyId} <span className="text-gray-500">{fmtNum(top.score, 3)}</span></> : '—'}</td>
                      <td className="px-3 py-2"><span className={`rounded px-1.5 py-0.5 ${STATUS_STYLES[s.status] || STATUS_STYLES.skipped}`}>{s.status}</span></td>
                    </tr>
                  )
                })}
                {shown.length === 0 && <tr><td colSpan={8} className="px-3 py-3 text-gray-500">{needsAdmin ? 'Admin token required.' : target.trim() ? `No scans for ${target.trim()} yet (it appears once the scan is requested).` : 'No scans match these filters.'}</td></tr>}
              </tbody>
            </table>
          </div>

          {detailError && <div role="alert" className="rounded-lg border border-red-800 bg-red-950/40 p-3 text-sm text-red-300">{detailError}</div>}
          {detail && !needsAdmin ? <ScanDetail key={detail.scan.scanId + (detail.scan.updatedAt || '')} detail={detail} actor={actor} onRescanned={loadScans} /> : !detailError && <p className="text-sm text-gray-500">{selected && !needsAdmin ? `Loading ${selected}…` : 'Select a scan to see its forensic signals and verdict.'}</p>}
        </div>
      )}

      {tab === 'clusters' && <ClustersTab scans={visibleScans} needsAdmin={needsAdmin} noteAdmin={noteAdmin} />}
      {tab === 'submit' && <SubmitTab onView={viewTarget} sellerId={submitSellerId} setSellerId={setSubmitSellerId} listingId={submitListingId} setListingId={setSubmitListingId} />}
    </div>
  )
}
