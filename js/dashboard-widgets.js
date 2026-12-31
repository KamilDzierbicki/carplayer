import VideoTileRenderer from "./video-tile-renderer.js";
import { RUN_MODES, bestSplits, splitTimes } from "./gps-tracker.js";

/**
 * Dashboard widget definitions.
 * Each widget: { id, title, group, sizes, defaultSize, defaultEnabled, mount(body, ctx, size) -> cleanup() }
 *   multiple: true lets the dashboard hold several copies, each with its own settings (newSettings(), label(settings)).
 * ctx: { storage, gps (GpsTracker), jellyfin (JellyfinService), playJellyfin(itemId, title, serverBaseUrl),
 *        playIptvFavorite(key), playRadioFavorite(stationId), playVideoFavorite(id), settings (this copy's settings), saveSettings(settings) }
 */

// MET Norway (open data, NLOD / CC BY 4.0, commercial use allowed, credit "Data from MET Norway").
// Low-volume sites may call it straight from the browser; responses must be reused until their Expires time.
const WEATHER_API = "https://api.met.no/weatherapi/locationforecast/2.0/complete";
// Photon by komoot (OpenStreetMap data): fair use, one request per city search.
const GEOCODING_API = "https://photon.komoot.io/api/";
const WEATHER_REFRESH_MS = 30 * 60 * 1000;
const JELLYFIN_CACHE_MS = 5 * 60 * 1000;

// MET Norway symbol codes ("partlycloudy_day", "lightrainshowers_night", ...), matched by keyword in this order.
const WEATHER_SYMBOLS = [
  ["thunder", "⛈️", "Thunderstorm"],
  ["sleet", "🌨️", "Sleet"],
  ["snow", "🌨️", "Snow"],
  ["lightrain", "🌦️", "Light rain"],
  ["rain", "🌧️", "Rain"],
  ["fog", "🌫️", "Fog"],
  ["partlycloudy", "🌤️", "Partly cloudy"],
  ["fair", "🌤️", "Fair"],
  ["cloudy", "☁️", "Cloudy"],
  ["clearsky", "☀️", "Clear"],
];

function describeWeather(symbol) {
  const match = WEATHER_SYMBOLS.find(([key]) => String(symbol || "").includes(key));
  return match ? { icon: match[1], label: match[2] } : { icon: "🌡️", label: "" };
}

const forecastCache = new Map();

/** Current conditions and daily min/max from MET Norway, cached until the response's Expires time. */
async function fetchForecast(latitude, longitude) {
  // 2 decimals (about 1 km) are enough for a forecast and share less of the user's exact position;
  // MET allows at most 4, and rounding also keeps the cache key stable.
  const lat = Number(latitude).toFixed(2);
  const lon = Number(longitude).toFixed(2);
  const key = `${lat},${lon}`;
  const cached = forecastCache.get(key);
  if (cached && Date.now() < cached.expiresAt) return cached.forecast;

  // A plain GET without custom headers: MET does not support CORS preflight requests.
  const response = await fetch(`${WEATHER_API}?lat=${lat}&lon=${lon}`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const timeseries = (await response.json())?.properties?.timeseries || [];
  if (!timeseries.length) throw new Error("no forecast data");

  const first = timeseries[0].data;
  const forecast = {
    temperature: first.instant.details.air_temperature,
    feelsLike: first.instant.details.apparent_air_temperature ?? first.instant.details.air_temperature,
    // MET gives the clear-sky UV index: the value under a cloudless sky, so an upper bound on a cloudy day.
    uv: first.instant.details.ultraviolet_index_clear_sky,
    windKmh: (first.instant.details.wind_speed || 0) * 3.6,
    symbol: first.next_1_hours?.summary?.symbol_code || first.next_6_hours?.summary?.symbol_code || "",
    // The first 2-3 days come hour by hour; later entries are 6-hourly and have no next_1_hours.
    // An entry covers the hour after its time; the first one can already be over.
    hours: timeseries.filter((entry) => entry.data.next_1_hours && Date.parse(entry.time) + 3600000 > Date.now()).slice(0, 12).map((entry) => ({
      time: new Date(entry.time),
      temperature: entry.data.instant.details.air_temperature,
      symbol: entry.data.next_1_hours.summary.symbol_code,
    })),
    days: [],
  };

  const byDay = new Map();
  timeseries.forEach((entry) => {
    const time = new Date(entry.time);
    const day = time.toLocaleDateString("en-CA");
    const bucket = byDay.get(day) || { date: time, min: Infinity, max: -Infinity, symbol: "", symbolHourDistance: 24 };
    const temperature = entry.data.instant.details.air_temperature;
    bucket.min = Math.min(bucket.min, temperature);
    bucket.max = Math.max(bucket.max, temperature);
    // The day's symbol: the 6-hour forecast closest to noon.
    const symbol = entry.data.next_6_hours?.summary?.symbol_code;
    const distance = Math.abs(time.getHours() - 12);
    if (symbol && distance < bucket.symbolHourDistance) {
      bucket.symbol = symbol;
      bucket.symbolHourDistance = distance;
    }
    byDay.set(day, bucket);
  });
  forecast.days = [...byDay.values()].filter((day) => day.symbol).slice(0, 7);

  const expiresAt = Date.parse(response.headers.get("Expires") || "") || Date.now() + WEATHER_REFRESH_MS;
  forecastCache.set(key, { forecast, expiresAt });
  return forecast;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const clockWidget = {
  id: "clock",
  title: "Clock",
  group: "interactive",
  sizes: ["l", "m", "s"],
  defaultSize: "m",
  defaultEnabled: true,
  mount(body, _ctx, size) {
    const time = el("div", "widget-clock__time");
    const date = el("div", "widget-clock__date");
    body.append(time, date);
    const tick = () => {
      const now = new Date();
      time.textContent = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", ...(size === "l" ? { second: "2-digit" } : {}) });
      date.textContent = now.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  },
};

async function findCity(city) {
  const response = await fetch(`${GEOCODING_API}?q=${encodeURIComponent(city)}&limit=5`);
  if (!response.ok) throw new Error(`City search failed (HTTP ${response.status})`);
  const features = (await response.json())?.features || [];
  // Photon ranks by importance; prefer real settlements over districts or boundaries with the same name.
  const place = features.find((feature) => ["city", "town", "village"].includes(feature.properties?.osm_value))
    || features.find((feature) => feature.properties?.osm_key === "place")
    || features[0];
  if (!place) throw new Error("City not found");
  const [longitude, latitude] = place.geometry.coordinates;
  return { mode: "city", name: place.properties.name, latitude, longitude };
}

function locateByGps() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) {
      resolve(null);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => resolve({ name: "Current location", latitude: position.coords.latitude, longitude: position.coords.longitude }),
      () => resolve(null),
      { timeout: 8000, maximumAge: 15 * 60 * 1000 },
    );
  });
}

/**
 * A weather widget type: city or GPS location form, loading, refresh and the data credit, around `draw`, which
 * fills the body with one place's forecast. Several widgets of a type can be added, one per city.
 * settings.location: undefined or { mode: "gps" } -> current location; { mode: "city", name, latitude, longitude };
 * { mode: "ask" } -> a newly added widget that still needs a city.
 */
