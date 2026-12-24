// DappGo (2026-12-23 incident): a start that hangs or fails, for example while
// PostgreSQL or Redis cannot be reached, left the process alive without
// listening. Exit instead, so the process manager starts it again.

const DEFAULT_SECONDS = 300;

function limitSeconds(): number {
  const raw = process.env.POSTIZ_STARTUP_TIMEOUT_SECONDS?.trim();
  if (!raw) return DEFAULT_SECONDS;
  const value = Number(raw);
  // 0 switches the time limit off; a typo must not switch it off.
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_SECONDS;
}

export async function startOrExit(
  name: string,
  start: () => Promise<unknown>,
  exit: (code: number) => void = (code) => process.exit(code)
): Promise<void> {
  const seconds = limitSeconds();
  const timer = seconds
    ? setTimeout(() => {
        console.error(
          `${name} did not start within ${seconds} seconds, exiting`
        );
        exit(1);
      }, seconds * 1000)
    : undefined;

  try {
    await start();
  } catch (err) {
    console.error(`${name} failed to start, exiting`, err);
    exit(1);
  } finally {
    clearTimeout(timer);
  }
}
