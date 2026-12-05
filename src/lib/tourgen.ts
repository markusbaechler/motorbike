import { bearing, bearingDelta, destination, haversine, type Coord } from "./geo";
import { fetchMultiPoint } from "./routing";
import { analyse, type KnownPass, type RouteAnalysis } from "./analysis";
import { DEFAULT_PASSES, type NamedPlace } from "./passes";
import { optimizeLoop, type OptResult } from "./passopt";
import { ensureEuroPasses, type KeyedPass } from "./passplanner";
import type { RouteProfile } from "../types";

// The Tour-Genius generates real round trips (start = finish) and ranks them by
// the same motorcycle attractiveness score used everywhere else.
//
// Naively forcing the route through geometric circle points creates "Sackgassen"
// (dead-end stubs): whenever a via snaps onto a no-through lane, the router
// drives in and back out the same way. To avoid that we route in TWO passes:
//   1. A rough loop through points on a circle around the start.
//   2. We then place the real via points ONTO that first route's through-roads,
//      skipping any stretch that was ridden twice, and route again.
// The second pass therefore only has to reach points that already lie on
// genuine through-roads → clean loops without out-and-back spurs.

export type TourDuration = "half" | "full";

// Coarse progress for the UI: how many routed candidates are done so far.
export interface TourProgress {
  done: number;
  total: number;
  label: string;
}
export type ProgressFn = (p: TourProgress) => void;

export interface TourStop {
  lat: number;
  lng: number;
  name?: string;
}

export interface TourCandidate {
  stops: TourStop[]; // start, vias …, back to start
  distanceKm: number;
  durationMin: number;
  roundness: number; // 0 (line) … 1 (perfect circle)
  doubled: number; // 0 (no overlap) … 1 (mostly retraced)
  passBonus: number; // count of curated passes this loop deliberately rides
  analysis: RouteAnalysis;
  // The routed line through all stops (one BRouter request). Showing the
  // candidate takes it over instead of routing it again (lib/routing primeLegs).
  feature?: GeoJSON.Feature;
}

// Target ride distance per duration (real road km on curvy roads).
const TARGET_KM: Record<TourDuration, number> = { half: 90, full: 190 };
// Realistic ride-time budget per duration. Mountain passes are slow (~35 km/h),
// so distance alone is a poor proxy: the Genius must cap saddle time too.
// TARGET_MIN is the comfortable target the ranking steers toward; MAX_MIN is the
// hard ceiling a tour may reach: a half day may take up to 4 h, a full day 8 h.
const TARGET_MIN: Record<TourDuration, number> = { half: 180, full: 360 };
const MAX_MIN: Record<TourDuration, number> = { half: 240, full: 480 };
// Hard upper distance bound (× target); kept generous so the ride-time ceiling
// (MAX_MIN) is the binding constraint, not distance. Lower bound stays soft.
const MAX_KM_FACTOR = 1.7;

// Roads are a bit longer than the straight circle through the via-points.
const DETOUR = 1.3;
// Spacing between adjacent ring points on the first (rough) pass.
const POINT_SPACING_M = 13000;
// Rotate the loop around the start by these bearings. Combined with several
// reach radii below, this gives a good spread of candidate loops.
const BEARINGS = [0, 72, 144, 216, 288];
// Reach factors on the base radius: a tight valley loop plus wider loops that
// get out to the good mountain / pass roads further from the start.
const RADIUS_FACTORS = [0.95, 1.25, 1.6];
// Resampling step when analysing route geometry.
const STEP_M = 120;
// Grid cell for detecting retraced road.
const CELL_M = 170;