function weatherWidgetType({ id, title, sizes, defaultSize, defaultEnabled, draw }) {
  return {
    id,
    title,
    group: "interactive",
    multiple: true,
    sizes,
    defaultSize,
    defaultEnabled,
    newSettings: () => ({ location: { mode: "ask" } }),
    label: (settings) => {
      const location = settings?.location;
      if (location?.mode === "city") return location.name;
      if (location?.mode === "ask") return "new city";
      return "Current location";
    },
    mount(body, ctx, size) {
      let timer = null;
      let cancelled = false;
      const location = ctx.settings?.location || { mode: "gps" };

      // Swapping the forecast for the short location form or a loading note would shrink the card, and the
      // dashboard grid would reflow under the user's finger. The card keeps its height until the forecast is back.
      const holdHeight = () => {
        if (body.childElementCount) body.style.minBlockSize = `${body.offsetHeight}px`;
      };
      const releaseHeight = () => {
        body.style.minBlockSize = "";
      };

      // userOpened: the user tapped "Change". Only then the input takes focus (no surprise keyboard on the car screen)
      // and Cancel is offered, since there is a working view to go back to.
      const showLocationForm = (message, { userOpened = false } = {}) => {
        if (userOpened) holdHeight();
        body.replaceChildren();
        const note = el("p", "widget-note", message);
        const form = el("form", "widget-inline-form");
        const input = el("input", "widget-input");
        input.placeholder = "City, e.g. Kraków";
        input.name = "city";
        const button = el("button", "btn btn--primary btn--compact", "Set");
        button.type = "submit";
        form.append(input, button);
        form.addEventListener("submit", async (event) => {
          event.preventDefault();
          const city = input.value.trim();
          if (!city) return;
          try {
            ctx.saveSettings({ location: await findCity(city) });
          } catch (error) {
            // fetch() rejects with a TypeError when there is no connection; that is not a problem with the name.
            note.textContent = error instanceof TypeError
              ? "No internet connection. Try again when you are online."
              : `${error.message}. Try another name.`;
          }
        });

        const actions = el("div", "button-row");
        if (navigator.geolocation) {
          const gps = el("button", "btn btn--dark btn--compact", "Use current location");
          gps.type = "button";
          gps.addEventListener("click", () => ctx.saveSettings({ location: { mode: "gps" } }));
          actions.appendChild(gps);
        }
        if (userOpened) {
          const cancel = el("button", "btn btn--ghost btn--compact", "Cancel");
          cancel.type = "button";
          cancel.addEventListener("click", () => void load());
          actions.appendChild(cancel);
        }
        body.append(note, form, actions);
        if (userOpened) {
          // "Change location" sits at the bottom of a tall card; the form appears at its top.
          form.scrollIntoView({ block: "nearest" });
          input.focus({ preventScroll: true });
        }
      };

      const render = (place, forecast) => {
        body.replaceChildren();
        releaseHeight();
        draw(body, place, forecast, size);

        const footer = el("div", "widget-weather__footer");
        const change = el("button", "link-accent widget-link", "Change location");
        change.type = "button";
        change.addEventListener("click", () => showLocationForm("Show weather for a city, or for your current location.", { userOpened: true }));
        // Credit required by the data licences (MET Norway: CC BY 4.0; places: OpenStreetMap via Photon).
        const credit = el("a", "widget-credit", "Data from MET Norway");
        credit.href = "https://api.met.no/";
        credit.target = "_blank";
        credit.rel = "noopener noreferrer";
        footer.append(change, credit);
        body.appendChild(footer);
      };

      // quiet: the periodic refresh keeps the current forecast on screen until the new one arrives, and keeps it
      // when the refresh fails (no signal on the road).
      const load = async ({ quiet = false } = {}) => {
        if (location.mode === "ask") {
          showLocationForm("Which city should this widget show?");
          return;
        }
        if (!quiet) {
          holdHeight();
          body.replaceChildren(el("p", "widget-note", "Loading weather..."));
        }
        const place = location.mode === "city" ? location : await locateByGps();
        if (cancelled || (quiet && !place)) return;
        if (!place) {
          showLocationForm("Current location is not available. Enter a city instead.");
          return;
        }

        try {
          const forecast = await fetchForecast(place.latitude, place.longitude);
          if (!cancelled) render(place, forecast);
        } catch (error) {
          if (!cancelled && !quiet) body.replaceChildren(el("p", "text-error-state", `Weather unavailable (${error.message}).`));
        }
      };

      void load();
      timer = setInterval(() => void load({ quiet: true }), WEATHER_REFRESH_MS);
      return () => {
        cancelled = true;
        clearInterval(timer);
      };
    },
  };
}

/** The compact weather: temperature, conditions, wind and a row of days. */
const weatherWidget = weatherWidgetType({
  id: "weather",
  title: "Weather",
  sizes: ["l", "m", "s"],
  defaultSize: "m",
  defaultEnabled: true,
  draw(body, place, forecast, size) {
    const now = describeWeather(forecast.symbol);
    const head = el("div", "widget-weather__head");
    head.append(
      el("span", "widget-weather__temp", `${Math.round(forecast.temperature)}°C`),
      el("span", "widget-weather__icon", now.icon),
    );
    const placeName = el("div", "widget-weather__place", place.name);
    const meta = el("div", "widget-note", [now.label, `wind ${Math.round(forecast.windKmh)} km/h`].filter(Boolean).join(" • "));
    body.append(placeName, head, meta);

    if (size !== "s") {
      const days = el("div", "widget-weather__days");
      forecast.days.slice(0, size === "l" ? 7 : 4).forEach((day) => {
        const cell = el("div", "widget-weather__day");
        cell.append(
          el("span", "", day.date.toLocaleDateString([], { weekday: "short" })),
          el("span", "widget-weather__day-icon", describeWeather(day.symbol).icon),
          el("span", "", `${Math.round(day.max)}° / ${Math.round(day.min)}°`),
        );
        days.appendChild(cell);
      });
      body.appendChild(days);
    }
  },
});

/**
 * The full forecast: place, big temperature and today's range, the next hours, then one row per day with a bar
 * that places the day's low and high on the scale of the whole week.
 */
const weatherForecastWidget = weatherWidgetType({
  id: "weather-forecast",
  title: "Weather forecast",
  sizes: ["m", "l"],
  defaultSize: "m",
  defaultEnabled: true,
  draw(body, place, forecast, size) {
    const now = describeWeather(forecast.symbol);
    const isToday = (day) => day.date.toDateString() === new Date().toDateString();
    // Late in the evening today has no 6-hour forecast left and the list starts with tomorrow.
    const today = forecast.days.find(isToday);

    const top = el("div", "widget-forecast__top");
    const left = el("div", "widget-forecast__now");
    left.append(
      el("span", "widget-forecast__place", place.name),
      el("span", "widget-forecast__temp", `${Math.round(forecast.temperature)}°`),
      el("span", "widget-note", `Feels like ${Math.round(forecast.feelsLike)}°`),
    );
    const right = el("div", "widget-forecast__summary");
    right.append(el("span", "widget-forecast__icon", now.icon), el("span", "", now.label));
    if (today) right.append(el("span", "widget-note", `↓${Math.round(today.min)}° ↑${Math.round(today.max)}°`));
    if (Number.isFinite(forecast.uv)) right.append(el("span", "widget-note", `UV ${forecast.uv.toFixed(1)}`));
    right.append(el("span", "widget-note", `Wind ${Math.round(forecast.windKmh)} km/h`));
    top.append(left, right);

    const hours = el("div", "widget-forecast__hours");
    forecast.hours.slice(0, 6).forEach((hour, index) => {
      const cell = el("div", "widget-forecast__hour");
      cell.append(
        el("span", "widget-note", index ? hour.time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "Now"),
        el("span", "widget-forecast__hour-icon", describeWeather(hour.symbol).icon),
        el("span", "widget-forecast__hour-temp", `${Math.round(hour.temperature)}°`),
      );
      hours.appendChild(cell);
    });

    const days = forecast.days.slice(0, size === "l" ? 7 : 5);
    const low = Math.min(...days.map((day) => day.min));
    const span = Math.max(1, Math.max(...days.map((day) => day.max)) - low);
    const list = el("ul", "widget-forecast__days");
    days.forEach((day) => {
      const row = el("li", "widget-forecast__day");
      const track = el("span", "widget-forecast__range");
      const fill = el("span", "widget-forecast__range-fill");
      // Inline styles only for computed positions, as in the other bar widgets.
      fill.style.insetInlineStart = `${((day.min - low) / span) * 100}%`;
      fill.style.inlineSize = `${Math.max(4, ((day.max - day.min) / span) * 100)}%`;
      track.appendChild(fill);
      row.append(
        el("span", "", isToday(day) ? "Today" : day.date.toLocaleDateString([], { weekday: "short" })),
        el("span", "widget-forecast__day-icon", describeWeather(day.symbol).icon),
        el("span", "widget-note widget-forecast__low", `${Math.round(day.min)}°`),
        track,
        el("span", "widget-forecast__high", `${Math.round(day.max)}°`),
      );
      list.appendChild(row);
    });

    body.append(top, hours, list);
  },
});

