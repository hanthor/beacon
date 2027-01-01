/* Whether a flip phone is open or closed, from KaiOS's `b2g.getFlipManager()` (gecko-b2g `FlipManager.webidl`), which needs the core-only `flip` permission. On other phones it's always open. */

import { dbg } from './log';

interface FlipManager extends EventTarget {
  readonly flipOpened: boolean;
}

let closed = false;
let present = false;
const listeners = new Set<(closed: boolean) => void>();


/** Whether this phone says when it's closed. */
export function hasFlip(): boolean {
  return present;
}

/** Calls `fn` each time the phone is closed or opened. */
export function onFlip(fn: (closed: boolean) => void): void {
  listeners.add(fn);
}

export function installFlip(): void {
  const b2g = (navigator as unknown as { b2g?: { getFlipManager?(): Promise<FlipManager> } }).b2g;
  if (!b2g || !b2g.getFlipManager) return;
  b2g.getFlipManager().then(
    (m) => {
      present = true;
      closed = !m.flipOpened;
      m.addEventListener('flipchange', () => _setFlipForTest(!m.flipOpened));
    },
    (e) => dbg('flip: not available ' + (e && e.name))
  );
}

export function _setFlipForTest(now: boolean): void {
  if (now === closed) return;
  closed = now;
  for (const fn of Array.from(listeners)) fn(now);
}
