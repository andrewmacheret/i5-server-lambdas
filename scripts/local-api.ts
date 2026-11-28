// Runs the API on http://localhost:8787 with everything in memory, for working on i5-client.
// It reads a saved copy of WSDOT's page, and fake models give the approved answers in
// test/answers, so it never calls WSDOT or an LLM.
//   npm run api                              the newest saved page and alert, as of now
//   npm run api -- --page 20221203161020     another saved page (see test/pages/raw), as of when it was saved
import { createServer } from 'node:http';
import type { HttpResponse } from '../src/lambda/api.ts';
import { alertFixture, RAW_STAMPS, rawPage, stampTime } from '../test/support.ts';
import { World } from '../test/world.ts';

const PORT = 8787;
const arg = process.argv.indexOf('--page');
const stamp = arg > 0 ? process.argv[arg + 1] : RAW_STAMPS.at(-1)!;
if (!RAW_STAMPS.includes(stamp)) throw new Error(`No saved page ${stamp}. Pick one from test/pages/raw.`);

// The clock starts when the page was saved, or now for the newest page
const started = Date.now();
const base = arg > 0 ? stampTime(stamp) : started;
const world = new World(base);
const tick = () => world.tick(base + (Date.now() - started));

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