const speedWidget = {
  id: "speed",
  title: "GPS Speed",
  group: "interactive",
  sizes: ["m", "s"],
  defaultSize: "s",
  defaultEnabled: true,
  mount(body, ctx) {
    const value = el("div", "widget-speed__value", "--");
    const unit = el("div", "widget-speed__unit", "km/h");
    const note = el("div", "widget-note", "Waiting for GPS...");
    body.append(value, unit, note);

    const update = ({ error, fix }) => {
      // The speed is null when the device cannot measure it (for example standing still on a desktop).
      if (fix) value.textContent = String(Math.round(fix.kmh ?? 0));
      if (error) note.textContent = error;
      else if (fix) {
        // How often fixes come and whose clock times them: what G-force and run timing depend on.
        const rate = fix.ms ? `, every ${(fix.ms / 1000).toFixed(1)} s (${fix.gpsClock ? "GPS" : "car"} clock)` : "";
        note.textContent = `Accuracy ±${Math.round(fix.accuracy)} m${rate}`;
      }
    };
    const unsubscribe = ctx.gps.subscribe(update);
    update(ctx.gps.state);
    return unsubscribe;
  },
};

const GRAVITY = 9.80665;
const G_RANGE = 1.2; // outer edge of the meter in g
const TRAIL_MS = 1500;
// Redraw cap for the meter: sensors fire up to 60 times a second, but 15 frames a second looks smooth here and
// costs a quarter of the canvas work on the car's CPU.
const GFORCE_FRAME_MS = 66;

// Only phones and tablets have a motion sensor worth reading. The Tesla browser (desktop Linux) can
// fire devicemotion events too, but without real data, and one changed reading was enough to turn the GPS estimate off.
const HAS_MOTION_SENSOR =
  /Android|iPhone|iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

/** Compass course in degrees from one GPS fix to the next. */
function courseBetween(from, to) {
  const rad = Math.PI / 180;
  const dLon = (to.longitude - from.longitude) * rad;
  const y = Math.sin(dLon) * Math.cos(to.latitude * rad);
  const x =
    Math.cos(from.latitude * rad) * Math.sin(to.latitude * rad) -
    Math.sin(from.latitude * rad) * Math.cos(to.latitude * rad) * Math.cos(dLon);
  return (Math.atan2(y, x) / rad + 360) % 360;
}

/**
 * Sports-car style G-meter from the browser's motion sensors (phone in the car). The car screen has no
 * motion sensors, so there the widget estimates the forces from the shared GPS feed instead. The dot shows the force felt in the seat: braking pushes it up, accelerating down,
 * a left turn pushes it right. Calibrate once the phone sits still in its mount: that sample defines
 * "down" and the phone's x axis defines "right", so any mounting angle works.
 */
