import type { SouthBridge } from './southbridge';

/** Simulated time between two applied key changes: more than two 16 ms south bridge polls. */
export const KEY_EVENT_GAP_MS = 36;
/**
 * Simulated time after a release before the next change. A released key goes RELEASED on one poll
 * and IDLE (clearing its modifier flag) on the next, and that poll handles matrix keys before the
 * modifier buttons. With polls up to 20 ms apart (16 ms threshold, 4 ms scan alarm), a key pressed
 * sooner than three polls after Shift is let go can still be read as shifted.
 */
export const KEY_RELEASE_GAP_MS = 64;

/**
 * Host key changes are queued and applied one at a time, KEY_EVENT_GAP_MS of simulated time apart.
 * The south bridge samples key levels every 16 ms and handles matrix keys before modifier buttons,
 * so a Shift+key burst delivered in one host message batch would otherwise be seen as simultaneous
 * (key first, unshifted), and a press+release inside one poll would be lost.
 */
export class KeyEventQueue {
  private readonly queue: { id: string; down: boolean }[] = [];
  private nextMs = -Infinity;

  push(id: string, down: boolean) {
    this.queue.push({ id, down });
  }

  clear() {
    this.queue.length = 0;
  }

  get pending() {
    return this.queue.length;
  }

  /** Called from the keyboard scan alarm. */
  apply(sb: SouthBridge, nowMs: number) {
    if (!this.queue.length || nowMs < this.nextMs) return;
    const ev = this.queue.shift()!;
    if (ev.id === 'power') {
      // The power button is edge-triggered: only the press matters.
      if (ev.down) {
        sb.powerButton();
        this.nextMs = nowMs + KEY_EVENT_GAP_MS;
      }
      return;
    }
    this.nextMs = nowMs + (ev.down ? KEY_EVENT_GAP_MS : KEY_RELEASE_GAP_MS);
    if (ev.down) sb.press(ev.id);
    else sb.release(ev.id);
  }
}
