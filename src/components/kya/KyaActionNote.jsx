// src/components/kya/KyaActionNote.jsx — what the server answered to the last analyst action (a live region, always present).
export default function KyaActionNote({ note }) {
  return <div role="status" className={`text-xs ${note?.ok ? 'text-emerald-300' : 'text-red-300'}`}>{note?.text}</div>
}
