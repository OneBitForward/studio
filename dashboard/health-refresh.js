// Background health checks for the Console. One refresher per kind of check (this machine, the managed
// repositories) keeps the last result in memory and runs the check again every `intervalMs`, so pages
// render at once from what it already has. Nothing is written to disk.
//
// - Single flight: at most one run per refresher. A background tick or a manual re-check while a run is
//   active joins that run; no second process is started.
// - One timer: the next run is scheduled when a run ends (setTimeout, never setInterval), so runs never
//   overlap and a manual re-check pushes the next background run back by a whole interval. The timer is
//   unref'd, so it never keeps the process (or a test) alive.
// - A failed run keeps the previous result and records the failure ({at, error}); the result is then shown
//   as out of date with that error summary.
// - `minGapMs` limits manual re-checks (GitHub's rate limit is shared): a manual call less than that after
//   the last run started gets the snapshot back with `throttled: true` and starts nothing.
//
// `run()` resolves with {value, error, timedOut}: value is the parsed result, or null with a short, fixed
// error text. A run that throws counts as a failure.
export const DEFAULT_ERROR = "The check did not finish.";

export function createRefresher({
  run,
  intervalMs,
  firstDelayMs = 2_000,
  minGapMs = 0,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onStart = () => {},
  onFinish = () => {},
}) {
  let result = null;
  let at = null;
  let failure = null; // {at, error} of the last run, when it failed
  let flight = null;
  let timer = null;
  let started = false;
  let lastStart = null;
  let lastEnd = null;
  let interval = intervalMs;

  const snapshot = () => ({ result, at, failure, running: flight !== null, attempted: lastStart !== null });

  function clear() {
    if (timer !== null) clearTimer(timer);
    timer = null;
  }
  function schedule(ms) {
    clear();
    if (!started || flight) return;
    timer = setTimer(() => {
      timer = null;
      refresh();
    }, Math.max(0, ms));
    if (timer && typeof timer.unref === "function") timer.unref();
  }

  // refresh: start a run (or join the one in progress). Never rejects.
  function refresh({ manual = false } = {}) {
    if (flight) return flight;
    if (manual && minGapMs > 0 && lastStart !== null && now() - lastStart < minGapMs) return Promise.resolve({ ...snapshot(), throttled: true, timedOut: false });
    lastStart = now();
    clear(); // no background tick while a run is active
    safe(onStart);
    flight = (async () => {
      let out;
      try {
        out = await run();
      } catch {
        out = null;
      }
      const t = now();
      if (out && out.value) {
        result = out.value;
        at = t;
        failure = null;
      } else {
        failure = { at: t, error: out && typeof out.error === "string" && out.error ? out.error : DEFAULT_ERROR };
      }
      lastEnd = t;
      return out;
    })().then((out) => {
      flight = null;
      const snap = snapshot();
      safe(() => onFinish(snap));
      schedule(interval);
      return { ...snap, throttled: false, timedOut: Boolean(out && out.timedOut) };
    });
    return flight;
  }

  return {
    refresh,
    snapshot,
    // patch UPDATE: replace the kept result with UPDATE(result) (no run, so the manual-run limit does not
    // apply), e.g. after the Director confirmed a check. Nothing to patch before the first result.
    patch(update) {
      if (!result) return false;
      const next = update(result);
      if (!next) return false;
      result = next;
      const snap = snapshot();
      safe(() => onFinish(snap));
      return true;
    },
    // start: the first run after `firstDelayMs`, then every interval. Calling it again changes nothing.
    start() {
      if (started) return;
      started = true;
      if (!flight) schedule(lastEnd === null ? firstDelayMs : interval - (now() - lastEnd));
    },
    stop() {
      started = false;
      clear();
    },
    // setInterval: a new interval (from the settings) applies from the end of the last run.
    setInterval(ms) {
      if (!Number.isFinite(ms) || ms <= 0 || ms === interval) return;
      interval = ms;
      if (started && !flight && lastEnd !== null) schedule(lastEnd + ms - now());
    },
    interval: () => interval,
    pending: () => timer !== null,
  };
}

function safe(fn) {
  try {
    fn();
  } catch {
    // a status hook never breaks a check
  }
}

// Intervals the Console accepts (minutes), whatever the settings say: outside these bounds the default is used.
export const BOUNDS = { machine: [5, 1440, 30], repos: [30, 1440, 180] };
export function intervalMinutes(kind, value) {
  const [min, max, def] = BOUNDS[kind];
  const n = typeof value === "string" && /^[0-9]{1,5}$/.test(value) ? Number(value) : NaN;
  return Number.isInteger(n) && n >= min && n <= max ? n : def;
}
