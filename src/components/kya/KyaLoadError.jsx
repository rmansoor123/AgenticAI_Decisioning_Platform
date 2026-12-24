// src/components/kya/KyaLoadError.jsx — a failed read, in words, with a retry; `stale` when older data is still on screen.
export default function KyaLoadError({ error, stale = false, busy = false, onRetry }) {
  if (!error) return null
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-red-300">
      <span>{error}</span>
      {stale && <span className="text-amber-300">Could not refresh: the data below is stale (last successful load).</span>}
      <button type="button" disabled={busy} onClick={onRetry} className="rounded-lg border border-gray-700 px-3 py-1 text-xs text-gray-200 hover:bg-gray-800 disabled:opacity-50">{busy ? 'Retrying…' : 'Retry'}</button>
    </div>
  )
}
