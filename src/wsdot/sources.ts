import { type LiveReading, SOURCES } from '../core/models.ts';
import { fetchAlerts, USER_AGENT, type WsdotAlert, wsdotDate } from './alerts.ts';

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
  return { at, northbound: minutes(north), southbound: minutes(south) };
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
  };
}