// --- Pass-loop generation (preferred over geometric rings) ---
// The Genius anchors on famous nearby passes and lets the router-scored
// optimiser (passopt.optimizeLoop) build clean multi-pass loops over the real
// through-passes on the way (e.g. Susten–Grimsel–Furka–Gotthard from Wassen).
// That produces genuine loops with far fewer there-and-back stubs than forcing
// the route through points on a geometric circle. Rings remain a fallback for
// starts with no famous passes nearby.
const SEED_COUNT = 5; // how many anchor passes to seed loops from
const SEED_BEARING_SEP = 38; // min bearing gap between seeds (°) → spread of loops
const MAX_ADDS: Record<TourDuration, number> = { half: 2, full: 6 };
const CORRIDOR_KM: Record<TourDuration, number> = { half: 20, full: 32 };

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function targetKm(duration: TourDuration): number {
  return TARGET_KM[duration];
}

export function targetMin(duration: TourDuration): number {
  return TARGET_MIN[duration];
}

interface Sample {
  lng: number;
  lat: number;
  cell: string;
}

// Resample a route LineString roughly every STEP_M metres.
function resample(feature: GeoJSON.Feature): Sample[] {
  const g = feature.geometry;
  if (g.type !== "LineString" || g.coordinates.length < 2) return [];
  const c = g.coordinates;
  const lat0 = (c[0][1] * Math.PI) / 180;
  const kx = Math.cos(lat0) * 111320;
  const ky = 110540;
  const cellOf = (lng: number, lat: number) =>
    `${Math.round((lng * kx) / CELL_M)},${Math.round((lat * ky) / CELL_M)}`;

  const out: Sample[] = [{ lng: c[0][0], lat: c[0][1], cell: cellOf(c[0][0], c[0][1]) }];
  let acc = 0;
  for (let i = 1; i < c.length; i++) {
    const dx = (c[i][0] - c[i - 1][0]) * kx;
    const dy = (c[i][1] - c[i - 1][1]) * ky;
    const seg = Math.hypot(dx, dy);
    if (seg === 0) continue;
    acc += seg;
    while (acc >= STEP_M) {
      acc -= STEP_M;
      const t = 1 - acc / seg;
      const lng = c[i - 1][0] + (c[i][0] - c[i - 1][0]) * t;
      const lat = c[i - 1][1] + (c[i][1] - c[i - 1][1]) * t;
      out.push({ lng, lat, cell: cellOf(lng, lat) });
    }
  }
  return out;
}

// Fraction of the route that re-enters a grid cell it had already left
// (≈ retraced road / dead-end stubs).
function doubledOf(samples: Sample[]): number {
  if (samples.length === 0) return 1;
  const seen = new Set<string>();
  const recent: string[] = [];
  let revisit = 0;
  for (const s of samples) {
    if (seen.has(s.cell) && !recent.includes(s.cell)) revisit++;
    seen.add(s.cell);
    recent.push(s.cell);
    if (recent.length > 6) recent.shift();
  }
  return revisit / samples.length;
}

// Isoperimetric quotient (1 = circle, 0 = line) from the raw geometry.
function roundnessOf(feature: GeoJSON.Feature, perimM: number): number {
  const g = feature.geometry;
  if (g.type !== "LineString" || g.coordinates.length < 4 || perimM <= 0) return 0;
  const c = g.coordinates;
  const lat0 = (c[0][1] * Math.PI) / 180;
  const kx = Math.cos(lat0) * 111320;
  const ky = 110540;
  let twice = 0;
  for (let i = 0; i < c.length - 1; i++) {
    twice += c[i][0] * kx * (c[i + 1][1] * ky) - c[i + 1][0] * kx * (c[i][1] * ky);
  }
  const area = Math.abs(twice) / 2;
  return clamp((4 * Math.PI * area) / (perimM * perimM), 0, 1);
}

