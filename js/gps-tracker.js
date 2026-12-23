// Below this speed the car counts as standing, which arms a 0-100 run.
const STAND_KMH = 1;
// A run that spans a longer gap between two fixes is too inaccurate to keep.
const MAX_RUN_FIX_GAP_MS = 3000;
// Below this speed a fix without a speed means the car has stopped; at a higher one the signal was lost.
const STOPPING_KMH = 15;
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
// A rolling run (started while driving) is kept once it covers this much, so small speed changes are not listed.
const MIN_ROLLING_KMH = 20;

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

/**
 * A launch as one time per 10 km/h: from 0 (0-10, 0-20, ...), or with byStep the time of each step alone (0-10,
 * 10-20, ...). A rolling run has a from speed and no times from 0; steps it did not cover are null.
 */
export function splitTimes({ splits, from = 0 }, byStep) {
  if (!byStep) return from ? [] : splits;
  return splits.map((seconds, index) => {
    const before = index ? splits[index - 1] : from ? null : 0;
    return Number.isFinite(seconds) && Number.isFinite(before) ? Math.round((seconds - before) * 100) / 100 : null;
  });
}

/** Fastest time in each column over the given launches, Infinity where no launch has one. */
export function bestSplits(launches, byStep) {
  const { to, splitKmh } = RUN_MODES.find((mode) => mode.splitKmh);
  const times = launches.map((launch) => splitTimes(launch, byStep));
  return Array.from({ length: to / splitKmh }, (_, index) => Math.min(...times.map((launch) => launch[index] ?? Infinity)));
}

/**
 * One GPS feed for the driving widgets (speed, acceleration timer, G-force, trip, speed and altitude charts). It starts with the
 * first subscriber and keeps running for the life of the page, so trips and runs are recorded while the dashboard
 * is hidden behind a video or another tab. Acceleration runs are saved through StorageService.
 */
