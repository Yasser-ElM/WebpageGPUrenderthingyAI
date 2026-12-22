// Keeps a helping tab in touch with its room, and notices when the browser or the computer was asleep.
const TICK = 5000, GAP = 12000; // no tick for this long means it was asleep

/** onTick() runs every 5 seconds. onSlept() runs after a sleep, onFreeze() just before the browser pauses the tab. */
export function stayAwake({ onTick, onSlept, onFreeze }) {
  let last = Date.now(), wake;
  // Browsers slow down a hidden page's timers to one a minute, which looks like a lost device. A worker's timers keep time.
  const clock = new Worker(URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${TICK})`], { type: "text/javascript" })));
  clock.onmessage = () => { const now = Date.now(), slept = now - last > GAP; last = now; if (slept) onSlept(); else onTick(); };
  const lock = async () => { try { wake = await navigator.wakeLock?.request("screen"); } catch { /* not allowed */ } };
  const seen = () => { if (!document.hidden) lock(); }; // the lock is released whenever the tab is hidden
  // Chrome and Edge say so just before they put a tab to sleep, so its chat can move to another computer straight away.
  const resume = () => { last = Date.now(); onSlept(); };
  document.addEventListener("visibilitychange", seen); document.addEventListener("freeze", onFreeze); document.addEventListener("resume", resume); lock();
  return async () => {
    clock.terminate(); document.removeEventListener("visibilitychange", seen); document.removeEventListener("freeze", onFreeze); document.removeEventListener("resume", resume);
    try { await wake?.release(); } catch { /* already released */ }
  };
}
