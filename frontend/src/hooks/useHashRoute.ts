import { useEffect, useState } from 'react'

export type PageKey = 'overview' | 'write' | 'workflow' | 'bible' | 'history' | 'usage' | 'settings'

const validPages = new Set<PageKey>(['overview', 'write', 'workflow', 'bible', 'history', 'usage', 'settings'])

function readPage(): PageKey {
  const route = window.location.hash.replace(/^#\/?/, '').split('/')[0] as PageKey
  return validPages.has(route) ? route : 'overview'
}

export function useHashRoute() {
  const [page, setPage] = useState<PageKey>(readPage)

  useEffect(() => {
    const update = () => setPage(readPage())
    window.addEventListener('hashchange', update)
    if (!window.location.hash) window.location.hash = '#/overview'
    return () => window.removeEventListener('hashchange', update)
  }, [])

  const navigate = (next: PageKey) => {
    if (next !== page) window.location.hash = `#/${next}`
  }

  return { page, navigate }
}