const gForceWidget = {
  id: "gforce",
  title: "G-Force",
  group: "interactive",
  sizes: ["m", "s"],
  defaultSize: "s",
  defaultEnabled: true,
  mount(body, ctx) {
    const canvas = el("canvas", "widget-gforce__canvas");
    const readout = el("div", "widget-gforce__readout");
    const now = el("span", "widget-gforce__now", "0.00 g");
    const tilt = el("span", "widget-note", "");
    readout.append(now, tilt);
    const peaks = el("div", "widget-gforce__peaks");
    const note = el("p", "widget-note", "Waiting for motion sensors...");
    const actions = el("div", "button-row");
    const calibrate = el("button", "btn btn--dark btn--compact", "Calibrate");
    calibrate.type = "button";
    const reset = el("button", "btn btn--ghost btn--compact", "Reset peaks");
    reset.type = "button";
    actions.append(calibrate, reset);
    body.append(canvas, readout, peaks, note, actions);

    let gravity = null; // calibrated gravity vector (device frame)
    let calibrationSamples = [];
    let smoothed = { lat: 0, lon: 0 };
    let trail = [];
    let peak = { accel: 0, brake: 0, left: 0, right: 0 };
    let orientation = null;
    let baseOrientation = null;
    let gotMotion = false;
    let firstMotion = null;
    let frame = 0;
    let lastDraw = 0;
    let lastPeaksRender = 0;
    let onScreen = false;
    let stopGps = null;
    let fallbackTimer = 0;

    // Visible to the driver: page in front, widget scrolled into view, no player covering the dashboard.
    const isVisible = () => document.visibilityState === "visible" && onScreen && !canvas.closest(".hidden");

    // Draws on demand (new sensor data, resize, theme change), never in an endless loop, at most every
    // GFORCE_FRAME_MS, and only while visible: a car browser has no motion sensors, and a canvas redrawn
    // 60 times a second for nothing costs real CPU there.
    const requestDraw = () => {
      if (frame || !isVisible()) return;
      frame = setTimeout(draw, Math.max(0, lastDraw + GFORCE_FRAME_MS - performance.now()));
    };

    const renderPeaks = () => {
      peaks.replaceChildren(
        ...[["Brake", peak.brake], ["Accel", peak.accel], ["Left", peak.left], ["Right", peak.right]].map(([label, value]) => {
          const cell = el("span", "widget-gforce__peak");
          cell.append(el("span", "widget-note", label), el("span", "", `${value.toFixed(2)} g`));
          return cell;
        }),
      );
    };
    renderPeaks();

    const startCalibration = () => {
      gravity = null;
      calibrationSamples = [];
      baseOrientation = orientation ? { ...orientation } : null;
      note.textContent = "Calibrating: keep the car still for a moment...";
    };

    const onMotion = (event) => {
      const a = event.accelerationIncludingGravity;
      if (!a || a.x === null) return;
      const v = [a.x, a.y, a.z];
      if (!gotMotion) {
        // Some browsers fire devicemotion events without real data (zeros or a frozen reading). Only a vector of
        // about 1 g that changes counts as a sensor.
        const magnitude = Math.hypot(...v);
        if (magnitude < 4 || magnitude > 20) return;
        if (!firstMotion) {
          firstMotion = v;
          return;
        }
        if (v.every((c, i) => c === firstMotion[i])) return;
        gotMotion = true;
      }
      // A sensor that answers late wins over the GPS estimate.
      if (stopGps) {
        stopGps();
        stopGps = null;
        calibrate.classList.remove("hidden");
        note.classList.remove("hidden");
      }

      if (!gravity) {
        calibrationSamples.push(v);
        if (calibrationSamples.length >= 30) {
          gravity = [0, 1, 2].map((i) => calibrationSamples.reduce((sum, s) => sum + s[i], 0) / calibrationSamples.length);
          note.textContent = "Calibrated. Mount the phone with its right edge to the car's right.";
        }
        return;
      }

      // Horizontal axes from gravity: right = phone x projected flat, forward = down x right.
      const gLen = Math.hypot(...gravity) || GRAVITY;
      const down = gravity.map((c) => c / gLen);
      const xDotDown = down[0];
      let right = [1 - xDotDown * down[0], -xDotDown * down[1], -xDotDown * down[2]];
      const rLen = Math.hypot(...right) || 1;
      right = right.map((c) => c / rLen);
      const forward = [
        down[1] * right[2] - down[2] * right[1],
        down[2] * right[0] - down[0] * right[2],
        down[0] * right[1] - down[1] * right[0],
      ];
      const linear = v.map((c, i) => c - gravity[i]);
      const lat = (linear[0] * right[0] + linear[1] * right[1] + linear[2] * right[2]) / GRAVITY;
      const lon = (linear[0] * forward[0] + linear[1] * forward[1] + linear[2] * forward[2]) / GRAVITY;
      pushSample(lat, lon, 0.2, true);
    };

    // lat: the car's acceleration to the right, lon: forward, both in g. The fading trail is drawn only for
    // the fast motion sensor: on one GPS fix a second it would keep the canvas redrawing nonstop.
    const pushSample = (lat, lon, weight, withTrail) => {
      smoothed = {
        lat: smoothed.lat * (1 - weight) + lat * weight,
        lon: smoothed.lon * (1 - weight) + lon * weight,
      };
      peak = {
        accel: Math.max(peak.accel, smoothed.lon),
        brake: Math.max(peak.brake, -smoothed.lon),
        left: Math.max(peak.left, -smoothed.lat),
        right: Math.max(peak.right, smoothed.lat),
      };
      if (withTrail) trail.push({ lat: smoothed.lat, lon: smoothed.lon, time: performance.now() });
      requestDraw();
    };

    // GPS fallback: the speed change gives braking and acceleration, speed times the turn rate gives the side
    // force. A fix comes about once a second, so the meter is coarser than with a motion sensor.
    const startGps = () => {
      if (stopGps) return;
      calibrate.classList.add("hidden");
      let previous = null;
      const update = ({ error, fix }) => {
        // The GPS meter speaks for itself: a text shows only while there is no speed to work with.
        const hasSpeed = Number.isFinite(fix?.kmh);
        note.classList.toggle("hidden", !error && hasSpeed);
        note.textContent = error || (fix ? "GPS gives no speed yet." : "Waiting for GPS...");
        if (!hasSpeed || fix.time === previous?.time) return;
        const speed = fix.kmh / 3.6;
        const current = { speed, latitude: fix.latitude, longitude: fix.longitude, time: fix.time, course: null };
        if (previous) {
          const seconds = (fix.time - previous.time) / 1000;
          // The course is meaningless when standing still; from two positions it needs a few metres of travel.
          if (speed > 1 && Number.isFinite(fix.heading)) current.course = fix.heading;
          else if (speed > 3) current.course = courseBetween(previous, current);
          if (seconds <= 5) {
            const lon = (speed - previous.speed) / seconds / GRAVITY;
            const turn =
              current.course !== null && previous.course !== null ? ((current.course - previous.course + 540) % 360) - 180 : 0;
            const lat = (speed * ((turn * Math.PI) / 180)) / seconds / GRAVITY;
            pushSample(lat, lon, 0.5, false);
          }
        }
        previous = current;
      };
      stopGps = ctx.gps.subscribe(update);
      update(ctx.gps.state);
    };

    const onOrientation = (event) => {
      if (event.beta === null) return;
      orientation = { pitch: event.beta, roll: event.gamma };
      if (!baseOrientation) baseOrientation = { ...orientation };
      requestDraw();
    };

    const draw = () => {
      frame = 0;
      if (!isVisible()) return;
      lastDraw = performance.now();
      const styles = getComputedStyle(body);
      const ink = styles.getPropertyValue("--color-ink").trim() || "#fff";
      const muted = styles.getPropertyValue("--color-muted").trim() || "#999";
      const track = styles.getPropertyValue("--color-track").trim() || "rgba(255,255,255,0.15)";
      const accent = styles.getPropertyValue("--color-accent").trim() || "#3e6ae1";

      const size = Math.min(body.clientWidth, 260);
      // Not laid out (hidden behind the player or a closed tab): a negative radius would throw every frame.
      if (size < 40) return;
      const ratio = window.devicePixelRatio || 1;
      if (canvas.width !== size * ratio) {
        canvas.width = size * ratio;
        canvas.height = size * ratio;
        canvas.style.width = `${size}px`;
        canvas.style.height = `${size}px`;
      }
      const ctx = canvas.getContext("2d");
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, size, size);
      const c = size / 2;
      const radius = c - 14;
      const toPx = (g) => (g / G_RANGE) * radius;

      // Rings at 0.5 g and 1 g, crosshair, axis labels.
      ctx.lineWidth = 1;
      [0.5, 1].forEach((g) => {
        ctx.strokeStyle = g === 1 ? muted : track;
        ctx.beginPath();
        ctx.arc(c, c, toPx(g), 0, Math.PI * 2);
        ctx.stroke();
      });
      ctx.strokeStyle = track;
      ctx.beginPath();
      ctx.moveTo(c - radius, c);
      ctx.lineTo(c + radius, c);
      ctx.moveTo(c, c - radius);
      ctx.lineTo(c, c + radius);
      ctx.stroke();
      ctx.fillStyle = muted;
      ctx.font = "11px -apple-system, Arial, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Brake", c, 11);
      ctx.fillText("Accel", c, size - 3);
      ctx.fillText("1 g", c + toPx(1) - 10, c - 4);

      // Felt force: opposite to the car's acceleration.
      const toPoint = (lat, lon) => [
        c + toPx(Math.max(-G_RANGE, Math.min(G_RANGE, -lat))),
        c + toPx(Math.max(-G_RANGE, Math.min(G_RANGE, lon))),
      ];
      const [x, y] = toPoint(smoothed.lat, smoothed.lon);
      const time = performance.now();
      trail = trail.filter((point) => time - point.time < TRAIL_MS);

      trail.forEach((point, index) => {
        const age = (time - point.time) / TRAIL_MS;
        const [px, py] = toPoint(point.lat, point.lon);
        ctx.globalAlpha = Math.max(0, 0.5 * (1 - age));
        ctx.fillStyle = accent;
        ctx.beginPath();
        ctx.arc(px, py, 3 + 2 * (index / trail.length), 0, Math.PI * 2);
        ctx.fill();
      });
      ctx.globalAlpha = 1;
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.arc(x, y, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = ink;
      ctx.lineWidth = 2;
      ctx.stroke();

      now.textContent = `${Math.hypot(smoothed.lat, smoothed.lon).toFixed(2)} g`;
      if (orientation && baseOrientation) {
        const pitch = orientation.pitch - baseOrientation.pitch;
        const roll = orientation.roll - baseOrientation.roll;
        tilt.textContent = `Pitch ${pitch.toFixed(0)}° · Roll ${roll.toFixed(0)}°`;
      }
      if (time - lastPeaksRender > 250) {
        lastPeaksRender = time;
        renderPeaks();
      }
      // Keep animating only while the trail is still fading out.
      if (trail.length) requestDraw();
    };

    const start = () => {
      window.addEventListener("devicemotion", onMotion);
      window.addEventListener("deviceorientation", onOrientation);
      startCalibration();
      fallbackTimer = setTimeout(() => {
        if (!gotMotion) startGps();
      }, 2500);
    };

    if (!HAS_MOTION_SENSOR || typeof DeviceMotionEvent === "undefined") {
      startGps();
    } else if (typeof DeviceMotionEvent.requestPermission === "function") {
      // iOS asks for permission, and only after a tap.
      note.textContent = "Tap Enable sensors to use the phone's accelerometer.";
      const enable = el("button", "btn btn--primary btn--compact", "Enable sensors");
      enable.type = "button";
      enable.addEventListener("click", async () => {
        try {
          const motion = await DeviceMotionEvent.requestPermission();
          if (typeof DeviceOrientationEvent?.requestPermission === "function") await DeviceOrientationEvent.requestPermission();
          if (motion === "granted") {
            enable.remove();
            start();
          } else {
            note.textContent = "Motion sensor access was denied.";
          }
        } catch (error) {
          note.textContent = `Motion sensors unavailable (${error.message}).`;
        }
      });
      actions.prepend(enable);
    } else {
      start();
    }

    calibrate.addEventListener("click", startCalibration);
    reset.addEventListener("click", () => {
      peak = { accel: 0, brake: 0, left: 0, right: 0 };
      renderPeaks();
    });

    // Redraw the static dial when the widget gets its size or the light/dark theme changes.
    const resizeObserver = new ResizeObserver(() => requestDraw());
    resizeObserver.observe(body);
    const themeObserver = new MutationObserver(() => requestDraw());
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const intersectionObserver = new IntersectionObserver(([entry]) => {
      onScreen = entry.isIntersecting;
      requestDraw();
    });
    intersectionObserver.observe(canvas);
    const onVisibilityChange = () => requestDraw();
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      clearTimeout(frame);
      clearTimeout(fallbackTimer);
      stopGps?.();
      resizeObserver.disconnect();
      themeObserver.disconnect();
      intersectionObserver.disconnect();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("devicemotion", onMotion);
      window.removeEventListener("deviceorientation", onOrientation);
    };
  },
};

const CHART_HEIGHT = 110;

/**
 * Line chart on a canvas for the GPS widgets. Like the G-meter it draws only on demand (new data, resize, theme
 * change) and only while visible. update({ samples: [{ time, value }], now, windowMs, min, max, format, span }).
 */
