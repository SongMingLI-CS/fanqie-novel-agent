import { useSyncExternalStore } from 'react'

const mobileQuery = '(max-width: 767px)'

function subscribe(onChange: () => void) {
  const media = window.matchMedia?.(mobileQuery)
  if (!media) return () => {}
  media.addEventListener('change', onChange)
  return () => media.removeEventListener('change', onChange)
}

function snapshot() {
  return window.matchMedia?.(mobileQuery).matches ?? window.innerWidth < 768
}

export function useIsMobile() {
  return useSyncExternalStore(subscribe, snapshot, () => false)
}
