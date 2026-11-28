// Runs the API on http://localhost:8787 with everything in memory, for working on i5-client.
// It reads a saved copy of WSDOT's page, and fake models give the approved answers in
// test/answers, so it never calls WSDOT or an LLM.
//   npm run api                              the newest saved page and alert, as of now
//   npm run api -- --page 20221203161020     another saved page (see test/pages/raw), as of when it was saved
//   npm run api -- --at 2026-12-02T15:00-08:00   the newest page at another time, for screenshots.
//                                            Open the page with the same ?now= to match.
// It also serves saved cameras, and with the newest page, saved travel times (northbound through the express lanes).
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { gunzipSync } from 'node:zlib';
import type { WsdotTravelTime } from '../src/wsdot/sources.ts';
import type { HttpResponse } from '../src/lambda/api.ts';
import { alertFixture, RAW_STAMPS, rawPage, stampTime } from '../test/support.ts';
import { World } from '../test/world.ts';

const PORT = 8787;
const option = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const page = option('--page');
const at = option('--at');
const stamp = page ?? RAW_STAMPS.at(-1)!;
if (!RAW_STAMPS.includes(stamp)) throw new Error(`No saved page ${stamp}. Pick one from test/pages/raw.`);
if (at && Number.isNaN(Date.parse(at))) throw new Error(`Can't read --at ${at}`);

// The clock starts at --at, when the page was saved, or now for the newest page
const started = Date.now();
const base = at ? Date.parse(at) : page ? stampTime(stamp) : started;
const world = new World(base);
const savedTimes: WsdotTravelTime[] = JSON.parse(
  gunzipSync(readFileSync(new URL('../test/feeds/traveltimes-20261128022420.json.gz', import.meta.url))).toString('utf8'),
);
const tick = () => {
  const now = base + (Date.now() - started);
  if (!page) world.travelTimes = savedTimes.map((t) => ({ ...t, TimeUpdated: `/Date(${now - 5 * 60_000}-0800)/` }));
  return world.tick(now);
};

world.html = rawPage(stamp);
if (stamp === RAW_STAMPS.at(-1)) world.alerts = [alertFixture('20261127230000-727762').alert];
await tick();
console.log(`Read saved page ${stamp}`);
setInterval(tick, 15 * 60_000);

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  world.now = base + (Date.now() - started);
  const out = (await world.api({
    rawPath: url.pathname,
    queryStringParameters: Object.fromEntries(url.searchParams),
    headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])),
    requestContext: { http: { method: req.method } },
  })) as HttpResponse;
  res.writeHead(out.statusCode, out.headers).end(out.body);
}).listen(PORT, () => console.log(`API on http://localhost:${PORT}/status`));