export default class GpsTracker {
  #storage;
  #geolocation;
  #watchId = null;
  #listeners = new Set();
  #previous = null;
  #deliveredAt = 0;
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
      // A rolling run fills only the splits, so the 0-120 run itself stays idle then.
      runs: Object.fromEntries(RUN_MODES.map((mode) => {
        const run = this.#runs.get(mode.id);
        return [mode.id, run && !run.from ? { ...run } : { phase: "idle" }];
      })),
      // The current or latest launch in the shape it is saved in ({ at, from, splits }), kept after it ends; active
      // while it lasts.
      splits: this.#lastSplits,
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
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 },
    );
  }

  #onPosition(position) {
    const { speed, heading, altitude, latitude, longitude, accuracy } = position.coords;
    const previous = this.#previous;
    const now = Date.now();
    // The timestamp cannot be trusted in every car browser: it may stand still or use another unit, which used to
    // stop G-force and run timing while the speed itself was fine. It counts only when it roughly agrees with the
    // time between the arrivals; otherwise the arrivals are the clock.
    const arrival = previous ? now - previous.receivedAt : 0;
    const stamped = previous ? position.timestamp - previous.timestamp : 0;
    const gpsClock = stamped > arrival / 3 && stamped < arrival * 3;
    const ms = gpsClock ? stamped : arrival;
    const stopped = !previous || (previous.kmh !== null && previous.kmh < STOPPING_KMH);
    const fix = {
      // Milliseconds on this tracker's own clock, which starts at the first fix and grows by ms.
      time: previous ? previous.time + ms : now,
      timestamp: position.timestamp,
      receivedAt: now,
      gpsClock,
      ms,
      accuracy,
      kmh: Number.isFinite(speed) ? Math.max(0, speed * 3.6) : stopped ? 0 : null,
      altitude: Number.isFinite(altitude) ? altitude : null,
      heading,
      latitude,
      longitude,
    };
    const sinceDelivery = now - this.#deliveredAt;
    this.#deliveredAt = now;
    // The same fix delivered twice carries no new information. A browser that repeats fixes many times a second still
    // measures the speed about once a second: an unchanged speed waits for the next change, or that change would
    // seem to happen within a fraction of a second.
    if (previous && (ms < 200 || (fix.kmh === previous.kmh && sinceDelivery < 700 && ms < 1500))) return;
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
   * The mode with splits also starts while driving, at the first 10 km/h mark passed (a rolling run, with from set).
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
          this.#showSplits(mode, next, false);
          const reached = next.splits.length * mode.splitKmh;
          if (next.from ? reached - next.from >= MIN_ROLLING_KMH : reached >= MIN_LAUNCH_KMH) this.#saveLaunch();
        }
        return { phase: "idle" };
      }
      if (mode.splitKmh) {
        next.splits = GpsTracker.#addSplits(mode, next, previous, fix);
        this.#showSplits(mode, next, fix.kmh < mode.to);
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
        if (!next.from) this.#saveRun(mode, end - next.start);
        return { phase: "idle" };
      }
      return { ...next, maxKmh: Math.max(next.maxKmh, fix.kmh) };
    }

    const isReady = ({ kmh }) => (mode.from === 0 ? kmh <= STAND_KMH : kmh < mode.from);
    const armed = isReady(fix);
    // A standing car may send no fixes at all, so a launch is accepted after any gap.
    const gapOk = gap <= MAX_RUN_FIX_GAP_MS || mode.from === 0;
    // A speed already past the finish within one fix is too coarse to time.
    const pastFinish = mode.to !== undefined && fix.kmh >= mode.to;
    if (isReady(previous) && !armed && gapOk && !pastFinish) {
      const started = { phase: "running", maxKmh: fix.kmh };
      if (mode.splitKmh) {
        started.splits = [];
        started.at = Date.now();
        this.#showSplits(mode, started, true);
      }
      return mode.from === 0
        ? { ...started, start: Math.max(previous.time, fix.time - MAX_RUN_FIX_GAP_MS), launch: fix }
        : { ...started, start: GpsTracker.#crossing(previous, fix, mode.from) };
    }
    const mark = mode.splitKmh && (Math.floor(previous.kmh / mode.splitKmh) + 1) * mode.splitKmh;
    if (mark && gap <= MAX_RUN_FIX_GAP_MS && mark <= fix.kmh && !pastFinish) {
      const rolling = {
        phase: "running",
        maxKmh: fix.kmh,
        at: Date.now(),
        from: mark,
        start: GpsTracker.#crossing(previous, fix, mark),
        splits: [...Array(mark / mode.splitKmh - 1).fill(null), 0],
      };
      rolling.splits = GpsTracker.#addSplits(mode, rolling, previous, fix);
      this.#showSplits(mode, rolling, true);
      return rolling;
    }
    return { phase: armed ? "armed" : "idle" };
  }

  /** The run's splits with the marks passed between the two fixes added. */
  static #addSplits(mode, run, previous, fix) {
    const splits = [...run.splits];
    for (let kmh = (splits.length + 1) * mode.splitKmh; kmh <= Math.min(fix.kmh, mode.to); kmh += mode.splitKmh) {
      splits.push(GpsTracker.#crossing(previous, fix, kmh) - run.start);
    }
    return splits;
  }

  /** Publishes a run as the current launch. A rolling run has nothing to show before its first full step. */
  #showSplits(mode, { at, from, splits }, active) {
    if (from && splits.length * mode.splitKmh === from) return;
    this.#lastSplits = { at, ...(from && { from }), splits: splits.map((ms) => (ms === null ? null : GpsTracker.#toSeconds(ms))), active };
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
    const { active, ...launch } = this.#lastSplits;
    const launches = [launch, ...this.#storage.getLaunches()];
    const isRecord = [false, true].map((byStep) => {
      const best = bestSplits(launches, byStep);
      return (saved) => splitTimes(saved, byStep).some((seconds, index) => seconds === best[index]);
    });
    this.#storage.saveLaunches(launches.filter((saved, index) => index < MAX_SAVED_RUNS || isRecord.some((check) => check(saved))));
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
