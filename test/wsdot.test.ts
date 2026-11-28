import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { SOURCES } from '../src/core/models.ts';
import { alertHash, alertLink, alertText, isExpressLaneAlert, USER_AGENT, type WsdotAlert, wsdotDate } from '../src/wsdot/alerts.ts';
import { CORRIDOR, corridorCameras, type WsdotCamera } from '../src/wsdot/cameras.ts';
import { httpWsdot, liveReading, type WsdotTravelTime } from '../src/wsdot/sources.ts';

/** Every alert WSDOT had up on Nov. 27, 2026, from the Highway Alerts API */
const FEED: WsdotAlert[] = JSON.parse(gunzipSync(readFileSync(new URL('./feeds/alerts-20261127230000.json.gz', import.meta.url))).toString('utf8'));

describe('WSDOT dates', () => {
  it('read the milliseconds, which are already UTC', () => {
    expect(wsdotDate('/Date(1795828500000-0800)/')).toBe(1795828500000);
    expect(wsdotDate('/Date(1795828500000)/')).toBe(1795828500000);
  });

  it('are null when missing or garbled', () => {
    expect(wsdotDate(null)).toBeNull();
    expect(wsdotDate(undefined)).toBeNull();
    expect(wsdotDate('2026-11-27')).toBeNull();
  });
});

describe('Highway Alerts', () => {
  it('picks out the express lane alerts from the full feed', () => {
    expect(FEED.length).toBe(84);
    expect(FEED.filter(isExpressLaneAlert).map((a) => a.AlertID)).toEqual([727762]);
  });

  it('turns an alert into one line per paragraph', () => {
    const a = FEED.find((x) => x.AlertID === 727762)!;
    const lines = alertText(a).split('\n');
    expect(lines[0]).toMatch(/^Between Monday, Nov\. 30, and Thursday, Dec\. 3, the I-5 express lanes/);
    for (const l of lines) {
      expect(l).toBe(l.trim());
      expect(l).not.toMatch(/\s{2}/);
    }
  });

  it("keep the same hash when WSDOT only moves the times, and a new one when the words change", () => {
    const a = FEED.find((x) => x.AlertID === 727762)!;
    const hash = alertHash(a);
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(alertHash({ ...a, EndTime: '/Date(1796000000000-0800)/', LastUpdatedTime: '/Date(1795900000000-0800)/' })).toBe(hash);
    expect(alertHash({ ...a, ExtendedDescription: `${a.ExtendedDescription} Updated.` })).not.toBe(hash);
    expect(alertHash({ ...a, EventCategory: 'Maintenance' })).not.toBe(hash);
  });

  it('matches "reversible" and "express lane" in either part', () => {
    const base = { AlertID: 1, EventCategory: null, StartTime: null, EndTime: null, Priority: null };
    expect(isExpressLaneAlert({ ...base, HeadlineDescription: 'SR 520 reversible ramp closed', ExtendedDescription: null })).toBe(true);
    expect(isExpressLaneAlert({ ...base, HeadlineDescription: 'Lane closure', ExtendedDescription: 'Use the Express Lane instead' })).toBe(true);
    expect(isExpressLaneAlert({ ...base, HeadlineDescription: 'Collision on I-405', ExtendedDescription: 'Expect delays' })).toBe(false);
  });
});

describe('travel time readings', () => {
  const t = (id: number, minutes: number, at = 1795828500000): WsdotTravelTime => ({
    TravelTimeID: id,
    CurrentTime: minutes,
    TimeUpdated: `/Date(${at}-0800)/`,
  });

  it('take the busier route in each direction, as a sensor log line from Nov. 27 shows', () => {
    const r = liveReading([t(39, 0), t(40, 0), t(131, 25), t(132, 26), t(287, 0)]);
    expect(r).toMatchObject({ at: 1795828500000, northbound: 26, southbound: 0 });
  });

  it('use the newest update time', () => {
    expect(liveReading([t(39, 12, 1000), t(132, 0, 2000)])?.at).toBe(2000);
  });

  it('compare the express lanes with the regular lanes, from the full feed on Nov. 27 at 6:20 PM', () => {
    const feed: WsdotTravelTime[] = JSON.parse(
      gunzipSync(readFileSync(new URL('./feeds/traveltimes-20261128022420.json.gz', import.meta.url))).toString('utf8'),
    );
    expect(feed.length).toBe(163);
    expect(liveReading(feed)).toEqual({
      at: 1795832400000,
      northbound: 25,
      southbound: 0,
      trips: {
        northbound: { express: 25, regular: 24, usual: 33 },
        // The express lanes run northbound, so WSDOT has no southbound time through them
        southbound: { express: null, regular: 22, usual: 36 },
      },
    });
  });

  it('leave out regular lane times WSDOT is missing', () => {
    expect(liveReading([t(132, 20)])?.trips).toEqual({
      northbound: { express: 20, regular: null, usual: null },
      southbound: { express: null, regular: null, usual: null },
    });
  });

  it("are null when the express lane routes aren't in the list", () => {
    expect(liveReading([t(287, 10)])).toBeNull();
    expect(liveReading([])).toBeNull();
  });
});

