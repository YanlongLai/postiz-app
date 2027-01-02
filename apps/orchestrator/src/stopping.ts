// DappGo: set when the process is told to stop (drain.ts). An activity that is
// only waiting reads it, so the stop does not cut it in the wait.
let stopping = false;
let announce: () => void = () => {};
export const stopRequested = new Promise<void>((resolve) => (announce = resolve));

export const isStopping = () => stopping;

export function announceStop() {
  stopping = true;
  announce();
}
