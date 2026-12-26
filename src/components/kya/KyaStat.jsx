// src/components/kya/KyaStat.jsx — one value of a KYA status card.
export default function Stat({ label, children }) {
  return <div className="rounded-lg bg-gray-800/60 p-3"><div className="text-xs text-gray-500">{label}</div><div className="tabular-nums text-white">{children}</div></div>
}
