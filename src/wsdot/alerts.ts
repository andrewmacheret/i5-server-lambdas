import { createHash } from 'node:crypto';

// WSDOT's Highway Alerts API. Express lane notices often show up here before (or instead of)
// the express lanes page, so each one goes through the same LLM reading as a page version.

/** Sent with every request to WSDOT, so they can see who's asking */
export const USER_AGENT = 'I5Express/1.0 (+https://andrewmacheret.com/projects/i5/)';

export const ALERTS_URL = 'https://wsdot.wa.gov/Traffic/api/HighwayAlerts/HighwayAlertsREST.svc/GetAlertsAsJson';

export interface WsdotRoadwayLocation {
  Description: string | null;
  Direction: string | null;
  Latitude: number;
  Longitude: number;
  MilePost: number;
  RoadName: string | null;
}

export interface WsdotAlert {
  AlertID: number;
  County?: string | null;
  EventCategory: string | null;
  EventStatus?: string | null;
  HeadlineDescription: string | null;
  ExtendedDescription: string | null;
  /** "/Date(1795644900000-0800)/" */
  StartTime: string | null;
  EndTime: string | null;
  LastUpdatedTime?: string | null;
  Priority: string | null;
  Region?: string | null;
  StartRoadwayLocation?: WsdotRoadwayLocation | null;
  EndRoadwayLocation?: WsdotRoadwayLocation | null;
}

/** WSDOT's "/Date(ms-0800)/" dates. The ms part is already UTC. */
export function wsdotDate(s: string | null | undefined): number | null {
  const m = /\/Date\((-?\d+)([+-]\d{4})?\)\//.exec(s ?? '');
  return m ? Number(m[1]) : null;
}

export const isExpressLaneAlert = (a: WsdotAlert) =>
  /express\s+lanes?|reversible/i.test(`${a.HeadlineDescription ?? ''}\n${a.ExtendedDescription ?? ''}`);

/** The alert as lines of text for the LLM, one paragraph per line */
export function alertText(a: WsdotAlert): string {
  return [a.HeadlineDescription, a.ExtendedDescription]
    .flatMap((part) => (part ?? '').split(/\r?\n/))
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/** WSDOT often pushes back an alert's end time without changing it, so the hash leaves the times out */
export function alertHash(a: WsdotAlert): string {
  return createHash('sha256')
    .update(`${a.AlertID}\n${a.EventCategory ?? ''}\n${alertText(a)}`)
    .digest('hex')
    .slice(0, 16);
}

export const alertLink = (id: number) => `https://wsdot.com/travel/real-time/map/?featureid=${id}&featuretype=alert`;

export async function fetchAlerts(accessCode: string, fetchFn: typeof fetch = fetch): Promise<WsdotAlert[]> {
  const res = await fetchFn(`${ALERTS_URL}?AccessCode=${encodeURIComponent(accessCode)}`, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Highway Alerts returned HTTP ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data)) throw new Error('Highway Alerts returned something other than a list');
  return data as WsdotAlert[];
}