function lineChart(body) {
  const canvas = el("canvas", "widget-chart");
  let data = null;

  const draw = () => {
    if (!data || document.visibilityState !== "visible" || canvas.closest(".hidden")) return;
    const width = canvas.clientWidth;
    if (width < 40) return;
    const ratio = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(CHART_HEIGHT * ratio);
    }
    const g = canvas.getContext("2d");
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, width, CHART_HEIGHT);
    const styles = getComputedStyle(body);
    const muted = styles.getPropertyValue("--color-muted").trim() || "#999";
    const track = styles.getPropertyValue("--color-track").trim() || "rgba(255,255,255,0.15)";
    const accent = styles.getPropertyValue("--color-accent").trim() || "#3e6ae1";

    const { samples, now, windowMs, min, max, format, span } = data;
    const top = 16;
    const bottom = CHART_HEIGHT - 16;
    const x = (time) => ((time - (now - windowMs)) / windowMs) * width;
    const y = (value) => bottom - ((value - min) / (max - min)) * (bottom - top);

    g.strokeStyle = track;
    g.lineWidth = 1;
    g.beginPath();
    [top, bottom].forEach((lineY) => {
      g.moveTo(0, lineY);
      g.lineTo(width, lineY);
    });
    g.stroke();
    g.fillStyle = muted;
    g.font = "11px -apple-system, Arial, sans-serif";
    g.textAlign = "left";
    g.fillText(format(max), 0, top - 4);
    g.fillText(format(min), 0, CHART_HEIGHT - 2);
    g.textAlign = "right";
    g.fillText(span, width, CHART_HEIGHT - 2);

    g.strokeStyle = accent;
    g.lineWidth = 2;
    g.lineJoin = "round";
    g.beginPath();
    samples.forEach((sample, index) => {
      if (index) g.lineTo(x(sample.time), y(sample.value));
      else g.moveTo(x(sample.time), y(sample.value));
    });
    g.stroke();
  };

  const resizeObserver = new ResizeObserver(draw);
  resizeObserver.observe(canvas);
  const themeObserver = new MutationObserver(draw);
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  document.addEventListener("visibilitychange", draw);

  return {
    canvas,
    update(next) {
      data = next;
      draw();
    },
    dispose() {
      resizeObserver.disconnect();
      themeObserver.disconnect();
      document.removeEventListener("visibilitychange", draw);
    },
  };
}

/** Seconds since a run started: GPS time to the last fix, then the device clock since that fix arrived. */
function runElapsed(state, run) {
  return Math.max(0, (state.fix.time - run.start + (Date.now() - state.fix.receivedAt)) / 1000);
}

/** Fastest time per run mode, Infinity where there is none yet. */
function bestTimes(runs) {
  return Object.fromEntries(RUN_MODES.map((mode) => [
    mode.id,
    Math.min(...runs.filter((run) => run.mode === mode.id).map((run) => run.seconds)),
  ]));
}

// Launches listed under the current one in the Performance widget.
const LAUNCH_HISTORY = 5;

/** When a launch started: the time today, the day for older ones. */
function launchLabel(at) {
  const date = new Date(at);
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString([], { day: "numeric", month: "short" });
}

/**
 * Performance meter: a speed dial with every timed run next to it (0-100, 0-120, 60-100, 80-120, 100-200, 0-200 and the
 * quarter mile with its trap speed), then a table of launches with a time per 10 km/h, from 0 (0-70) or of each step
 * alone (60-70, which also lists runs started while driving): the best of each, the current or latest launch and the
 * ones before it, with the records marked. The latest result is highlighted; runs start on their own (see GpsTracker)
 * unless timing is paused with the button.
 */
const performanceWidget = {
  id: "performance",
  title: "Performance",
  group: "interactive",
  sizes: ["m"],
  defaultSize: "m",
  defaultEnabled: true,
  mount(body, ctx) {
    const layout = el("div", "widget-perf");
    const dial = el("div", "widget-perf__dial");
    const canvas = el("canvas", "widget-perf__canvas");
    const readout = el("div", "widget-perf__readout");
    const speed = el("span", "widget-perf__speed", "--");
    readout.append(speed, el("span", "widget-note", "km/h"));
    dial.append(canvas, readout);
    const list = el("ul", "widget-perf__list");
    const rows = new Map(RUN_MODES.map((mode) => {
      const row = el("li", "widget-perf__row");
      const best = el("span", "widget-note", "");
      const time = el("span", "widget-perf__time", "--");
      row.append(el("span", "", mode.distanceM ? mode.id : `${mode.id} km/h`), best, time);
      list.append(row);
      return [mode.id, { row, best, time, last: "--" }];
    }));
    const splitsMode = RUN_MODES.find((mode) => mode.splitKmh);
    const launchesBox = el("div", "widget-perf__launches");
    const table = el("table", "widget-perf__table");
    const tableRow = (label, tag) => {
      const row = el("tr");
      const head = el("th", "", label);
      head.scope = "row";
      const cells = Array.from({ length: splitsMode.to / splitsMode.splitKmh }, () => el(tag, "", "--"));
      row.append(head, ...cells);
      table.append(row);
      return { row, head, cells };
    };
    const headCells = tableRow("km/h", "th").cells;
    headCells.forEach((cell) => { cell.scope = "col"; });
    const views = el("div", "chip-row");
    const viewChips = [["From 0", false], ["Every 10 km/h", true]].map(([label, value]) => {
      const chip = el("button", "chip", label);
      chip.type = "button";
      chip.addEventListener("click", () => {
        byStep = value;
        ctx.storage.saveSplitsByStep(value);
        renderView();
        renderRuns();
        renderLaunches();
      });
      views.append(chip);
      return { chip, value };
    });
    const bestRow = tableRow("Best", "td");
    bestRow.row.className = "is-best";
    const nowRow = tableRow("Now", "td");
    nowRow.row.className = "is-now";
    const historyRows = Array.from({ length: LAUNCH_HISTORY }, () => tableRow("", "td"));
    launchesBox.append(table);
    const note = el("p", "widget-note", "Waiting for GPS...");
    const actions = el("div", "button-row");
    const toggle = el("button", "btn btn--ghost btn--compact", "Pause timing");
    toggle.type = "button";
    actions.append(toggle);
    layout.append(dial, list);
    body.append(layout, views, launchesBox, note, actions);

    let state = ctx.gps.state;
    let renderedRuns = -1;
    let ticker = 0;
    let kmh = 0;
    let launches = [];
    let best = [];
    let byStep = ctx.storage.getSplitsByStep();

    const renderView = () => {
      viewChips.forEach(({ chip, value }) => {
        chip.classList.toggle("is-active", value === byStep);
        chip.setAttribute("aria-pressed", String(value === byStep));
      });
      headCells.forEach((cell, index) => {
        cell.textContent = `${byStep ? index * splitsMode.splitKmh : 0}-${(index + 1) * splitsMode.splitKmh}`;
      });
    };
    renderView();

    // The dial is redrawn on each GPS fix (about once a second), on resize and on a theme change, while visible.
    const draw = () => {
      if (document.visibilityState !== "visible" || canvas.closest(".hidden")) return;
      const size = dial.clientWidth;
      if (size < 80) return;
      const ratio = window.devicePixelRatio || 1;
      if (canvas.width !== Math.round(size * ratio)) {
        canvas.width = Math.round(size * ratio);
        canvas.height = Math.round(size * ratio);
      }
      const g = canvas.getContext("2d");
      g.setTransform(ratio, 0, 0, ratio, 0, 0);
      g.clearRect(0, 0, size, size);
      const styles = getComputedStyle(body);
      const muted = styles.getPropertyValue("--color-muted").trim() || "#999";
      const track = styles.getPropertyValue("--color-track").trim() || "rgba(255,255,255,0.15)";
      const accent = styles.getPropertyValue("--color-accent").trim() || "#3e6ae1";

      const center = size / 2;
      const radius = center - 8;
      const scale = kmh > 240 ? 300 : 240;
      const step = scale === 240 ? 40 : 50;
      const startAngle = Math.PI * 0.75;
      const sweep = Math.PI * 1.5;
      const angle = (value) => startAngle + sweep * Math.min(1, value / scale);

      g.lineCap = "round";
      g.lineWidth = 10;
      g.strokeStyle = track;
      g.beginPath();
      g.arc(center, center, radius, startAngle, startAngle + sweep);
      g.stroke();
      if (kmh > 0.5) {
        g.strokeStyle = accent;
        g.beginPath();
        g.arc(center, center, radius, startAngle, angle(kmh));
        g.stroke();
      }
      g.fillStyle = muted;
      g.font = "11px -apple-system, Arial, sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      for (let value = 0; value <= scale; value += step) {
        g.fillText(String(value), center + Math.cos(angle(value)) * (radius - 22), center + Math.sin(angle(value)) * (radius - 22));
      }
    };

    const renderRuns = () => {
      renderedRuns = state.savedRuns;
      const runs = ctx.storage.getAccelRuns();
      const fastest = bestTimes(runs);
      rows.forEach((row, id) => {
        const last = runs.find((run) => run.mode === id);
        row.last = last ? `${last.seconds.toFixed(2)} s${last.trapKmh ? ` @ ${last.trapKmh}` : ""}` : "--";
        row.best.textContent = Number.isFinite(fastest[id]) ? `best ${fastest[id].toFixed(2)}` : "";
        row.row.classList.toggle("is-latest", Boolean(last) && last === runs[0]);
      });
      // A run started while driving has no time from 0, so only the other view lists it.
      launches = ctx.storage.getLaunches().filter((launch) => byStep || !launch.from);
      best = bestSplits(launches, byStep);
    };

    // A launch in progress is marked as soon as it beats a saved record; the Best row follows once it is saved.
    const fillRow = ({ cells }, times, isRecord) => {
      cells.forEach((cell, index) => {
        const seconds = times[index];
        cell.textContent = Number.isFinite(seconds) ? seconds.toFixed(1) : "--";
        cell.classList.toggle("is-record", Number.isFinite(seconds) && isRecord(seconds, best[index]));
      });
    };

    const renderLaunches = () => {
      const now = state.splits;
      fillRow(bestRow, best, () => false);
      fillRow(nowRow, now ? splitTimes(now, byStep) : [], (seconds, record) => (now.active ? seconds <= record : seconds === record));
      const earlier = launches.filter((launch) => launch.at !== now?.at);
      historyRows.forEach((row, index) => {
        const launch = earlier[index];
        row.row.classList.toggle("hidden", !launch);
        if (!launch) return;
        row.head.textContent = launchLabel(launch.at);
        fillRow(row, splitTimes(launch, byStep), (seconds, record) => seconds === record);
      });
    };

    // A running row counts up ten times a second; the ticker stops as soon as no run is in progress.
    const renderTimes = () => {
      let running = false;
      rows.forEach((row, id) => {
        const run = state.runs[id];
        if (run?.phase === "running") {
          running = true;
          row.time.textContent = `${runElapsed(state, run).toFixed(1)} s`;
        } else {
          row.time.textContent = row.last;
        }
      });
      if (running && !ticker) ticker = setInterval(renderTimes, 100);
      if (!running && ticker) {
        clearInterval(ticker);
        ticker = 0;
      }
    };

    toggle.addEventListener("click", () => ctx.gps.setTimingPaused(!state.timingPaused));

    const update = (next) => {
      state = next;
      kmh = Number.isFinite(state.fix?.kmh) ? state.fix.kmh : 0;
      speed.textContent = Number.isFinite(state.fix?.kmh) ? kmh.toFixed(1) : "--";
      toggle.textContent = state.timingPaused ? "Resume timing" : "Pause timing";
      toggle.classList.toggle("btn--primary", state.timingPaused);
      toggle.classList.toggle("btn--ghost", !state.timingPaused);
      if (state.error) note.textContent = state.error;
      else if (state.timingPaused) note.textContent = "Timing is paused. Tap Resume timing to time your runs.";
      else note.textContent = state.fix ? "Runs start on their own: from a stop, or while driving (see Every 10 km/h)." : "Waiting for GPS...";
      if (state.savedRuns !== renderedRuns) renderRuns();
      renderTimes();
      renderLaunches();
      draw();
    };

    const resizeObserver = new ResizeObserver(draw);
    resizeObserver.observe(dial);
    const themeObserver = new MutationObserver(draw);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    document.addEventListener("visibilitychange", draw);
    const unsubscribe = ctx.gps.subscribe(update);
    update(ctx.gps.state);
    return () => {
      unsubscribe();
      clearInterval(ticker);
      resizeObserver.disconnect();
      themeObserver.disconnect();
      document.removeEventListener("visibilitychange", draw);
    };
  },
};

