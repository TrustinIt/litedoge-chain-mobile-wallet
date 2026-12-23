/**
 * Holds off the "lock when the app leaves the screen" rule while a system prompt is open
 * (for example the camera permission dialog or the QR scanner).
 */

let holds = 0;

export function holdAutoLock(): () => void {
  holds += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds = Math.max(0, holds - 1);
  };
}

export function isAutoLockHeld(): boolean {
  return holds > 0;
}
