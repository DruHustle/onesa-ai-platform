type ReadObservers<T> = {
  loading: (value: boolean) => void;
  receive: (value: T) => void;
  failed: (error: unknown) => void;
};

/** A replaced or cancelled read cannot update the newly selected screen. */
export class LatestRead {
  private current: AbortController | null = null;

  cancel() {
    const previous = this.current;
    this.current = null;
    previous?.abort();
  }

  async run<T>(load: ((signal: AbortSignal) => Promise<T>) | null, observers: ReadObservers<T>): Promise<void> {
    this.cancel();
    if (!load) { observers.loading(false); return; }
    const request = new AbortController();
    this.current = request;
    observers.loading(true);
    try {
      const value = await load(request.signal);
      if (this.current === request) observers.receive(value);
    } catch (error) {
      if (this.current === request) observers.failed(error);
    } finally {
      if (this.current === request) { this.current = null; observers.loading(false); }
    }
  }
}

export type ChatOperation = {
  readonly controller: AbortController;
  run: { conversation: string; id: string } | null;
};

type ActiveChat = {
  operation: ChatOperation;
  sendPending: boolean;
  stopRequested: boolean;
  stopPending: boolean;
};

/** Keep a send owned until both its stream and any Stop readback settle. */
export class ChatActivity {
  private active: ActiveChat | null = null;
  private readonly changed: (state: { busy: boolean; stopping: boolean }) => void;

  constructor(changed: (state: { busy: boolean; stopping: boolean }) => void) { this.changed = changed; }

  get busy() { return this.active !== null; }
  owns(operation: ChatOperation) { return this.active?.operation === operation; }

  private notify() { this.changed({ busy: this.busy, stopping: this.active?.stopRequested ?? false }); }

  private settle(active: ActiveChat) {
    if (this.active !== active) return;
    if (!active.sendPending && !active.stopPending) this.active = null;
    this.notify();
  }

  async send(task: (operation: ChatOperation) => Promise<void>): Promise<boolean> {
    if (this.active) return false;
    const active: ActiveChat = {
      operation: { controller: new AbortController(), run: null },
      sendPending: true, stopRequested: false, stopPending: false,
    };
    this.active = active;
    this.notify();
    try { await task(active.operation); }
    finally {
      active.operation.controller.abort();
      active.sendPending = false;
      this.settle(active);
    }
    return true;
  }

  async stop(task: (operation: ChatOperation) => Promise<void>): Promise<boolean> {
    const active = this.active;
    if (!active || active.stopRequested || !active.sendPending) return false;
    active.stopRequested = true;
    active.stopPending = true;
    this.notify();
    active.operation.controller.abort();
    try { await task(active.operation); }
    finally { active.stopPending = false; this.settle(active); }
    return true;
  }

  dispose() {
    const previous = this.active;
    this.active = null;
    previous?.operation.controller.abort();
  }
}

type ComposerState = { value: string; guest: boolean; disabled: boolean; busy: boolean; stopping: boolean };

export function composerAction({ value, guest, disabled, busy, stopping }: ComposerState) {
  if (disabled || stopping) return 'disabled';
  if (busy) return 'stop';
  if (!value.trim()) return 'disabled';
  return guest ? 'authenticate' : 'send';
}

/**
 * "Continue" waits until the saved conversation shows what became of the last question,
 * so one answer is never continued twice. `pending` holds that question until then.
 */
export function canContinue({ active, busy, pending }: { active: boolean; busy: boolean; pending: string }) {
  return active && !busy && !pending;
}

export function nearLatest(offset: number, viewport: number, content: number) {
  return offset + viewport >= content - 64;
}

/** Only scrolling up stops the view from following an answer. An answer that grows quickly does not. */
export function followsLatest(following: boolean, before: number, offset: number, viewport: number, content: number) {
  return nearLatest(offset, viewport, content) || (following && offset >= before - 1);
}
