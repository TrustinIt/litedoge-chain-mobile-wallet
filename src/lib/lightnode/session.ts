/**
 * A wallet has one light-node state record. When the wallet locks or unlocks, the old node stops
 * and a new one starts. Waiting for the last stop keeps the new node from opening the record
 * before the old node has saved its final state.
 */

let lastStop: Promise<void> = Promise.resolve();

export function noteLightNodeStop(stop: Promise<void>): void {
  lastStop = stop.catch(() => {});
}

export async function waitForLightNodeStop(): Promise<void> {
  await lastStop;
}