const RUN_HINTS = {
  "0-100": { idle: "Stop the car to start.", armed: "Ready: go." },
  "60-100": { idle: "Slow below 60 km/h to start.", armed: "Ready: accelerate past 60." },
  "80-120": { idle: "Slow below 80 km/h to start.", armed: "Ready: accelerate past 80." },
};

/**
 * 0-100, 60-100 and 80-120 km/h times from GPS speed. Runs start and stop on their own (see GpsTracker) and stay in
 * this browser, so the list compares every run with the best one of its kind.
 */
const accelWidget = {
  id: "accel",
  title: "Acceleration",
  group: "interactive",
  sizes: ["m"],
  defaultSize: "m",
  defaultEnabled: true,
  mount(body, ctx) {
    const modes = el("div", "widget-accel__modes");
    const cells = new Map(RUN_MODES.filter((mode) => RUN_HINTS[mode.id]).map((mode) => {
      const cell = el("div", "widget-accel__mode");
      const time = el("span", "widget-accel__time", "--");
      const best = el("span", "widget-note", "");
      const status = el("span", "widget-note", "");
      cell.append(el("span", "widget-note", `${mode.id} km/h`), time, best, status);
      modes.append(cell);
      return [mode.id, { time, best, status }];
    }));
    const list = el("ol", "widget-accel__runs");
    const note = el("p", "widget-note", "Waiting for GPS...");
    const actions = el("div", "button-row");
    const clear = el("button", "btn btn--ghost btn--compact", "Clear runs");
    clear.type = "button";
    actions.append(clear);
    body.append(modes, list, note, actions);

    let state = ctx.gps.state;
    let renderedRuns = -1;
    let ticker = 0;

    const renderRuns = () => {
      renderedRuns = state.savedRuns;
      const runs = ctx.storage.getAccelRuns();
      const best = bestTimes(runs);
      cells.forEach((cell, id) => {
        const last = runs.find((run) => run.mode === id);
        cell.time.textContent = last ? `${last.seconds.toFixed(2)} s` : "--";
        cell.best.textContent = Number.isFinite(best[id]) ? `Best ${best[id].toFixed(2)} s` : "No runs yet";
      });
      list.replaceChildren(...runs.slice(0, 8).map((run) => {
        const row = el("li", "widget-accel__run");
        const behind = run.seconds - best[run.mode];
        row.append(
          el("span", "widget-note", new Date(run.at).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })),
          el("span", "", run.mode),
          el("span", "", `${run.seconds.toFixed(2)} s${run.trapKmh ? ` @ ${run.trapKmh}` : ""}`),
          el("span", "widget-note", behind > 0 ? `+${behind.toFixed(2)}` : "Best"),
        );
        return row;
      }));
      clear.classList.toggle("hidden", !runs.length && !ctx.storage.getLaunches().length);
    };

    // A running timer counts up ten times a second; the ticker stops as soon as no run is in progress.
    const renderStatus = () => {
      let running = false;
      cells.forEach(({ status }, id) => {
        const run = state.runs[id];
        if (run.phase === "running") {
          running = true;
          status.textContent = `Running ${runElapsed(state, run).toFixed(1)} s`;
        } else {
          status.textContent = state.timingPaused ? "Timing paused." : RUN_HINTS[id][run.phase];
        }
      });
      if (running && !ticker) ticker = setInterval(renderStatus, 100);
      if (!running && ticker) {
        clearInterval(ticker);
        ticker = 0;
      }
    };

    const update = (next) => {
      state = next;
      note.textContent = state.error || (state.fix ? "Measured from GPS speed." : "Waiting for GPS...");
      if (state.savedRuns !== renderedRuns) renderRuns();
      renderStatus();
    };

    clear.addEventListener("click", () => {
      if (!confirm("Delete all saved acceleration runs?")) return;
      ctx.storage.saveAccelRuns([]);
      ctx.storage.saveLaunches([]);
      renderRuns();
    });

    const unsubscribe = ctx.gps.subscribe(update);
    update(ctx.gps.state);
    return () => {
      unsubscribe();
      clearInterval(ticker);
    };
  },
};