// Pick `k` via points spread evenly along the route, but only from stretches
// that were ridden exactly once (through-roads). Stub stretches are skipped.
function cleanVias(samples: Sample[], k: number): TourStop[] {
  const n = samples.length;
  if (n < k + 2) return [];
  const counts = new Map<string, number>();
  for (const s of samples) counts.set(s.cell, (counts.get(s.cell) ?? 0) + 1);
  const clean = (i: number) => (counts.get(samples[i].cell) ?? 0) <= 1;

  const vias: TourStop[] = [];
  for (let j = 1; j <= k; j++) {
    const target = Math.round((j * n) / (k + 1));
    let best = -1;
    for (let d = 0; d < Math.floor(n / (k + 1)); d++) {
      if (target - d > 0 && clean(target - d)) { best = target - d; break; }
      if (target + d < n && clean(target + d)) { best = target + d; break; }
    }
    if (best < 0) continue;
    const s = samples[best];
    const prev = vias[vias.length - 1];
    // Skip if essentially the same spot as the previous via.
    if (prev && Math.abs(prev.lat - s.lat) < 0.004 && Math.abs(prev.lng - s.lng) < 0.006) {
      continue;
    }
    vias.push({ lng: s.lng, lat: s.lat });
  }
  return vias;
}

// Route a fixed set of stops once and turn it into a scored candidate.
// (findTours has its own inline equivalents tuned for the loop optimiser; this
// shared helper is used by the point-to-point generator below.)
async function routeCandidate(
  stops: TourStop[],
  profile: RouteProfile,
  passBonus: number,
  signal?: AbortSignal,
): Promise<TourCandidate> {
  const r = await fetchMultiPoint(stops, profile, signal);
  const s = resample(r.feature);
  return {
    stops,
    distanceKm: r.distanceKm,
    durationMin: r.durationMin,
    roundness: roundnessOf(r.feature, r.distanceKm * 1000),
    doubled: doubledOf(s),
    passBonus,
    analysis: analyse([r.feature], knownPasses),
    feature: r.feature,
  };
}

// Rider-attractiveness score: lots of climbing, passes, curves and small
// back-roads, inside a realistic time budget, with big roads / overshoot
// punished. Mirrors the round-trip ranking so both modes feel consistent.
function funScore(c: TourCandidate, target: number, tMin: number): number {
  const s = c.analysis.scores;
  const rk = c.analysis.roadKm;
  const share = (km: number) => (c.distanceKm > 0 ? km / c.distanceKm : 0);
  const ascentPerKm = c.distanceKm > 0 ? c.analysis.ascentM / c.distanceKm : 0;
  const bigShare = share(rk.haupt + rk.schnell + rk.autobahn);
  const smallShare = share(rk.neben);
  const overKm = Math.max(0, c.distanceKm - target) / target;
  const underKm = Math.max(0, target - c.distanceKm) / target;
  const overMin = Math.max(0, c.durationMin - tMin) / tMin;
  return (
    s.curves * 0.95 +
    s.mountains * 1.4 +
    Math.min(c.analysis.passes, 8) * 0.9 +
    Math.min(ascentPerKm, 18) * 0.18 +
    smallShare * 6 +
    c.passBonus * 2.5 -
    bigShare * 14 -
    c.doubled * 10 -
    overKm * 9 -
    underKm * 3 -
    overMin * 6
  );
}

// Report each settled job (fulfilled or rejected) to the progress callback.
function withProgress<T>(jobs: Promise<T>[], label: string, onProgress?: ProgressFn): Promise<T>[] {
  if (!onProgress) return jobs;
  let done = 0;
  onProgress({ done, total: jobs.length, label });
  return jobs.map((j) => j.finally(() => onProgress({ done: ++done, total: jobs.length, label })));
}

// De-duplicate near-identical candidates (same length & climb) so the variants
// the rider browses are genuinely different routes. Returns up to 6.
function dedupe(pool: TourCandidate[]): TourCandidate[] {
  const variants: TourCandidate[] = [];
  for (const c of pool) {
    const dup = variants.some(
      (v) =>
        Math.abs(v.distanceKm - c.distanceKm) < 3 &&
        Math.abs(v.analysis.ascentM - c.analysis.ascentM) < 150,
    );
    if (!dup) variants.push(c);
    if (variants.length >= 6) break;
  }
  return variants.length > 0 ? variants : pool.slice(0, 6);
}

