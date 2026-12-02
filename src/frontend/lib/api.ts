/**
 * Thin fetch wrapper. Throws ApiError carrying the server's raw `message`
 * so the caller can run it through the i18n dictionary.
 */

export class ApiError extends Error {
  readonly status: number;
  /** Parsed error body, for responses that carry more than a message. */
  readonly body: Record<string, unknown>;

  constructor(message: string, status: number, body: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

/** Thrown when the session is gone or stale — the caller signs the user out. */
export class UnauthorizedError extends ApiError {}

// The session is an HttpOnly cookie: page script never sees it, the browser sends it with same-origin fetches.
async function request(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (init.body) headers.set('Content-Type', 'application/json');

  let res: Response;
  try {
    res = await fetch(path, { ...init, headers, credentials: 'same-origin' });
  } catch {
    throw new ApiError('', 0);
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const message: string = body.message ?? '';
    if (res.status === 401) throw new UnauthorizedError(message, res.status, body);
    throw new ApiError(message, res.status, body);
  }

  return res;
}

export const api = {
  async get<T>(path: string): Promise<T> {
    const res = await request(path);
    return res.json() as Promise<T>;
  },

  async getText(path: string): Promise<string> {
    const res = await request(path);
    return res.text();
  },

  async post<T>(path: string, body: unknown): Promise<T> {
    const res = await request(path, { method: 'POST', body: JSON.stringify(body) });
    return res.json() as Promise<T>;
  },

  async put<T>(path: string, body: unknown): Promise<T> {
    const res = await request(path, { method: 'PUT', body: JSON.stringify(body) });
    return res.json() as Promise<T>;
  },

  async del<T>(path: string): Promise<T> {
    const res = await request(path, { method: 'DELETE' });
    return res.json() as Promise<T>;
  },
};