/** Distance, driving time, average and top speed since the page opened or the last reset. */
const tripWidget = {
  id: "trip",
  title: "Trip",
  group: "interactive",
  sizes: ["s", "m"],
  defaultSize: "s",
  defaultEnabled: true,
  mount(body, ctx) {
    const grid = el("div", "widget-trip__grid");
    const cell = (label) => {
      const value = el("span", "widget-trip__value", "--");
      const box = el("div", "widget-trip__cell");
      box.append(value, el("span", "widget-note", label));
      grid.append(box);
      return value;
    };
    const distance = cell("Distance");
    const time = cell("Driving time");
    const average = cell("Average");
    const max = cell("Top speed");
    const note = el("p", "widget-note", "");
    const actions = el("div", "button-row");
    const reset = el("button", "btn btn--ghost btn--compact", "Reset trip");
    reset.type = "button";
    actions.append(reset);
    body.append(grid, note, actions);

    const update = (state) => {
      const { trip } = state;
      const minutes = Math.floor(trip.movingMs / 60000);
      distance.textContent = `${(trip.distanceM / 1000).toFixed(1)} km`;
      time.textContent = `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
      average.textContent = trip.movingMs ? `${Math.round(trip.distanceM / 1000 / (trip.movingMs / 3600000))} km/h` : "--";
      max.textContent = `${Math.round(trip.maxKmh)} km/h`;
      note.textContent = state.error || `Since ${new Date(trip.startedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    };
    reset.addEventListener("click", () => ctx.gps.resetTrip());

    const unsubscribe = ctx.gps.subscribe(update);
    update(ctx.gps.state);
    return unsubscribe;
  },
};

const speedChartWidget = {
  id: "speed-chart",
  title: "Speed chart",
  group: "interactive",
  sizes: ["m"],
  defaultSize: "m",
  defaultEnabled: true,
  mount(body, ctx) {
    const value = el("span", "widget-chart__value", "--");
    const chart = lineChart(body);
    const note = el("p", "widget-note", "Waiting for GPS...");
    body.append(value, chart.canvas, note);

    const update = (state) => {
      const samples = state.speedSamples;
      value.textContent = Number.isFinite(state.fix?.kmh) ? `${Math.round(state.fix.kmh)} km/h` : "--";
      note.textContent = state.error || (samples.length ? "Last 60 seconds" : "Waiting for GPS...");
      if (!samples.length) return;
      const top = Math.max(60, Math.ceil(Math.max(...samples.map((sample) => sample.value)) / 20) * 20);
      chart.update({ samples, now: samples.at(-1).time, windowMs: 60 * 1000, min: 0, max: top, format: (v) => `${v} km/h`, span: "60 s" });
    };

    const unsubscribe = ctx.gps.subscribe(update);
    update(ctx.gps.state);
    return () => {
      unsubscribe();
      chart.dispose();
    };
  },
};

/** Altitude over the last hour plus the climb and descent of the trip, for mountain roads. */
const altitudeWidget = {
  id: "altitude",
  title: "Altitude",
  group: "interactive",
  sizes: ["m"],
  defaultSize: "m",
  defaultEnabled: true,
  mount(body, ctx) {
    const readout = el("div", "widget-gforce__readout");
    const value = el("span", "widget-chart__value", "--");
    const climb = el("span", "widget-note", "");
    readout.append(value, climb);
    const chart = lineChart(body);
    const note = el("p", "widget-note", "Waiting for GPS...");
    body.append(readout, chart.canvas, note);

    const update = (state) => {
      const samples = state.altitudeSamples;
      const altitude = state.fix?.altitude;
      value.textContent = Number.isFinite(altitude) ? `${Math.round(altitude)} m` : "--";
      climb.textContent = `Up ${Math.round(state.climb.ascent)} m · Down ${Math.round(state.climb.descent)} m`;
      if (state.error) note.textContent = state.error;
      else if (!state.fix) note.textContent = "Waiting for GPS...";
      else if (!samples.length) note.textContent = "The GPS in this browser reports no altitude.";
      else note.textContent = "Last hour; climb and descent since the trip started";
      if (!samples.length) return;
      const values = samples.map((sample) => sample.value);
      let min = Math.floor((Math.min(...values) - 5) / 10) * 10;
      let max = Math.ceil((Math.max(...values) + 5) / 10) * 10;
      if (max - min < 40) {
        const middle = Math.round((max + min) / 20) * 10;
        min = middle - 20;
        max = middle + 20;
      }
      chart.update({ samples, now: state.fix.time, windowMs: 60 * 60 * 1000, min, max, format: (v) => `${v} m`, span: "1 h" });
    };

    const unsubscribe = ctx.gps.subscribe(update);
    update(ctx.gps.state);
    return () => {
      unsubscribe();
      chart.dispose();
    };
  },
};

const calculatorWidget = {
  id: "calculator",
  title: "Calculator",
  group: "interactive",
  sizes: ["m"],
  defaultSize: "m",
  defaultEnabled: false,
  mount(body) {
    let expression = "";
    const display = el("output", "widget-calc__display", "0");
    const keys = el("div", "widget-calc__keys");
    ["C", "⌫", "%", "÷", "7", "8", "9", "×", "4", "5", "6", "-", "1", "2", "3", "+", "0", ".", "="].forEach((key) => {
      const button = el("button", `widget-calc__key${/[÷×\-+=]/.test(key) ? " is-operator" : ""}${key === "0" ? " is-wide" : ""}`, key);
      button.type = "button";
      button.dataset.key = key;
      keys.appendChild(button);
    });
    body.append(display, keys);

    keys.addEventListener("click", (event) => {
      const key = event.target.closest("[data-key]")?.dataset.key;
      if (!key) return;
      if (key === "C") expression = "";
      else if (key === "⌫") expression = expression.slice(0, -1);
      else if (key === "=") {
        const result = evaluateExpression(expression);
        expression = Number.isFinite(result) ? String(Number(result.toPrecision(12))) : "";
        display.textContent = Number.isFinite(result) ? expression : "Error";
        return;
      } else expression += key;
      display.textContent = expression || "0";
    });
    return () => {};
  },
};

/** Evaluates "+ - × ÷ %" expressions with operator precedence, without eval(). */
export function evaluateExpression(expression) {
  const tokens = String(expression).match(/\d*\.?\d+%?|[+\-×÷]/g);
  if (!tokens) return NaN;

  const values = [];
  const operators = [];
  const precedence = { "+": 1, "-": 1, "×": 2, "÷": 2 };
  const apply = () => {
    const b = values.pop();
    const a = values.pop();
    const op = operators.pop();
    if (a === undefined || b === undefined) {
      values.push(NaN);
      return;
    }
    values.push(op === "+" ? a + b : op === "-" ? a - b : op === "×" ? a * b : a / b);
  };

  let expectNumber = true;
  let negateNext = false;
  for (const token of tokens) {
    if (precedence[token] && !expectNumber) {
      while (operators.length && precedence[operators[operators.length - 1]] >= precedence[token]) apply();
      operators.push(token);
      expectNumber = true;
    } else if (token === "-" && expectNumber) {
      negateNext = !negateNext;
    } else if (!precedence[token]) {
      const value = token.endsWith("%") ? parseFloat(token) / 100 : parseFloat(token);
      values.push(negateNext ? -value : value);
      negateNext = false;
      expectNumber = false;
    } else {
      return NaN;
    }
  }
  while (operators.length) apply();
  return values.length === 1 ? values[0] : NaN;
}

const todoWidget = {
  id: "todo",
  title: "Todo list",
  group: "interactive",
  sizes: ["l", "m"],
  defaultSize: "m",
  defaultEnabled: false,
  mount(body, ctx) {
    const form = el("form", "widget-inline-form");
    const input = el("input", "widget-input");
    input.placeholder = "Add a task";
    const add = el("button", "btn btn--primary btn--compact", "Add");
    add.type = "submit";
    form.append(input, add);
    const list = el("ul", "widget-todo__list");
    body.append(form, list);

    const render = () => {
      const todos = ctx.storage.getTodos();
      list.replaceChildren(...todos.map((todo, index) => {
        const row = el("li", `widget-todo__item${todo.done ? " is-done" : ""}`);
        const label = el("label", "widget-todo__label");
        const checkbox = el("input");
        checkbox.type = "checkbox";
        checkbox.checked = Boolean(todo.done);
        checkbox.dataset.index = String(index);
        label.append(checkbox, el("span", "", todo.text));
        const remove = el("button", "icon-btn icon-btn--compact");
        remove.type = "button";
        remove.dataset.remove = String(index);
        remove.setAttribute("aria-label", "Delete task");
        remove.appendChild(el("span", "icon icon--sm icon-mask icon-mask--trash"));
        row.append(label, remove);
        return row;
      }));
      if (!todos.length) list.appendChild(el("li", "widget-note", "Nothing to do."));
    };

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      ctx.storage.saveTodos([...ctx.storage.getTodos(), { text, done: false }]);
      input.value = "";
      render();
    });
    list.addEventListener("change", (event) => {
      const index = Number(event.target.dataset.index);
      const todos = ctx.storage.getTodos();
      if (!todos[index]) return;
      todos[index].done = event.target.checked;
      ctx.storage.saveTodos(todos);
      render();
    });
    list.addEventListener("click", (event) => {
      const index = event.target.closest("[data-remove]")?.dataset.remove;
      if (index === undefined) return;
      ctx.storage.saveTodos(ctx.storage.getTodos().filter((_, i) => i !== Number(index)));
      render();
    });

    render();
    return () => {};
  },
};