// Named passes for the candidates' analysis (same list as Tour-Details), so
// the Genius counts real passes, not every hill. Loaded once per search;
// without it (offline) the analysis falls back to the elevation estimate.
let knownPasses: KnownPass[] | undefined;
async function loadKnownPasses(): Promise<void> {
  try {
    knownPasses = await ensureEuroPasses();
  } catch {
    knownPasses = undefined;
  }
}

/**
 * The router's own failure among rejected candidates (throttled, down, no
 * connection). When no candidate came back at all, this is the honest
 * message, not "no tour found – try another start".
 */
function serviceFailure(settled: PromiseSettledResult<unknown>[]): Error | undefined {
  for (const s of settled) {
    if (s.status !== "rejected" || !(s.reason instanceof Error)) continue;
    // fetch() rejects with a TypeError when there is no connection.
    if (s.reason instanceof TypeError) {
      return new Error("Routing-Dienst nicht erreichbar – besteht eine Internetverbindung?");
    }
    if (/ausgelastet|antwortet nicht/.test(s.reason.message)) return s.reason;
  }
  return undefined;
}

export async function findTours(
  start: { lat: number; lng: number; name?: string },
  duration: TourDuration,
  profile: RouteProfile,
  signal?: AbortSignal,
  onProgress?: ProgressFn,
): Promise<TourCandidate[]> {
  // Why the router refused, if it did (see serviceFailure).
  let failure: Error | undefined;
  await loadKnownPasses();
  const target = TARGET_KM[duration];
  const baseRadiusM = ((target / DETOUR) * 1000) / (2 * Math.PI);
  const origin: Coord = [start.lng, start.lat];
  const startCoord: Coord = [start.lng, start.lat];
  const startStop: TourStop = { lat: start.lat, lng: start.lng, name: start.name };

  // Realistic day-tour ceilings (used both to fall back and to filter/rank).
  const tMin = TARGET_MIN[duration];
  const maxMin = MAX_MIN[duration];
  const maxKm = target * MAX_KM_FACTOR;
  const fitsDay = (c: TourCandidate) => c.durationMin <= maxMin && c.distanceKm <= maxKm;

  const ringFor = (radiusM: number) =>
    clamp(
      Math.round(Math.PI / Math.asin(clamp(POINT_SPACING_M / (2 * radiusM), 0.05, 0.99))),
      5,
      10,
    );

  const build = async (deg: number, radiusM: number): Promise<TourCandidate> => {
    const ring = ringFor(radiusM);
    // Pass 1 – rough loop through circle points.
    const center = destination(origin, deg, radiusM);
    const startAngle = (deg + 180) % 360;
    const rough: TourStop[] = [startStop];
    for (let i = 1; i < ring; i++) {
      const ang = (startAngle + (i * 360) / ring) % 360;
      const p = destination(center, ang, radiusM);
      rough.push({ lng: p[0], lat: p[1] });
    }
    rough.push(startStop);
    const r1 = await fetchMultiPoint(rough, profile, signal);
    const s1 = resample(r1.feature);
    const cand1: TourCandidate = {
      stops: rough,
      distanceKm: r1.distanceKm,
      durationMin: r1.durationMin,
      roundness: roundnessOf(r1.feature, r1.distanceKm * 1000),
      doubled: doubledOf(s1),
      passBonus: 0,
      analysis: analyse([r1.feature], knownPasses),
      feature: r1.feature,
    };

    // Pass 2 – only worth a second request when pass 1 retraces noticeably:
    // place vias onto pass 1's through-roads (skipping stubs) and re-route.
    const vias = cleanVias(s1, ring - 1);
    if (cand1.doubled <= 0.15 || vias.length < 3) return cand1;
    const refined: TourStop[] = [startStop, ...vias, startStop];
    try {
      const r2 = await fetchMultiPoint(refined, profile, signal);
      const s2 = resample(r2.feature);
      const cand2: TourCandidate = {
        stops: refined,
        distanceKm: r2.distanceKm,
        durationMin: r2.durationMin,
        roundness: roundnessOf(r2.feature, r2.distanceKm * 1000),
        doubled: doubledOf(s2),
        passBonus: 0,
        analysis: analyse([r2.feature], knownPasses),
        feature: r2.feature,
      };
      // Keep pass 2 unless it actually got worse (more retracing).
      return cand2.doubled <= cand1.doubled + 0.02 ? cand2 : cand1;
    } catch {
      return cand1;
    }
  };

  // Route a fixed set of stops once (no refinement) — used for the curated
  // pass loops, whose waypoints already sit on great roads.
  const buildStops = async (stops: TourStop[], passBonus: number): Promise<TourCandidate> => {
    const r = await fetchMultiPoint(stops, profile, signal);
    const s = resample(r.feature);
    return {
      stops,
      distanceKm: r.distanceKm,
      durationMin: r.durationMin,
      roundness: roundnessOf(r.feature, r.distanceKm * 1000),
      doubled: doubledOf(s),
      passBonus,
      analysis: analyse([r.feature], knownPasses),
      feature: r.feature,
    };
  };

  // ---- PRIMARY: router-optimised pass loops ----
  // Anchor on famous passes within reach (spread across bearings) and let the
  // optimiser build a clean multi-pass loop over the real through-passes around
  // each anchor. Every candidate is judged by the real router, so the result is
  // a genuine loop (e.g. Susten–Grimsel–Furka–Gotthard) instead of an
  // out-and-back down the main valley.
  const buildPassLoops = async (): Promise<TourCandidate[]> => {
    let region: KeyedPass[] = [];
    try {
      region = (await ensureEuroPasses()).filter(
        (p) => p.surface === "asphalt" && p.kind === "pass",
      );
    } catch {
      return []; // no pass data available → caller falls back to rings
    }
    if (region.length === 0) return [];

    // Nearest region pass to a curated anchor → gives the famous pass a real
    // key (so the optimiser won't add it again) while keeping its name.
    const asKeyed = (p: NamedPlace): KeyedPass => {
      let best: KeyedPass | null = null;
      let bd = Infinity;
      for (const e of region) {
        const d = haversine([p.lng, p.lat], [e.lng, e.lat]);
        if (d < bd) { bd = d; best = e; }
      }
      return best && bd < 4000
        ? { ...best, name: p.name }
        : { name: p.name, lat: p.lat, lng: p.lng, surface: "asphalt", height: 0, kind: "pass", key: `${p.lat},${p.lng}` };
    };

    const seedsAll = DEFAULT_PASSES.map((p) => ({
      p,
      d: haversine(startCoord, [p.lng, p.lat]) / 1000,
      b: bearing(startCoord, [p.lng, p.lat]),
    }))
      .filter((x) => x.d >= target * 0.1 && x.d <= target * 0.45)
      .sort((a, b) => a.d - b.d);
    const seeds: typeof seedsAll = [];
    for (const s of seedsAll) {
      if (seeds.length >= SEED_COUNT) break;
      if (seeds.some((q) => bearingDelta(q.b, s.b) < SEED_BEARING_SEP)) continue;
      seeds.push(s);
    }

    const toCand = (r: OptResult): TourCandidate => ({
      stops: r.stops.map((s) => ({ lat: s.lat, lng: s.lng, name: s.name })),
      distanceKm: r.distanceKm,
      durationMin: r.durationMin,
      roundness: roundnessOf(r.feature, r.distanceKm * 1000),
      doubled: r.doubled,
      passBonus: r.passCount,
      analysis: analyse([r.feature], knownPasses),
      feature: r.feature,
    });

    let done = 0;
    const label = "Pass-Schlaufen";
    onProgress?.({ done, total: seeds.length, label });
    const settled = await Promise.allSettled(
      seeds.map((s) =>
        optimizeLoop({
          start,
          end: null,
          marked: [asKeyed(s.p)],
          region,
          profile,
          signal,
          maxAdds: MAX_ADDS[duration],
          corridorKm: CORRIDOR_KM[duration],
          trialsPerRound: 3,
          maxPool: 12,
        })
          .then(toCand)
          .finally(() => onProgress?.({ done: ++done, total: seeds.length, label })),
      ),
    );
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    failure ??= serviceFailure(settled);
    return settled
      .filter((x): x is PromiseFulfilledResult<TourCandidate> => x.status === "fulfilled")
      .map((x) => x.value);
  };

  // ---- FALLBACK: geometric rings + simple curated pairs ----
  // For starts with no famous passes nearby (or if the pass data can't load).
  const buildRings = async (): Promise<TourCandidate[]> => {
    const named = (p: NamedPlace): TourStop => ({ name: p.name, lat: p.lat, lng: p.lng });
    const jobs: Promise<TourCandidate>[] = [];
    for (const rf of RADIUS_FACTORS) {
      for (const deg of BEARINGS) jobs.push(build(deg, baseRadiusM * rf));
    }
    const inRange = DEFAULT_PASSES.map((p) => ({
      p,
      d: haversine(startCoord, [p.lng, p.lat]) / 1000,
      b: bearing(startCoord, [p.lng, p.lat]),
    }))
      .filter((x) => x.d >= target * 0.06 && x.d <= target * 0.5)
      .sort((a, b) => a.d - b.d)
      .slice(0, 9);
    const passSets: { stops: TourStop[]; passes: number }[] = [];
    for (let i = 0; i < inRange.length && passSets.length < 9; i++) {
      for (let j = i + 1; j < inRange.length && passSets.length < 9; j++) {
        if (bearingDelta(inRange[i].b, inRange[j].b) < 55) continue;
        passSets.push({
          stops: [startStop, named(inRange[i].p), named(inRange[j].p), startStop],
          passes: 2,
        });
      }
    }
    for (const x of inRange.slice(0, 4)) {
      const opp = destination(startCoord, (x.b + 180) % 360, x.d * 1000);
      passSets.push({
        stops: [startStop, named(x.p), { lng: opp[0], lat: opp[1] }, startStop],
        passes: 1,
      });
    }
    for (const ps of passSets) jobs.push(buildStops(ps.stops, ps.passes));
    const settled = await Promise.allSettled(withProgress(jobs, "Varianten", onProgress));
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    failure ??= serviceFailure(settled);
    return settled
      .filter((s): s is PromiseFulfilledResult<TourCandidate> => s.status === "fulfilled")
      .map((s) => s.value);
  };

  let ok = await buildPassLoops();
  // Fall back to the geometric approach only when the optimiser couldn't find
  // enough clean, day-sized loops.
  if (ok.filter((c) => c.doubled <= 0.22 && fitsDay(c)).length < 3) {
    ok = ok.concat(await buildRings());
  }

  if (ok.length === 0) {
    if (failure) throw failure;
    throw new Error("Keine Tour gefunden. Anderen Start oder eine andere Dauer versuchen.");
  }

  // Soft lower bound too: don't offer a tiny lap when a half/full day was asked.
  const inBand = (c: TourCandidate) => c.distanceKm >= target * 0.6 && fitsDay(c);

  // What riders actually want: lots of climbing, passes, curves and small
  // back-roads — but inside a realistic time budget, and as a genuine loop
  // rather than a there-and-back down a main valley. Spurs, big roads and
  // overshooting the requested length/time are all punished hard.
  const ascentPerKm = (c: TourCandidate) =>
    c.distanceKm > 0 ? c.analysis.ascentM / c.distanceKm : 0;
  const share = (km: number, c: TourCandidate) =>
    c.distanceKm > 0 ? km / c.distanceKm : 0;
  const fun = (c: TourCandidate) => {
    const s = c.analysis.scores;
    const rk = c.analysis.roadKm;
    // Big roads the rider does NOT want: Hauptstrassen + Schnellstrassen + Autobahn.
    const bigShare = share(rk.haupt + rk.schnell + rk.autobahn, c);
    const smallShare = share(rk.neben, c); // little Landstrassen
    // Overshooting the requested size is punished much harder than undershooting
    // (a slightly short loop is fine, a double-length marathon is not), and saddle
    // time over the day budget is penalised on top.
    const overKm = Math.max(0, c.distanceKm - target) / target;
    const underKm = Math.max(0, target - c.distanceKm) / target;
    const overMin = Math.max(0, c.durationMin - tMin) / tMin;
    return (
      s.curves * 0.95 + // twisty
      s.mountains * 1.4 + // altitude + passes + climb
      Math.min(c.analysis.passes, 8) * 0.9 + // explicit pass bonus
      Math.min(ascentPerKm(c), 18) * 0.18 + // climbing density (hm/km)
      smallShare * 6 + // reward small Landstrassen
      c.passBonus * 2.5 - // deliberately rides a famous curated pass/road
      bigShare * 14 - // strongly punish Haupt-/Schnellstr./Autobahn (valley slogs)
      c.doubled * 10 - // dead-end / there-and-back stubs
      overKm * 9 - // too long for the requested duration
      underKm * 3 - // a bit short
      overMin * 6 // over the realistic ride-time budget
    );
  };

  // Drop the clearly broken ones (heavy spurs) and anything that can't fit the
  // day, but always keep enough to browse so the rider never gets just "1 / 1".
  // The time/distance ceiling (fitsDay) is enforced in EVERY fallback so an
  // over-long monster can never slip through when few clean loops are found.
  let pool = ok.filter((c) => c.doubled <= 0.22 && inBand(c));
  if (pool.length < 3) pool = ok.filter((c) => c.doubled <= 0.32 && fitsDay(c));
  if (pool.length === 0) pool = ok.filter(fitsDay);
  if (pool.length === 0) pool = ok;

  pool.sort((a, b) => fun(b) - fun(a));
  return dedupe(pool);
}

