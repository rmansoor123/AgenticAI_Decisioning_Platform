// The rows and the numbers of a list page (Returns, Buyer Trust): the newest 50, all or of one status. Lists need no login.
import { useCallback, useEffect, useState } from 'react'
import { startLoad } from '../kya/useKyaLoad'
import { safeJson } from '../../utils/api'

const LIMIT = 50
async function read(path) {
  const response = await fetch(path)
  const answer = await safeJson(response)
  if (!response.ok || !answer.success) throw new Error('not loaded')
  return answer
}

export function useRows(base) {
  const [status, setStatus] = useState('')
  const [tick, setTick] = useState(0)
  const [list, setList] = useState({ rows: [], total: 0, error: false })
  const [stats, setStats] = useState(null)
  useEffect(() => startLoad(
    () => read(`${base}?limit=${LIMIT}${status && `&status=${status}`}`),
    ({ data, pagination }) => setList({ rows: data, total: pagination?.total ?? data.length, error: false }),
    () => setList(previous => ({ ...previous, error: true }))
  ), [base, status, tick])
  useEffect(() => startLoad(() => read(`${base}/stats`), ({ data, stats: own }) => setStats(data ?? own), () => {}), [base, tick])
  const reload = useCallback(() => setTick(t => t + 1), [])
  return { ...list, stats, status, setStatus, reload }
}
