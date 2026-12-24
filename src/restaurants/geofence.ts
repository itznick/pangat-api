// ─────────────────────────────────────────────────────────────────────────────
// src/restaurants/geofence.ts
//
// "Only accept orders at the restaurant": a photographed or shared QR code must not let someone order from another place.
// The guest's browser sends its position with the order and the SERVER decides here. Pure functions, no I/O.
//
// Limits, stated plainly: a browser reports its own position, so a determined person with a location-faking tool can still lie.
// This stops the ordinary prank (a photo of the QR code, ordered from home), not a specialist.
//
// Privacy: the position is used for this one decision. It is never stored, logged or sent to the outlet.
// ─────────────────────────────────────────────────────────────────────────────

export interface OutletGeofence {
  enabled: boolean;
  /** The outlet's own point; null until the owner sets it. Never sent to guests. */
  latitude: number | null;
  longitude: number | null;
  radiusMeters: number;
  /** Takeaway is checked too, or a prankster would only have to pick "Takeaway". The owner can open it for ordering ahead. */
  includeTakeaway: boolean;
}

export interface GeoPoint {
  latitude: number;
  longitude: number;
}

export interface GuestLocation extends GeoPoint {
  /** Radius of the 68% confidence circle, as browsers report it */
  accuracyMeters: number;
}

export type GeofenceCode = 'LOCATION_REQUIRED' | 'LOCATION_INACCURATE' | 'OUTSIDE_ORDERING_AREA';
export type GeofenceDecision = { ok: true } | { ok: false; code: GeofenceCode; message: string };

export const GEOFENCE_RADIUS = { min: 30, max: 2000, default: 100 } as const;

/** Phones indoors are commonly 20 to 80 m off. The reported error counts in the guest's favour, but never by more than this. */
const MAX_TOLERANCE_METERS = 100;
/** Vaguer than this (a cell tower, or "Precise Location" switched off) says which part of town, not which restaurant. */
const MAX_USABLE_ACCURACY_METERS = 500;

export const DEFAULT_GEOFENCE: OutletGeofence = {
  enabled: false,
  latitude: null,
  longitude: null,
  radiusMeters: GEOFENCE_RADIUS.default,
  includeTakeaway: true,
};

export function resolveGeofence(raw?: Partial<OutletGeofence> | null): OutletGeofence {
  return { ...DEFAULT_GEOFENCE, ...(raw ?? {}) };
}

/** 0,0 is a point in the Atlantic: it only ever appears when a position was never really read. */
const hasPoint = (g: OutletGeofence): g is OutletGeofence & GeoPoint =>
  Number.isFinite(g.latitude) && Number.isFinite(g.longitude) && !(g.latitude === 0 && g.longitude === 0);

/** Why these rules cannot be saved, or null when they are usable. */
export function geofenceProblem(g: OutletGeofence): string | null {
  if (g.enabled && !hasPoint(g)) return 'Set the location of your restaurant before you limit ordering to guests who are there.';
  return null;
}

/** What a guest's screen needs: whether to ask for a position, never where the outlet's point is. */
export function publicGeofence(g: OutletGeofence) {
  return { enabled: g.enabled, radiusMeters: g.radiusMeters, includeTakeaway: g.includeTakeaway };
}

/** Great-circle distance (haversine): well under a metre of error at these ranges. */
export function distanceMeters(a: GeoPoint, b: GeoPoint): number {
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLng = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Deliberately rounded: enough for a genuine guest to understand the answer, no use for pinpointing. */
function roughly(meters: number): string {
  if (meters < 1000) return `${Math.max(50, Math.round(meters / 50) * 50)} m`;
  const km = meters / 1000;
  return `${km < 10 ? Math.round(km * 10) / 10 : Math.round(km)} km`;
}

/** May this order be placed from where the guest is? Delivery is ordered from elsewhere by nature, so it is never checked. */
export function checkGeofence(g: OutletGeofence, orderType: string, at?: GuestLocation | null): GeofenceDecision {
  if (!g.enabled || !hasPoint(g) || orderType === 'DELIVERY' || (orderType === 'TAKEAWAY' && !g.includeTakeaway)) return { ok: true };

  if (!at || ![at.latitude, at.longitude, at.accuracyMeters].every(Number.isFinite)) {
    return { ok: false, code: 'LOCATION_REQUIRED', message: 'This restaurant only takes orders from guests who are there. Please allow location access and try again, or ask a staff member to take your order.' };
  }

  const distance = distanceMeters(g, at);
  const accuracy = Math.max(0, at.accuracyMeters);
  if (accuracy <= MAX_USABLE_ACCURACY_METERS && distance <= g.radiusMeters + Math.min(accuracy, MAX_TOLERANCE_METERS)) return { ok: true };

  // Could still be here, but the position is too vague to say so
  if (distance <= g.radiusMeters + accuracy) {
    return { ok: false, code: 'LOCATION_INACCURATE', message: 'Your phone could not tell exactly where you are. Turn on precise location (GPS), move nearer a window or door and try again, or ask a staff member to take your order.' };
  }
  return { ok: false, code: 'OUTSIDE_ORDERING_AREA', message: `You seem to be about ${roughly(distance)} away. Orders here can only be placed at the restaurant. If you are at the restaurant, please ask a staff member to take your order.` };
}
