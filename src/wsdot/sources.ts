import { type LiveReading, SOURCES, type TripTimes } from '../core/models.ts';
import { fetchAlerts, USER_AGENT, type WsdotAlert, wsdotDate } from './alerts.ts';
import { CAMERAS_URL, type WsdotCamera } from './cameras.ts';

// Everything the refresh reads from WSDOT, behind one interface so tests can replace it.

export const TRAVEL_TIMES_URL = 'https://wsdot.wa.gov/Traffic/api/TravelTimes/TravelTimesREST.svc/GetTravelTimesAsJson';

/**
 * WSDOT's travel time routes through the express lanes. Each only has a time while the lanes
 * run that way, so they show which way the lanes are really open.
 */
export const LIVE_ROUTES = {
  /** "Everett-Seattle EL" and "Everett-Seattle EL HOV" */
  southbound: [39, 40],
  /** "Seattle-Everett EL" and "Seattle-Everett EL HOV" */
  northbound: [132, 131],
};

/** The same trips through the express lanes and on the regular lanes, for the page's travel times */
export const TRIP_ROUTES = {
  /** "Seattle-Everett EL" and "Seattle-Everett" */
  northbound: { express: 132, regular: 4 },
  /** "Everett-Seattle EL" and "Everett-Seattle" */
  southbound: { express: 39, regular: 1 },
};

export interface WsdotTravelTime {
  TravelTimeID: number;
  Name?: string;
  CurrentTime: number;
  AverageTime?: number;
  TimeUpdated: string;
}

export interface Wsdot {
  page(): Promise<string>;
  alerts(): Promise<WsdotAlert[]>;
  travelTimes(): Promise<WsdotTravelTime[]>;
  cameras(): Promise<WsdotCamera[]>;
}

/** The newest reading of each direction. 0 means WSDOT measured nothing. */
export function liveReading(times: WsdotTravelTime[]): LiveReading | null {
  const pick = (ids: number[]) => times.filter((t) => ids.includes(t.TravelTimeID));
  const north = pick(LIVE_ROUTES.northbound);
  const south = pick(LIVE_ROUTES.southbound);
  const all = [...north, ...south];
  if (!all.length) return null;
  const at = Math.max(...all.map((t) => wsdotDate(t.TimeUpdated) ?? 0));
  if (!at) return null;
  const minutes = (list: WsdotTravelTime[]) => {
    if (!list.length) return null;
    return Math.max(...list.map((t) => (Number.isFinite(t.CurrentTime) ? t.CurrentTime : 0)));
  };
  const time = (id: number, field: 'CurrentTime' | 'AverageTime') => {
    const v = times.find((t) => t.TravelTimeID === id)?.[field];
    return typeof v === 'number' && v > 0 ? v : null;
  };
  const trip = (r: { express: number; regular: number }): TripTimes => ({
    express: time(r.express, 'CurrentTime'),
    regular: time(r.regular, 'CurrentTime'),
    usual: time(r.regular, 'AverageTime'),
  });
  return {
    at,
    northbound: minutes(north),
    southbound: minutes(south),
    trips: { northbound: trip(TRIP_ROUTES.northbound), southbound: trip(TRIP_ROUTES.southbound) },
  };
}

export function httpWsdot(accessCode: () => Promise<string>, fetchFn: typeof fetch = fetch): Wsdot {
  return {
    async page() {
      const res = await fetchFn(SOURCES.expressLanes, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status !== 200) throw new Error(`WSDOT's page returned HTTP ${res.status}`);
      return res.text();
    },
    async alerts() {
      return fetchAlerts(await accessCode(), fetchFn);
    },
    async travelTimes() {
      const res = await fetchFn(`${TRAVEL_TIMES_URL}?AccessCode=${encodeURIComponent(await accessCode())}`, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`Travel Times returned HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error('Travel Times returned something other than a list');
      return data as WsdotTravelTime[];
    },
    async cameras() {
      const res = await fetchFn(`${CAMERAS_URL}?AccessCode=${encodeURIComponent(await accessCode())}`, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`Highway Cameras returned HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error('Highway Cameras returned something other than a list');
      return data as WsdotCamera[];
    },
  };
}
