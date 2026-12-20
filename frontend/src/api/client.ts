export type ApiErrorPayload = {
  code?: string
  message?: string
  details?: Record<string, unknown>
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details: Record<string, unknown>
  readonly network: boolean

  constructor(
    message: string,
    options: { status?: number; code?: string; details?: Record<string, unknown>; network?: boolean } = {},
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = options.status ?? 0
    this.code = options.code ?? 'request_failed'
    this.details = options.details ?? {}
    this.network = options.network ?? false
  }
}

type ApiClientOptions = {
  getToken: () => string
  fetchImpl?: typeof fetch
  basePath?: string
}

type ApiRequestInit = Omit<RequestInit, 'body'> & { body?: unknown }

export class ApiClient {
  private readonly getToken: () => string
  private readonly fetchImpl: typeof fetch
  private readonly basePath: string

  constructor({ getToken, fetchImpl = globalThis.fetch.bind(globalThis), basePath = '/api' }: ApiClientOptions) {
    this.getToken = getToken
    this.fetchImpl = fetchImpl
    this.basePath = basePath.replace(/\/$/, '')
  }

  get<T>(path: string, signal?: AbortSignal): Promise<T> {
    return this.request<T>(path, { method: 'GET', signal })
  }

  post<T>(path: string, body: unknown = {}, signal?: AbortSignal): Promise<T> {
    return this.request<T>(path, { method: 'POST', body, signal })
  }

  patch<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    return this.request<T>(path, { method: 'PATCH', body, signal })
  }

  async download(path: string): Promise<Blob> {
    if (!/^\/api\/exports\/[a-zA-Z0-9_-]+\/download$/.test(path)) {
      throw new ApiError('导出链接无效')
    }
    return this.request<Blob>(path, { method: 'GET', redirect: 'error', cache: 'no-store' }, true)
  }

  async request<T>(path: string, init: ApiRequestInit = {}, binary = false): Promise<T> {
    const url = this.url(path)
    const headers = new Headers(init.headers)
    headers.set('Accept', binary ? 'application/octet-stream' : 'application/json')
    const token = this.getToken().trim()
    if (token) headers.set('Authorization', `Bearer ${token}`)
    const body = init.body
    if (body !== undefined && typeof body !== 'string' && !(body instanceof FormData)) {
      headers.set('Content-Type', 'application/json')
    }

    let response: Response
    const requestBody: BodyInit | null | undefined =
      body === undefined || body instanceof FormData
        ? body as BodyInit | null | undefined
        : typeof body === 'string'
          ? body
          : JSON.stringify(body)
    try {
      response = await this.fetchImpl(url, {
        ...init,
        mode: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        headers,
        body: requestBody,
      })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      throw new ApiError(`无法连接本地服务端（${error instanceof Error ? error.message : String(error)}）`, {
        code: 'network_error',
        network: true,
      })
    }

    if (binary && response.ok) {
      if (response.headers.get('content-type')?.split(';')[0] !== 'application/octet-stream') {
        throw new ApiError('下载内容格式不正确')
      }
      return await response.blob() as T
    }
    const data = await response.json().catch(() => null) as T | ApiErrorPayload | null
    if (!response.ok) {
      const payload = data && typeof data === 'object' ? data as ApiErrorPayload : {}
      throw new ApiError(payload.message || payload.code || `HTTP ${response.status}`, {
        status: response.status,
        code: payload.code || `http_${response.status}`,
        details: payload.details,
      })
    }
    return data as T
  }

  private url(path: string): string {
    if (!/^\/[\w/-]*$/.test(this.basePath) || this.basePath.startsWith('//') ||
        /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(path) || path.trim() !== path || path.includes('\\')) {
      throw new ApiError('请使用本站 API 路径')
    }
    const normalized = path.startsWith('/') ? path : `/${path}`
    if (normalized === this.basePath || normalized.startsWith(`${this.basePath}/`)) return normalized
    return `${this.basePath}${normalized}`
  }
}

const tokenKey = 'novelAuthToken'
let temporaryToken: string | undefined

export function readStoredToken(): string {
  // Never import the persistent secret used by older versions.
  try { localStorage.removeItem(tokenKey) } catch { /* storage disabled */ }
  if (temporaryToken !== undefined) return temporaryToken
  try { return sessionStorage.getItem(tokenKey)?.trim() || '' } catch { return '' }
}

export function storeToken(token: string): void {
  const value = token.trim()
  temporaryToken = value
  try {
    sessionStorage.removeItem(tokenKey)
    if (value) sessionStorage.setItem(tokenKey, value)
    temporaryToken = undefined
  } catch { /* A tab with disabled storage can still use the in-memory value. */ }
}

export const api = new ApiClient({ getToken: readStoredToken })