describe('the WSDOT client', () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const reply = (status: number, body: unknown) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  const fakeFetch = (status: number, body: unknown) =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return reply(status, body);
    }) as typeof fetch;
  const code = async () => 'secret code';

  it('reads the page with its own User-Agent', async () => {
    calls.length = 0;
    expect(await httpWsdot(code, fakeFetch(200, '<html>hi</html>')).page()).toBe('<html>hi</html>');
    expect(calls[0].url).toBe(SOURCES.expressLanes);
    expect((calls[0].init?.headers as Record<string, string>)['User-Agent']).toBe(USER_AGENT);
  });

  it('passes the access code to the APIs', async () => {
    calls.length = 0;
    await httpWsdot(code, fakeFetch(200, [])).alerts();
    await httpWsdot(code, fakeFetch(200, [])).travelTimes();
    expect(calls.map((c) => new URL(c.url).searchParams.get('AccessCode'))).toEqual(['secret code', 'secret code']);
  });

  it('throws on errors and odd replies', async () => {
    await expect(httpWsdot(code, fakeFetch(503, 'busy')).page()).rejects.toThrow("WSDOT's page returned HTTP 503");
    await expect(httpWsdot(code, fakeFetch(500, 'oops')).alerts()).rejects.toThrow('Highway Alerts returned HTTP 500');
    await expect(httpWsdot(code, fakeFetch(200, { error: 'bad code' })).travelTimes()).rejects.toThrow('something other than a list');
  });
});

describe('alertLink', () => {
  // The map ignores other names, like alertId, and shows an error
  it("opens the alert on WSDOT's travel map", () => {
    expect(alertLink(727762)).toBe('https://wsdot.com/Travel/Real-time/Map/?featureid=727762&featuretype=alert');
  });
});

describe('cameras', () => {
  /** Every I-5 camera from milepost 150 to 180 on Nov. 27, 2026, from the Highway Cameras API */
  const CAMERAS: WsdotCamera[] = JSON.parse(
    gunzipSync(readFileSync(new URL('./feeds/cameras-20261128024622.json.gz', import.meta.url))).toString('utf8'),
  );

  it('keeps the ones along the express lanes, south to north, with the milepost from the title', () => {
    const cams = corridorCameras(CAMERAS);
    expect(CAMERAS.length).toBe(114);
    expect(cams).toHaveLength(52);
    expect(cams[0]).toEqual({
      id: 1028,
      name: 'Yesler Way',
      milepost: 165,
      express: false,
      lat: 47.6017,
      lon: -122.324892,
      image: 'https://images.wsdot.wa.gov/nw/005vc16511.jpg',
    });
    expect(cams.at(-1)?.name).toBe('N Northgate Way');
    expect(cams.every((c) => c.milepost >= CORRIDOR.from && c.milepost <= CORRIDOR.to)).toBe(true);
    expect(cams.map((c) => c.milepost)).toEqual([...cams.map((c) => c.milepost)].sort((a, b) => a - b));
  });

  it('marks the express lane cameras by their name', () => {
    const express = corridorCameras(CAMERAS).filter((c) => c.express);
    expect(express).toHaveLength(16);
    expect(express.map((c) => c.name)).toContain('Roanoke St Express Lanes');
    expect(express.find((c) => c.name === 'Pike St Express Lanes')?.milepost).toBe(166);
  });

  it('reads both title styles, and skips cameras that are off, on other roads or missing a place', () => {
    const cam = (id: number, title: string, extra: Partial<WsdotCamera> = {}): WsdotCamera => ({
      CameraID: id,
      Title: title,
      ImageURL: `https://images.wsdot.wa.gov/nw/${id}.jpg`,
      IsActive: true,
      CameraLocation: { RoadName: 'I-5', MilePost: 168, Latitude: 47.6, Longitude: -122.3 },
      ...extra,
    });
    const cams = corridorCameras([
      cam(1, 'I-5 @ MP 168.1: Boylston Express Lanes'),
      cam(2, 'I-5 at MP 167.9: Roanoke'),
      cam(3, 'I-5 at MP 168: Off', { IsActive: false }),
      cam(4, 'SR 520 at MP 168: Elsewhere', { CameraLocation: { RoadName: 'SR 520', MilePost: 168, Latitude: 47.6, Longitude: -122.3 } }),
      cam(5, 'I-5 at MP 168: Nowhere', { CameraLocation: { RoadName: 'I-5', MilePost: 168 } }),
      cam(6, 'I-5 at MP 175: North', {}),
      cam(7, 'Untitled'),
    ]);
    expect(cams.map((c) => [c.id, c.milepost, c.name, c.express])).toEqual([
      [2, 167.9, 'Roanoke', false],
      [7, 168, 'Untitled', false],
      [1, 168.1, 'Boylston Express Lanes', true],
    ]);
  });
});
