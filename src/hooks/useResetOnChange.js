import { useState } from 'react'

/**
 * Runs `reset` during render when `key` changes (never on the first render), so
 * the previous selection's data is gone before anything paints. `key` is compared
 * with Object.is: pass a primitive or an object whose identity is stable.
 */
export function useResetOnChange(key, reset) {
  const [seen, setSeen] = useState(key)
  if (!Object.is(seen, key)) {
    setSeen(key)
    reset()
  }
}
