import { useState, useEffect } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useResetOnChange } from './useResetOnChange'

/**
 * Form state for the live evaluation pages. The seller comes from ?sellerId=,
 * otherwise a random known seller is filled in once the list has loaded,
 * unless one has already been chosen.
 */
export function useSellerForm(generate) {
  const [searchParams] = useSearchParams()
  const urlSellerId = searchParams.get('sellerId') || ''
  const [sellers, setSellers] = useState([])
  const [errors, setErrors] = useState({})
  const [formData, setFormData] = useState(() => {
    const initial = generate()
    return urlSellerId ? { ...initial, sellerId: urlSellerId } : initial
  })

  const handleChange = (field, value) => {
    setFormData(prev => ({ ...prev, [field]: value }))
    if (errors[field]) setErrors(prev => ({ ...prev, [field]: null }))
  }

  useResetOnChange(urlSellerId, () => { if (urlSellerId) handleChange('sellerId', urlSellerId) })

  useEffect(() => {
    let cancelled = false
    fetch('/api/onboarding/sellers?limit=200')
      .then(r => r.json())
      .then(json => {
        if (cancelled || !json.success || !json.data) return
        const list = json.data.map(s => ({
          sellerId: s.sellerId,
          name: s.businessName || s.sellerId,
          risk: s.riskTier || 'unknown'
        }))
        setSellers(list)
        if (!list.length) return
        const { sellerId } = list[Math.floor(Math.random() * list.length)]
        setFormData(prev => (prev.sellerId ? prev : { ...prev, sellerId }))
        setErrors(prev => (prev.sellerId ? { ...prev, sellerId: null } : prev))
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  return { formData, setFormData, errors, setErrors, handleChange, sellers }
}
