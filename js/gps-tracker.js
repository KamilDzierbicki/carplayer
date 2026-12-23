// Below this speed the car counts as standing, which arms a 0-100 run.
const STAND_KMH = 1;
// A run that spans a longer gap between two fixes is too inaccurate to keep.
const MAX_RUN_FIX_GAP_MS = 3000;
// A run ends without a result when the speed falls this far below its highest value (lifting off, braking).
const RUN_DROP_KMH = 3;
// Trip distance is not counted across longer gaps (tunnel, lost signal).
const MAX_TRIP_FIX_GAP_MS = 10000;
const SPEED_WINDOW_MS = 60 * 1000;
const ALTITUDE_WINDOW_MS = 60 * 60 * 1000;
const ALTITUDE_STEP_MS = 10 * 1000;
// GPS altitude wobbles by a few metres while standing; smaller changes are not counted as climbing or descending.
const CLIMB_STEP_M = 5;
const MAX_SAVED_RUNS = 100;
// A launch that ends early is kept from this speed up; slower ones are ordinary starts in traffic.
const MIN_LAUNCH_KMH = 50;

export const RUN_MODES = Object.freeze([
  { id: "0-100", from: 0, to: 100, limitMs: 30 * 1000 },
  // Also records the time at every 10 km/h on the way (0-10, 0-20, ... 0-120).
  { id: "0-120", from: 0, to: 120, splitKmh: 10, limitMs: 40 * 1000 },
  // Rolling runs: driving below the start speed arms them, so the car never has to stop.
  { id: "60-100", from: 60, to: 100, limitMs: 20 * 1000 },
  { id: "80-120", from: 80, to: 120, limitMs: 20 * 1000 },
  { id: "100-200", from: 100, to: 200, limitMs: 45 * 1000 },
  { id: "0-200", from: 0, to: 200, limitMs: 60 * 1000 },
  // A quarter mile from standstill, timed by distance; the speed at the line is saved as the trap speed.
  { id: "1/4 mile", from: 0, distanceM: 402.336, limitMs: 40 * 1000 },
]);

/** Fastest time at each split over the given launches, Infinity where no launch got that far. */
export function bestSplits(launches) {
  const { to, splitKmh } = RUN_MODES.find((mode) => mode.splitKmh);
  return Array.from({ length: to / splitKmh }, (_, index) => Math.min(...launches.map(({ splits }) => splits[index] ?? Infinity)));
}

/**
 * One GPS feed for the driving widgets (acceleration timer, G-force, trip, speed and altitude charts). It starts with the
 * first subscriber and keeps running for the life of the page, so trips and runs are recorded while the dashboard
 * is hidden behind a video or another tab. Acceleration runs are saved through StorageService.
 */
export default class GpsTracker {
  #storage;
  #geolocation;
  #watchId = null;
  #listeners = new Set();
  #previous = null;
  #error = "";
  #speedSamples = [];
  #altitudeSamples = [];
  #climb = { reference: null, ascent: 0, descent: 0 };
  #trip = GpsTracker.#newTrip();
  #runs = new Map();
  #savedRuns = 0;
  #lastSplits = null;
  #timingPaused;

  constructor(storage, geolocation = navigator.geolocation) {
    this.#storage = storage;
    this.#geolocation = geolocation;
    this.#timingPaused = storage.getTimingPaused();
  }

  /** Calls listener(state) on every new fix or error; returns a function that unsubscribes. */
  subscribe(listener) {
    this.#listeners.add(listener);
    this.#start();
    return () => this.#listeners.delete(listener);
  }

