// src/components/kya/useKyaLoad.js — how the KYA pages read: only the newest request may apply its answer (a filter or window
// changed, or the page left), a failed refresh keeps the last data, and the next success clears the error.
import { useCallback, useEffect, useState } from 'react'
import { useResetOnChange } from '../../hooks/useResetOnChange'
import { errorText } from './kyaFormat'

const LOADING = Object.freeze({ data: null, error: null, loading: true })
export const loadedState = (data) => ({ data, error: null, loading: false })
export const failedState = (previous, error) => ({ data: previous.data, error, loading: false })

/** Starts `request`; the returned function makes its answer, good or bad, apply nothing. */
export function startLoad(request, onData, onError) {
  let live = true
  request().then(data => { if (live) onData(data) }, err => { if (live) onError(err) })
  return () => { live = false }
}

/** `run(task)` does nothing while an earlier task has not settled (no double submit). */
export function createFlight() {
  let busy = false
  return async (task) => {
    if (busy) return undefined
    busy = true
    try { return await task() } finally { busy = false }
  }
}

/** { data, error, loading, reload }. `path` null: nothing is requested. `request` must be a stable function. */
export function useKyaLoad(path, request) {
  const [state, setState] = useState(LOADING)
  const [tick, setTick] = useState(0)
  useResetOnChange(path, () => setState(LOADING))
  useEffect(() => {
    if (!path) return undefined
    return startLoad(() => request(path), data => setState(loadedState(data)), err => setState(previous => failedState(previous, errorText(err))))
  }, [path, request, tick])
  const reload = useCallback(() => { setState(previous => ({ ...previous, loading: true })); setTick(t => t + 1) }, [])
  return { ...state, reload }
}
