// Scheduling port. Standalone: in-process interval. Platform adapters
// register their own cron/hook and call the same refresh entry point.
export function every(ms, fn) {
  const timer = setInterval(() => { Promise.resolve(fn()).catch(() => {}); }, ms);
  timer.unref?.();
  return () => clearInterval(timer);
}
