// src/components/seller-risk/Block.jsx — one titled part of the honest assessment.
export default function Block({ title, children }) {
  return <div className="space-y-1"><h4 className="text-xs font-semibold uppercase tracking-wide text-gray-400">{title}</h4>{children}</div>
}
