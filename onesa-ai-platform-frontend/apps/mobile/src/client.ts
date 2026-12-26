import type { z } from 'zod';
import { apiURL, NATIVE_ORIGIN, type Credential } from './protocol.ts';

export class ApiError extends Error {
  readonly status: number;
  /** Set only for a refusal of chat without an account, from the fixed list below. */
  readonly code: string;
  constructor(status: number, message: string, code = '') { super(message); this.status = status; this.code = code; }
}
/** No connection, or the service is busy or down: nothing is known about the sign-in itself. */
export const unavailable = (reason: unknown) => reason instanceof ApiError && (!reason.status || reason.status === 429 || reason.status >= 500);
const guestCodes = ['guest_limit', 'guest_allowance', 'model_budget', 'model_capacity', 'guest_rejected', 'not_found'];
async function guestCode(response: Response): Promise<string> {
  try {
    const code = JSON.parse((await response.text()).slice(0, 4096))?.error?.code;
    return guestCodes.includes(code) ? code : '';
  } catch { return ''; }
}
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
/** What the app uses of an answer. React Native's Response cannot carry a stream: it would replace the content. */
export type Reply = { status: number; body: ReadableStream<Uint8Array> | null; text(): Promise<string> };
async function readText(body: ReadableStream<Uint8Array>): Promise<string> {
  const reader = body.getReader(), decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return text + decoder.decode();
    text += decoder.decode(value, { stream: true });
  }
}

export class Client {
  private credential: Credential | null = null;
  private generation = 0;
  private requests = new Set<AbortController>();
  private readonly transport: Fetch;
  readonly expired: () => void;
  constructor(transport: Fetch, expired: () => void) { this.transport = transport; this.expired = expired; }
  /** False as soon as the session has ended, before the screens learn of it. */
  get signedIn() { return this.credential !== null; }
  setCredential(credential: Credential | null) {
    this.generation++;
    for (const request of this.requests) request.abort();
    this.requests.clear();
    this.credential = credential;
  }
  async request(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<Reply> {
    const url = apiURL(path), generation = this.generation;
    const guestRoute = path === '/guest' || path === '/guest/chat';
    const publicRoute = guestRoute || path === '/auth/native/start' || path === '/auth/native/token';
    if (!publicRoute && (!this.credential || Date.parse(this.credential.expires_at) <= Date.now())) {
      this.expired(); throw new ApiError(401, 'Sign in to continue.');
    }
    const controller = new AbortController();
    this.requests.add(controller);
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const generationRequest = method === 'POST' && ['/chat/completions', '/guest/chat', '/agents/runs', '/travel/trips'].includes(path);
    const timer = setTimeout(abort, generationRequest ? 150000 : 30000);
    const cleanup = () => { clearTimeout(timer); this.requests.delete(controller); signal?.removeEventListener('abort', abort); };
    let bodyOwnsCleanup = false;
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Origin': NATIVE_ORIGIN, 'Accept': path === '/chat/completions' || path === '/guest/chat' ? 'text/event-stream' : 'application/json' };
      if (!publicRoute) headers.Authorization = `Bearer ${this.credential!.access_token}`;
      const response = await this.transport(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal, credentials: 'omit', redirect: 'error', cache: 'no-store' })
        // The system's own wording of a connection failure never reaches the screen.
        .catch(() => { throw new ApiError(0, signal?.aborted || generation !== this.generation ? 'Request cancelled.' : 'Onesa AI could not be reached. Check your connection, then try again.'); });
      // Ending a session aborts its requests. That abort must not replace the reason the person is told.
      const discard = async () => { await response.body?.cancel().catch(() => {}); };
      if (generation !== this.generation) { await discard(); throw new Error('Account changed; response discarded.'); }
      if (!response.ok) {
        // A refused action (403), such as an agent tool that was not allowed, does not end the session.
        if (response.status === 401 && !publicRoute) this.expired();
        // Do not display server/proxy bodies that may contain private debug output.
        const message = response.status === 401 ? 'Your session has expired. Sign in again.' : response.status === 403 ? 'Your account cannot perform this action.' : response.status === 404 && publicRoute ? 'Native sign-in is not available on this service yet.' : response.status === 409 ? 'This task is already running or changed. Refresh before trying again.' : response.status === 429 ? 'Too many requests. Please wait before trying again.' : 'The service could not complete the request. Your input is preserved.';
        if (guestRoute) throw new ApiError(response.status, message, await guestCode(response));
        await discard();
        throw new ApiError(response.status, message);
      }
      if (!response.body) { cleanup(); return response; }
      const reader = response.body.getReader();
      let completed = false, bytes = 0;
      let downstream: ReadableStreamDefaultController<Uint8Array> | null = null;
      const finish = () => { completed = true; cleanup(); controller.signal.removeEventListener('abort', abortBody); };
      const abortBody = () => {
        if (completed) return;
        finish(); void reader.cancel().catch(() => {});
        // Only this client's own time limit remains when nobody cancelled and the account is the same.
        downstream?.error(signal?.aborted || generation !== this.generation ? new Error('Request cancelled.') : new ApiError(0, 'Response interrupted. You can retry.'));
      };
      controller.signal.addEventListener('abort', abortBody, { once: true });
      const guarded = new ReadableStream<Uint8Array>({
        start(stream) { downstream = stream; },
        pull: async stream => {
          if (completed) return;
          try {
            const part = await reader.read().catch(() => { throw new ApiError(0, 'Response interrupted. You can retry.'); });
            if (completed) return;
            if (generation !== this.generation || controller.signal.aborted) throw new Error('Account changed; response discarded.');
            if (part.done) { finish(); stream.close(); return; }
            bytes += part.value.byteLength;
            if (bytes > 2 * 1024 * 1024) throw new Error('Service response exceeded the supported size.');
            stream.enqueue(part.value);
          } catch (error) { if (!completed) { finish(); void reader.cancel().catch(() => {}); stream.error(error); } }
        },
        cancel: async () => { if (!completed) { finish(); await reader.cancel().catch(() => {}); } },
      });
      bodyOwnsCleanup = true;
      if (controller.signal.aborted) abortBody();
      return { status: response.status, body: guarded, text: () => readText(guarded) };
    } finally {
      if (!bodyOwnsCleanup) cleanup();
    }
  }
  async json<T>(schema: z.ZodType<T>, path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
    const generation = this.generation;
    const response = await this.request(path, method, body, signal);
    const text = await response.text();
    if (generation !== this.generation) throw new Error('Account changed; response discarded.');
    if (text.length > 2 * 1024 * 1024) throw new Error('Service response exceeded the supported size.');
    return schema.parse(JSON.parse(text));
  }
}
