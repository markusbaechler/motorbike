import type { RouteProfile, Waypoint } from "../types";
import { isRouteProfile, sanitizeWaypoints } from "./validate";

export interface SavedRoute {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  waypoints: Waypoint[];
}

const KEY = "motorbike.routes.v1";

// Stored data is treated as untrusted (older versions, manual edits, partial
// writes): entries that don't parse into a usable route are skipped.
export function listRoutes(): SavedRoute[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(data)) return [];
    const out: SavedRoute[] = [];
    for (const r of data) {
      if (!r || typeof r !== "object") continue;
      const o = r as Record<string, unknown>;
      const waypoints = sanitizeWaypoints(o.waypoints, "r");
      if (!waypoints || typeof o.id !== "string" || !o.id) continue;
      out.push({
        id: o.id,
        name: typeof o.name === "string" && o.name.trim() ? o.name : "Route",
        createdAt: typeof o.createdAt === "number" ? o.createdAt : 0,
        updatedAt: typeof o.updatedAt === "number" ? o.updatedAt : 0,
        waypoints,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Shown when a write fails (storage full, or blocked by the browser). */
export const STORAGE_FAILED = "Speichern fehlgeschlagen – der Speicher des Browsers ist voll oder gesperrt.";

// False when the browser refuses the write (quota exceeded, storage blocked).
function persist(routes: SavedRoute[]): boolean {
  try {
    localStorage.setItem(KEY, JSON.stringify(routes));
    return true;
  } catch {
    return false;
  }
}

/**
 * Save a tour (new, or over the one with `id`). Null when the browser refused
 * the write. `stamps` keeps the original dates of a tour carried over from
 * another address.
 */
export function saveRoute(
  name: string,
  waypoints: Waypoint[],
  id?: string,
  stamps?: { createdAt: number; updatedAt: number },
): SavedRoute | null {
  const routes = listRoutes();
  const now = Date.now();
  if (id) {
    const idx = routes.findIndex((r) => r.id === id);
    if (idx >= 0) {
      routes[idx] = { ...routes[idx], name, waypoints, updatedAt: now };
      return persist(routes) ? routes[idx] : null;
    }
  }
  const route: SavedRoute = {
    id: `r-${now}-${Math.random().toString(36).slice(2, 7)}`,
    name,
    createdAt: stamps?.createdAt || now,
    updatedAt: stamps?.updatedAt || now,
    waypoints,
  };
  routes.unshift(route);
  return persist(routes) ? route : null;
}

export function deleteRoute(id: string): boolean {
  return persist(listRoutes().filter((r) => r.id !== id));
}

export function renameRoute(id: string, name: string): boolean {
  const routes = listRoutes();
  const r = routes.find((x) => x.id === id);
  if (!r) return true;
  r.name = name;
  r.updatedAt = Date.now();
  return persist(routes);
}

// --- Auto-saved draft of the route currently being planned ---
// Protects work-in-progress against an accidental reload / app close (the live
// route otherwise only exists in memory).

export interface RouteDraft {
  waypoints: Waypoint[];
  defaultProfile: RouteProfile;
  savedAt: number;
}

const DRAFT_KEY = "motorbike.draft.v1";

export function saveDraft(waypoints: Waypoint[], defaultProfile: RouteProfile): void {
  try {
    if (waypoints.length === 0) {
      localStorage.removeItem(DRAFT_KEY);
      return;
    }
    const draft: RouteDraft = { waypoints, defaultProfile, savedAt: Date.now() };
    localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
  } catch {
    /* storage full / unavailable → ignore */
  }
}

export function loadDraft(): RouteDraft | null {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw) as Record<string, unknown> | null;
    const waypoints = sanitizeWaypoints(d?.waypoints, "d");
    if (!waypoints || waypoints.length === 0) return null;
    return {
      waypoints,
      defaultProfile: isRouteProfile(d?.defaultProfile) ? d.defaultProfile : "kurvig",
      savedAt: typeof d?.savedAt === "number" ? d.savedAt : 0,
    };
  } catch {
    return null;
  }
}

export function clearDraft(): void {
  try {
    localStorage.removeItem(DRAFT_KEY);
  } catch {
    /* storage unavailable → nothing to clear */
  }
}

// --- File export / import (device transfer & sharing) ---

export function exportRouteFile(name: string, waypoints: Waypoint[]): void {
  // "app" identifies the format; older exports say "motorbike" and still import.
  const data = { app: "pudgilly-routenplaner", version: 1, name, waypoints };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const safe = name.trim().replace(/[^\w\-]+/g, "_") || "tour";
  a.href = url;
  a.download = `${safe}.tour.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function parseRouteFile(text: string): { name: string; waypoints: Waypoint[] } {
  let d: Record<string, unknown> | null = null;
  try {
    d = JSON.parse(text) as Record<string, unknown> | null;
  } catch {
    throw new Error("Datei ist kein gültiges JSON.");
  }
  const waypoints = sanitizeWaypoints(d?.waypoints, "f");
  if (!waypoints || waypoints.length < 2) {
    throw new Error("Keine gültige Tourdatei (mindestens zwei Punkte nötig).");
  }
  return {
    name: typeof d?.name === "string" && d.name.trim() ? d.name.trim().slice(0, 80) : "Importierte Tour",
    waypoints,
  };
}

// --- Recently used places (search convenience) ---

export interface RecentPlace {
  name: string;
  lat: number;
  lng: number;
}

const RECENT_KEY = "motorbike.recent.v1";
const RECENT_MAX = 8;

export function getRecentPlaces(): RecentPlace[] {
  try {
    const data = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    if (!Array.isArray(data)) return [];
    // Untrusted like everything else in storage: a broken entry must not
    // crash the search box.
    return data.filter(
      (r): r is RecentPlace =>
        !!r &&
        typeof r === "object" &&
        typeof r.name === "string" &&
        Number.isFinite(r.lat) &&
        Number.isFinite(r.lng),
    );
  } catch {
    return [];
  }
}

export function addRecentPlace(p: RecentPlace): void {
  try {
    const list = getRecentPlaces().filter(
      (r) => r.name !== p.name || Math.abs(r.lat - p.lat) > 1e-4 || Math.abs(r.lng - p.lng) > 1e-4,
    );
    list.unshift({ name: p.name, lat: p.lat, lng: p.lng });
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_MAX)));
  } catch {
    /* ignore */
  }
}

// --- Booking / accommodation preferences (once per device) ---

export interface BookingPrefs {
  adults: number;
  children: number;
  rooms: number;
  // Legacy: older versions let the user enter an affiliate id. The club id now
  // comes from the build (see config.ts); a stored value is kept as fallback.
  affiliateId?: string;
}

const BOOKING_KEY = "motorbike.booking.v1";
const DEFAULT_PREFS: BookingPrefs = { adults: 2, children: 0, rooms: 1 };

export function getBookingPrefs(): BookingPrefs {
  try {
    return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(BOOKING_KEY) ?? "{}") };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function saveBookingPrefs(prefs: BookingPrefs): void {
  try {
    localStorage.setItem(BOOKING_KEY, JSON.stringify(prefs));
  } catch {
    /* storage full / unavailable → the choice lasts for this session only */
  }
}