const jellyfinCache = new Map();

function jellyfinRowWidget({ id, title, load }) {
  return {
    id,
    title,
    group: "jellyfin",
    sizes: ["l", "m"],
    defaultSize: "l",
    defaultEnabled: id === "jf-continue" || id === "jf-movies",
    mount(body, ctx) {
      let cancelled = false;
      const row = el("div", "widget-row");
      body.appendChild(el("p", "widget-note", "Loading..."));

      row.addEventListener("click", (event) => {
        const tile = event.target.closest('[data-play-type="jellyfin"]');
        if (!tile) return;
        ctx.playJellyfin(tile.dataset.itemId, decodeURIComponent(tile.dataset.videoTitle || ""), tile.dataset.serverBaseUrl);
      });

      (async () => {
        const library = await ctx.jellyfin.getLibraryClient();
        if (!library) {
          body.replaceChildren(el("p", "widget-note", "Add your Jellyfin server in the Jellyfin tab to see this."));
          return;
        }
        const cached = jellyfinCache.get(id);
        const items = cached && Date.now() - cached.at < JELLYFIN_CACHE_MS
          ? cached.items
          : await load(library.jf, library.userId);
        jellyfinCache.set(id, { at: cached?.items === items ? cached.at : Date.now(), items });
        if (cancelled) return;

        if (!items.length) {
          body.replaceChildren(el("p", "widget-note", "Nothing here yet."));
          return;
        }
        row.replaceChildren(...items.map((item) => VideoTileRenderer.createJellyfinSearchTile({
          id: item.id,
          title: item.name,
          thumbnailUrl: item.thumb,
          typeText: item.type,
          year: item.year,
          serverBaseUrl: library.jf.baseUrl,
        })));
        body.replaceChildren(row);
      })().catch((error) => {
        if (!cancelled) body.replaceChildren(el("p", "text-error-state", `Jellyfin unavailable (${error.message}).`));
      });

      return () => {
        cancelled = true;
      };
    },
  };
}

const VIDEO_SOURCE_LABELS = { invidious: "Invidious", tube: "Invidious", youtube: "Invidious", iptv: "TV channel", jellyfin: "Jellyfin" };

/**
 * Favorites from every source in one row: videos saved with the heart in the player, IPTV channels and radio
 * stations first (saved on this device, shown at once), then Jellyfin server favorites when a server is set up. Keeps the old "jf-favorites" id so saved layouts carry over.
 */
const favoritesWidget = {
  id: "jf-favorites",
  title: "Favorites",
  group: "interactive",
  sizes: ["l", "m"],
  defaultSize: "l",
  defaultEnabled: true,
  mount(body, ctx) {
    let cancelled = false;
    const row = el("div", "widget-row");
    const videos = ctx.storage.getVideoFavorites();
    // Direct links have no thumbnail link; the frame captured in history stands in while the entry is there.
    const history = ctx.storage.getHistory();
    const frameFor = (id) => history.find((entry) => entry.id === id)?.thumbnailDataUrl || "";
    const localTiles = [
      ...videos.map((video) => VideoTileRenderer.createFavoriteTile({
        playType: "video", key: video.id, title: video.title, logoUrl: video.thumbnailUrl || frameFor(video.id), cover: true,
        metaText: VIDEO_SOURCE_LABELS[video.sourceType] || "Video",
      })),
      ...ctx.storage.getIptvFavorites().map((channel) => VideoTileRenderer.createFavoriteTile({
        playType: "iptv", key: channel.key, title: channel.name, logoUrl: channel.logo, metaText: "TV channel",
      })),
      ...ctx.storage.getRadioFavorites().map((station) => VideoTileRenderer.createFavoriteTile({
        playType: "radio", key: station.id, title: station.name, logoUrl: station.favicon, metaText: "Radio",
      })),
    ];
    const show = (jellyfinTiles, note) => {
      const tiles = [...localTiles, ...jellyfinTiles];
      if (tiles.length) row.replaceChildren(...tiles);
      body.replaceChildren(...(tiles.length ? [row] : []), ...(note ? [note] : []));
    };

    row.addEventListener("click", (event) => {
      const tile = event.target.closest("[data-play-type]");
      if (!tile) return;
      if (tile.dataset.playType === "iptv") ctx.playIptvFavorite(tile.dataset.favoriteKey);
      else if (tile.dataset.playType === "radio") ctx.playRadioFavorite(tile.dataset.favoriteKey);
      else if (tile.dataset.playType === "video") ctx.playVideoFavorite(tile.dataset.favoriteKey);
      else ctx.playJellyfin(tile.dataset.itemId, decodeURIComponent(tile.dataset.videoTitle || ""), tile.dataset.serverBaseUrl);
    });

    show([], localTiles.length ? null : el("p", "widget-note", "Loading..."));
    (async () => {
      const library = await ctx.jellyfin.getLibraryClient();
      if (cancelled) return;
      if (!library) {
        show([], localTiles.length ? null : el("p", "widget-note", "Tap the heart in the player, on an IPTV channel or on a radio station to see it here."));
        return;
      }
      const cached = jellyfinCache.get("jf-favorites");
      const items = cached && Date.now() - cached.at < JELLYFIN_CACHE_MS
        ? cached.items
        : await library.jf.getFavoriteItems(library.userId);
      jellyfinCache.set("jf-favorites", { at: cached?.items === items ? cached.at : Date.now(), items });
      if (cancelled) return;
      // A title saved with the player heart is already in the row; its id is jellyfin-item://<item id>?server=...
      const savedIds = videos.map((video) => video.id);
      const jellyfinTiles = items.filter((item) => !savedIds.some((id) => id.startsWith(`jellyfin-item://${item.id}`))).map((item) => VideoTileRenderer.createJellyfinSearchTile({
        id: item.id,
        title: item.name,
        thumbnailUrl: item.thumb,
        typeText: item.type,
        year: item.year,
        serverBaseUrl: library.jf.baseUrl,
      }));
      show(jellyfinTiles, localTiles.length || jellyfinTiles.length ? null : el("p", "widget-note", "Nothing here yet."));
    })().catch((error) => {
      if (!cancelled) show([], el("p", "text-error-state", `Jellyfin favorites unavailable (${error.message}).`));
    });

    return () => {
      cancelled = true;
    };
  },
};

export const WIDGETS = Object.freeze([
  clockWidget,
  weatherWidget,
  weatherForecastWidget,
  speedWidget,
  gForceWidget,
  performanceWidget,
  accelWidget,
  tripWidget,
  speedChartWidget,
  altitudeWidget,
  calculatorWidget,
  todoWidget,
  jellyfinRowWidget({ id: "jf-continue", title: "Continue watching", load: (jf, userId) => jf.getResumeItems(userId) }),
  jellyfinRowWidget({ id: "jf-movies", title: "Last added movies", load: (jf, userId) => jf.getLatestItems(userId, "Movie") }),
  jellyfinRowWidget({ id: "jf-shows", title: "Last added TV episodes", load: (jf, userId) => jf.getLatestItems(userId, "Episode") }),
  favoritesWidget,
]);