  get state() {
    return {
      error: this.#error,
      fix: this.#previous,
      speedSamples: this.#speedSamples,
      altitudeSamples: this.#altitudeSamples,
      climb: { ascent: this.#climb.ascent, descent: this.#climb.descent },
      trip: { ...this.#trip },
      // Grows with every run saved in this session, so a widget knows when to reload the history.
      savedRuns: this.#savedRuns,
      runs: Object.fromEntries(RUN_MODES.map((mode) => [mode.id, { ...(this.#runs.get(mode.id) || { phase: "idle" }) }])),
      // Split times (seconds from the start) of the current or latest launch, kept after it ends or stops short of
      // 120; at is the same as in its saved launch.
      splits: this.#lastSplits && { ...this.#lastSplits, times: this.#lastSplits.times.map(GpsTracker.#toSeconds) },
      timingPaused: this.#timingPaused,
    };
  }

  /**
   * Turns run timing off or on; the choice is remembered. Pausing drops runs in progress (a false start), and
   * after resuming each run arms again on its own. Speed, trip and altitude keep updating either way.
   */
  setTimingPaused(paused) {
    this.#timingPaused = paused;
    this.#storage.saveTimingPaused(paused);
    this.#runs.clear();
    if (this.#lastSplits?.active) this.#lastSplits = null;
    this.#notify();
  }

  resetTrip() {
    this.#trip = GpsTracker.#newTrip();
    this.#climb = { reference: null, ascent: 0, descent: 0 };
    this.#notify();
  }

  static #newTrip() {
    return { startedAt: Date.now(), distanceM: 0, movingMs: 0, maxKmh: 0 };
  }

  #start() {
    if (this.#watchId !== null) return;
    if (!this.#geolocation) {
      this.#error = "Location is not available in this browser.";
      return;
    }
    this.#watchId = this.#geolocation.watchPosition(
      (position) => this.#onPosition(position),
      (error) => {
        this.#error = error.code === error.PERMISSION_DENIED ? "Location permission denied." : "GPS signal unavailable.";
        this.#notify();
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 },
    );
  }

  #onPosition(position) {
    const { speed, heading, altitude, latitude, longitude } = position.coords;
    const fix = {
      time: position.timestamp,
      // The device clock when the fix arrived: GPS time and the local clock can differ by seconds.
      receivedAt: Date.now(),
      kmh: Number.isFinite(speed) ? Math.max(0, speed * 3.6) : null,
      altitude: Number.isFinite(altitude) ? altitude : null,
      heading,
      latitude,
      longitude,
    };
    const previous = this.#previous;
    // The same fix delivered twice (cached position) carries no new information.
    if (previous && fix.time - previous.time < 200) return;
    this.#error = "";

    if (fix.kmh !== null) {
      this.#speedSamples.push({ time: fix.time, value: fix.kmh });
      this.#speedSamples = this.#speedSamples.filter((sample) => fix.time - sample.time <= SPEED_WINDOW_MS);
      if (previous && previous.kmh !== null) {
        this.#updateTrip(previous, fix);
        if (!this.#timingPaused) RUN_MODES.forEach((mode) => this.#runs.set(mode.id, this.#stepRun(mode, this.#runs.get(mode.id) || { phase: "idle" }, previous, fix)));
      }
    }
    if (fix.altitude !== null) this.#updateAltitude(fix);

    this.#previous = fix;
    this.#notify();
  }

  #updateTrip(previous, fix) {
    const ms = fix.time - previous.time;
    if (ms > MAX_TRIP_FIX_GAP_MS) return;
    // The car reports its speed accurately, so distance is speed over time; GPS positions would add their own jitter.
    const kmh = (previous.kmh + fix.kmh) / 2;
    this.#trip.distanceM += (kmh / 3.6) * (ms / 1000);
    if (kmh > 2) this.#trip.movingMs += ms;
    this.#trip.maxKmh = Math.max(this.#trip.maxKmh, fix.kmh);
  }

  #updateAltitude(fix) {
    const last = this.#altitudeSamples.at(-1);
    if (!last || fix.time - last.time >= ALTITUDE_STEP_MS) {
      this.#altitudeSamples.push({ time: fix.time, value: fix.altitude });
      this.#altitudeSamples = this.#altitudeSamples.filter((sample) => fix.time - sample.time <= ALTITUDE_WINDOW_MS);
    }
    if (this.#climb.reference === null) this.#climb.reference = fix.altitude;
    const change = fix.altitude - this.#climb.reference;
    if (Math.abs(change) < CLIMB_STEP_M) return;
    if (change > 0) this.#climb.ascent += change;
    else this.#climb.descent -= change;
    this.#climb.reference = fix.altitude;
  }

  /**
   * One step of a run's state machine: idle -> armed (standing for 0-100, below 60 for 60-100) -> running -> idle.
   * Fixes come about once a second, so the moments the speed passes the start and finish marks are interpolated
   * between two fixes; without that a time could be a whole second off.
   */
  #stepRun(mode, run, previous, fix) {
    const gap = fix.time - previous.time;

    if (run.phase === "running") {
      const next = { ...run };
      // 0-100: the car left during the last standing interval. Two moving fixes give the acceleration, which
      // dates the moment it started rolling.
      if (next.launch) {
        if (fix.kmh > next.launch.kmh) {
          const perMs = (fix.kmh - next.launch.kmh) / (fix.time - next.launch.time);
          next.start = Math.min(next.launch.time, Math.max(next.start, next.launch.time - next.launch.kmh / perMs));
        }
        // Rolling from rest up to the launch fix covers about half its speed over that time.
        if (mode.distanceM) next.distanceM = (next.launch.kmh / 3.6 / 2) * ((next.launch.time - next.start) / 1000);
        // The same even acceleration dates the splits already passed by the launch fix.
        if (mode.splitKmh) {
          next.splits = [];
          for (let kmh = mode.splitKmh; kmh <= Math.min(next.launch.kmh, mode.to); kmh += mode.splitKmh) {
            next.splits.push((kmh / next.launch.kmh) * (next.launch.time - next.start));
          }
        }
        next.launch = null;
      }
      if (gap > MAX_RUN_FIX_GAP_MS || fix.kmh < next.maxKmh - RUN_DROP_KMH || fix.time - next.start > mode.limitMs) {
        if (mode.splitKmh) {
          this.#lastSplits = { ...this.#lastSplits, times: next.splits, active: false };
          if (next.splits.length * mode.splitKmh >= MIN_LAUNCH_KMH) this.#saveLaunch();
        }
        return { phase: "idle" };
      }
      if (mode.splitKmh) {
        for (let kmh = (next.splits.length + 1) * mode.splitKmh; kmh <= Math.min(fix.kmh, mode.to); kmh += mode.splitKmh) {
          next.splits = [...next.splits, GpsTracker.#crossing(previous, fix, kmh) - next.start];
        }
        this.#lastSplits = { ...this.#lastSplits, times: next.splits, active: fix.kmh < mode.to };
      }
      if (mode.distanceM) {
        const segment = ((previous.kmh + fix.kmh) / 2 / 3.6) * (gap / 1000);
        if (next.distanceM + segment >= mode.distanceM) {
          const share = (mode.distanceM - next.distanceM) / segment;
          this.#saveRun(mode, previous.time + share * gap - next.start, {
            trapKmh: Math.round(previous.kmh + share * (fix.kmh - previous.kmh)),
          });
          return { phase: "idle" };
        }
        next.distanceM += segment;
      } else if (fix.kmh >= mode.to) {
        const end = GpsTracker.#crossing(previous, fix, mode.to);
        if (mode.splitKmh) this.#saveLaunch();
        this.#saveRun(mode, end - next.start);
        return { phase: "idle" };
      }
      return { ...next, maxKmh: Math.max(next.maxKmh, fix.kmh) };
    }

    const armed = mode.from === 0 ? fix.kmh <= STAND_KMH : fix.kmh < mode.from;
    // A speed already past the finish within one fix is too coarse to time.
    const pastFinish = mode.to !== undefined && fix.kmh >= mode.to;
    if (run.phase === "armed" && !armed && gap <= MAX_RUN_FIX_GAP_MS && !pastFinish) {
      const started = { phase: "running", maxKmh: fix.kmh };
      if (mode.splitKmh) {
        started.splits = [];
        this.#lastSplits = { times: [], active: true, at: Date.now() };
      }
      return mode.from === 0
        ? { ...started, start: previous.time, launch: fix }
        : { ...started, start: GpsTracker.#crossing(previous, fix, mode.from) };
    }
    return { phase: armed ? "armed" : "idle" };
  }

  /** Time at which the speed passed kmh, assuming it changed evenly between the two fixes. */
  static #crossing(a, b, kmh) {
    return a.time + ((kmh - a.kmh) / (b.kmh - a.kmh)) * (b.time - a.time);
  }

  static #toSeconds(ms) {
    return Math.round(ms / 10) / 100;
  }

  /** Saves the splits of the launch that has just ended. A launch that holds a record outlives the cap. */
  #saveLaunch() {
    const { at, times } = this.#lastSplits;
    const launches = [{ at, splits: times.map(GpsTracker.#toSeconds) }, ...this.#storage.getLaunches()];
    const best = bestSplits(launches);
    this.#storage.saveLaunches(
      launches.filter(({ splits }, index) => index < MAX_SAVED_RUNS || splits.some((seconds, split) => seconds === best[split])),
    );
    this.#savedRuns += 1;
  }

  #saveRun(mode, ms, extra) {
    const run = { mode: mode.id, seconds: GpsTracker.#toSeconds(ms), at: Date.now(), ...extra };
    this.#storage.saveAccelRuns([run, ...this.#storage.getAccelRuns()].slice(0, MAX_SAVED_RUNS));
    this.#savedRuns += 1;
  }

  #notify() {
    const state = this.state;
    this.#listeners.forEach((listener) => listener(state));
  }
}