// Point-to-point variant: scenic routes from `start` to a different `dest`
// (not a loop). We generate a spread of detours — perpendicular offsets off the
// direct line plus curated passes that lie within the corridor — and rank them
// with the same rider-attractiveness score as the round trips.
export async function findToursToDest(
  start: { lat: number; lng: number; name?: string },
  dest: { lat: number; lng: number; name?: string },
  duration: TourDuration,
  profile: RouteProfile,
  signal?: AbortSignal,
  onProgress?: ProgressFn,
): Promise<TourCandidate[]> {
  // Why the router refused, if it did (see serviceFailure).
  let failure: Error | undefined;
  await loadKnownPasses();
  const a: Coord = [start.lng, start.lat];
  const b: Coord = [dest.lng, dest.lat];
  const startStop: TourStop = { lat: start.lat, lng: start.lng, name: start.name };
  const destStop: TourStop = { lat: dest.lat, lng: dest.lng, name: dest.name };
  const directKm = haversine(a, b) / 1000;
  const dir = bearing(a, b);
  // A detour can't be shorter than the direct line; aim a bit beyond it, but at
  // least the chosen day length so ½-Tag/1-Tag still scale the scenic detour.
  const target = Math.max(TARGET_KM[duration], directKm * 1.15);
  const tMin = TARGET_MIN[duration];
  const maxMin = MAX_MIN[duration];
  const offScale = directKm * 1000;

  const jobs: Promise<TourCandidate>[] = [];
  // The plain direct route as a baseline.
  jobs.push(routeCandidate([startStop, destStop], profile, 0, signal));

  // Single perpendicular detour: push a via off the direct line at a few points
  // along it, on either side, by a few offsets.
  const ALONG = [0.35, 0.5, 0.65];
  const OFF = [0.18, 0.32, 0.5];
  const SIDE = [90, -90];
  for (const along of ALONG) {
    const base = destination(a, dir, offScale * along);
    for (const off of OFF) {
      for (const side of SIDE) {
        const v = destination(base, (dir + side + 360) % 360, offScale * off);
        jobs.push(routeCandidate([startStop, { lng: v[0], lat: v[1] }, destStop], profile, 0, signal));
      }
    }
  }
  // Two-via S-detours on the same side for longer, more deliberate swings.
  for (const off of [0.22, 0.4]) {
    for (const side of SIDE) {
      const p1 = destination(destination(a, dir, offScale * 0.33), (dir + side + 360) % 360, offScale * off);
      const p2 = destination(destination(a, dir, offScale * 0.66), (dir + side + 360) % 360, offScale * off);
      jobs.push(
        routeCandidate(
          [startStop, { lng: p1[0], lat: p1[1] }, { lng: p2[0], lat: p2[1] }, destStop],
          profile,
          0,
          signal,
        ),
      );
    }
  }

  // --- Curated passes inside the start→dest corridor ---
  const lat0 = (start.lat * Math.PI) / 180;
  const kx = Math.cos(lat0) * 111320;
  const ky = 110540;
  const ax = a[0] * kx, ay = a[1] * ky;
  const bx = b[0] * kx, by = b[1] * ky;
  const dxL = bx - ax, dyL = by - ay;
  const len2 = dxL * dxL + dyL * dyL || 1;
  const corridor = DEFAULT_PASSES.map((p) => {
    const px = p.lng * kx, py = p.lat * ky;
    const t = ((px - ax) * dxL + (py - ay) * dyL) / len2; // 0..1 along the line
    const perp = Math.hypot(px - (ax + t * dxL), py - (ay + t * dyL)) / 1000; // km off
    return { p, t, perp };
  })
    .filter((x) => x.t > 0.08 && x.t < 0.92 && x.perp <= Math.max(20, directKm * 0.45))
    .sort((u, v) => u.perp - v.perp)
    .slice(0, 8);

  const named = (p: NamedPlace): TourStop => ({ name: p.name, lat: p.lat, lng: p.lng });
  for (const x of corridor) {
    jobs.push(routeCandidate([startStop, named(x.p), destStop], profile, 1, signal));
  }
  // Pairs of corridor passes, visited in order along the line.
  const byT = [...corridor].sort((u, v) => u.t - v.t);
  for (let i = 0; i < byT.length; i++) {
    for (let j = i + 1; j < byT.length; j++) {
      if (byT[j].t - byT[i].t < 0.2) continue;
      jobs.push(
        routeCandidate([startStop, named(byT[i].p), named(byT[j].p), destStop], profile, 2, signal),
      );
    }
  }

  const settled = await Promise.allSettled(withProgress(jobs, "Varianten", onProgress));
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  failure ??= serviceFailure(settled);
  const ok = settled
    .filter((s): s is PromiseFulfilledResult<TourCandidate> => s.status === "fulfilled")
    .map((s) => s.value);
  if (ok.length === 0) {
    if (failure) throw failure;
    throw new Error("Keine Strecke gefunden. Anderen Start/Zielort oder eine andere Dauer versuchen.");
  }

  // Keep routes from roughly direct up to a generous detour, within the day's
  // ride-time ceiling so a scenic detour never balloons past the budget.
  const maxKm = Math.max(target, directKm) * 1.8;
  const fits = (c: TourCandidate) =>
    c.distanceKm >= directKm * 0.9 && c.distanceKm <= maxKm && c.durationMin <= maxMin;
  let pool = ok.filter((c) => c.doubled <= 0.18 && fits(c));
  if (pool.length < 3) pool = ok.filter((c) => c.doubled <= 0.3 && c.durationMin <= maxMin);
  if (pool.length === 0) pool = ok;

  pool.sort((u, v) => funScore(v, target, tMin) - funScore(u, target, tMin));
  return dedupe(pool);
}
