# I-5 Express server

[![Test and deploy](https://github.com/andrewmacheret/i5-server-lambdas/actions/workflows/deploy.yml/badge.svg)](https://github.com/andrewmacheret/i5-server-lambdas/actions/workflows/deploy.yml) [![Canary](https://github.com/andrewmacheret/i5-server-lambdas/actions/workflows/canary.yml/badge.svg)](https://github.com/andrewmacheret/i5-server-lambdas/actions/workflows/canary.yml) [![License](https://img.shields.io/badge/license-MIT-lightgray.svg)](https://github.com/andrewmacheret/i5-server-lambdas/blob/main/LICENSE.md)

**See also:** [Mac menu bar app](https://github.com/andrewmacheret/i5-macos-menubar) · [Android widget](https://github.com/andrewmacheret/i5-android) · [Web page](https://github.com/andrewmacheret/i5-client)

The server behind [I-5 Express for the Web](https://github.com/andrewmacheret/i5-client). It reads WSDOT's express lanes page, Highway Alerts and travel time sensors, has two LLMs read each notice, and serves a ready-to-draw timeline of which way Seattle's I-5 express lanes run, plus a live badge:

[![I-5 express lanes status](https://i5.andrewmacheret.com/badge.svg)](https://andrewmacheret.com/projects/i5/)

## How it works

WSDOT doesn't publish a feed for the express lanes. It posts the weekly schedule and notices like "closing early at 9 p.m. on these dates" as prose on [its express lanes page](https://wsdot.wa.gov/travel/roads-bridges/express-lanes), and sometimes as [Highway Alerts](https://wsdot.com/travel/real-time/alerts). The wording changes from notice to notice, so instead of a parser, LLMs read each new version and cite the lines they used. Code checks every answer, and the timeline is worked out from the answers by code, not by the models.

Three Lambdas share the private S3 bucket `andrewmacheret-i5`. Each runs when the one before it writes a file:

1. **`I5Express` refreshes** every 15 minutes (EventBridge rule `I5ExpressRefresh`). It reads WSDOT's page, alerts and travel times, and never calls an LLM. A new page version or express lane alert is saved as `document.json` under its hash. `active.json` lists what's up now, and only changes when that does (or the day changes).
2. **`I5ExpressInterpret`** runs when a `document.json` is written. It asks both model chains for an answer, checks each one, and saves everything to `answer.json`. It makes at most 4 model calls a run. If a chain still has no answer, the next refresh starts it again, for up to 24 hours. When your [notes](#notes-for-the-models) change, it reads the documents up now again with them.
3. **`I5ExpressPublish`** runs when `active.json`, an `answer.json` or an `override.json` is written. It works out the timeline and saves `published.json`. When something changed for drivers, or a document was read, couldn't be read, or got a correction, it adds a review to [the log](https://andrewmacheret.com/projects/i5/log). It only emails the review through SES (from `i5@andrewmacheret.com`, at most 12 a day) when something needs a look:
   - the two model chains disagree about the lanes from now on
   - no model could read a document
   - a document is still unread an hour after it appeared, like when every model is failing
   - a correction in `override.json` fails its checks

`I5Express` also serves the API from `published.json`. Both Interpret and Publish have reserved concurrency 1, so runs never overlap.

### Models

There are two chains, so every document gets two independent readings:

| Chain | Models, in order | Daily cap each |
| --- | --- | --- |
| Gemini | Gemini 4 Hydrogen, then Gemini 3.5 Flash-Lite | 10, 50 |
| Groq | gpt-oss-120b, then gpt-oss-20b | 30, 30 |

Each model gets 3 tries per document. An answer that fails the checks counts as a try. An overloaded model or timeout cools down for 30 minutes, doubling up to a day. A daily limit cools down until midnight in Seattle. A per-minute limit waits as long as the provider asks (once a run, up to 20 seconds) and calls again, since Groq's free tier fits about one gpt-oss-120b call a minute. The timeline follows the first chain's answer. Where the second chain's answer gives a different timeline, the page warns drivers during just those times.

To change models without a deploy, put the same shape as `DEFAULT_CHAINS` in `src/llm/models.ts` into `config/models.json` in the bucket. Run `npm run eval -- <model>` on the saved pages first (it needs `GEMINI_API_KEY` or `GROQ_API_KEY`), and only add models that pass.

### What the checks catch

`src/llm/answer.ts` rejects an answer that has the wrong shape, cites lines that don't exist, leaves a line out without saying so, ignores a dated line, gives a time more than a year away, gives a "nightly" span longer than a day, or calls something a lane change with no start date. Answers real models got wrong are kept in `test/bad-answers` so the checks keep catching them.

### Overlapping notices

Where notices overlap, the shorter one wins, so a one-night closure beats a month of northbound lanes. When a newer page version or alert gives the same kind of change for mostly the same hours as an older one, its times replace the older ones. WSDOT sometimes moves a time on its page but not in its alert, like a 9 p.m. closure becoming 10 p.m.

### Doubts

The timeline comes with doubts: stretches the server can't vouch for. The page shows ⚠ during them instead of N, S or ✕.

- A notice with an approximate time (2 hours either side), or one that might last longer than its end (3 days after).
- An unclear notice, from its start to its end.
- The two chains disagree.
- A new page version or alert is still being read ("checking"), or couldn't be read.
- The page lists no weekly schedule, so the built-in one from Nov. 2026 is used.
- A big holiday (New Year's Day, Memorial Day, Independence Day, Labor Day, Thanksgiving and the day after, Christmas) is 2 days away or closer, and no notice mentions it.

The page also shows ⚠ when the server hasn't read WSDOT's page in 2 hours, or when WSDOT's travel time sensors measure traffic going the other way (ignored for 30 minutes after a switch).

## API

`GET https://i5.andrewmacheret.com/status` returns the timeline as JSON. Anyone can call it from a browser (`Access-Control-Allow-Origin: *`). Times are milliseconds since 1970.

| Field | What it is |
| --- | --- |
| `published` | The timeline: `horizon` (yesterday through 60 days out), `segments` (`start`, `end`, `status`) covering it with no gaps, `doubts`, `notices` (each with the lines it came from), `incidents` (unplanned alerts like collisions, listed while WSDOT has them up and hasn't marked them cleared), the weekly `schedule`, and the `page` and `alerts` it was read from |
| `fetchedAt`, `checkedAt`, `error` | When the server last read WSDOT's page, last tried, and why the last try failed |
| `live` | WSDOT's latest travel times in minutes: `northbound` and `southbound` through the express lanes, and `trips`, which compares downtown Seattle to Everett and back through the express lanes with the regular lanes (`express`, `regular`, and `usual` for the regular lanes) |
| `cameras` | WSDOT's working cameras along the express lanes, south to north: `id`, `name`, `milepost`, `express` (its name says it looks at the express lanes), `lat`, `lon` and `image`, a JPEG on WSDOT's server. Read once a day. |
| `current` | What it all means when the response was made: `verdict` (`confident`, `checking` or `uncertain`), `scheduled`, `shown` (null unless confident), `next`, `nextText` and `concerns` |

Use `current.shown`, not `current.scheduled`, if you only want a direction when it's safe to trust.

### Log

`GET /log` returns the latest log entry, and `GET /log/<id>` an earlier one. Both return `entry` (`id`, `at`, `title`, `alarms`, `emailed`, and `blocks`, the review as headings, paragraphs, lists and diffs), plus `previous`, `next` and `latest` (each `id`, `at`, `title` and `alarms`, or null). [The log page](https://andrewmacheret.com/projects/i5/log) shows them, and the apps link to it from when WSDOT was last checked. Entries leave out the commands for correcting a reading and hide account IDs in model errors.

### Badge

```markdown
[![I-5 express lanes status](https://i5.andrewmacheret.com/badge.svg)](https://andrewmacheret.com/projects/i5/)
```

- `/badge.svg?time=0` leaves off when the lanes change next.
- `/badge.svg?style=flat-square` gives square corners, like shields.io's style of the same name.
- `/badge.svg?label=` changes the gray text on the left, up to 60 characters.
- `/icon.svg` is the apps' icon. `size=` sets its height in pixels, from 12 to 256, and defaults to 20.

Badges are sent with `Cache-Control: no-cache` and an ETag, so GitHub's image proxy checks back on every view. The badge measures its text with a table of Verdana widths, like shields.io. `scripts/verdana-widths.swift` makes the table on a Mac.

## Correcting a reading

Each review shows the whole simplified page or alert with its old and new line numbers, marking lines removed (`-`, red) and added (`+`, green) since the last version, with the changed words highlighted in modified lines and a list of the lines added, removed and modified. Then it shows what the models read, and every model call grouped by run. The email version ends with the commands for its document. In short:

```
aws s3 cp s3://andrewmacheret-i5/pages/<hash>/answer.json answer.json --profile personal
```

Copy the best `answer` from `results` into `override.json`, fix it, and upload it next to `answer.json`. Publish runs right away, uses your answer instead of the models', and logs it. You get an email if it fails the checks. Delete `override.json` to go back to the models' reading.

### Notes for the models

When WSDOT's text is wrong, or the models read it differently, you can give them a note instead. Every model gets the notes in use ahead of the text it reads, and follows them where the text says otherwise.

```
npm run note -- add "WSDOT wrote Thursday, Dec. 25, but means Friday, Dec. 25" --until 2026-12-26
npm run note -- list
npm run note -- rm 1
```

`--until` is the last day in Seattle the note is used. Leave it off to keep the note until you remove it. The notes are kept in `config/notes.json`, and the script uses the AWS credentials in `AWS_PROFILE`.

Adding or removing a note has the models read the page and alerts up now again, and the refresh does the same when a note expires. The last reading counts until the new one has an answer. The new one is logged like a new document, with the notes it used, and the 24 hours before Interpret gives up start again. Notes go on the public log, so keep them about WSDOT's text.

## S3 layout

| Key | What it is |
| --- | --- |
| `refresh.json` | When the refresh last ran and read each source, and any errors |
| `active.json` | The page version and alerts up now, by hash |
| `cameras.json` | The cameras along the express lanes, from WSDOT's Highway Cameras API |
| `live.json`, `sensors/history/<day>.json` | The latest travel times, and every reading by day |
| `pages/<hash>/` | A page version: `page.html` as downloaded, `document.json` (the simplified text), `answer.json`, and `override.json` if you wrote one |
| `alerts/<hash>/` | The same for an alert, with `alert.json` from WSDOT. The hash leaves out the alert's times, which WSDOT often moves. |
| `published.json`, `publish-state.json` | The timeline the API serves, which events are logged, and emails sent today |
| `log/index.json`, `log/<id>.json` | The log: the last 1000 entries' titles, and each entry |
| `model-state.json`, `config/models.json` | Calls and cooldowns per model per day, and the model list if you changed it |
| `config/notes.json` | Your notes for the models, from `npm run note` |
| `unreadable.html` | The last page that was missing the parts the server looks for |

## Health check

Once a day, the Canary workflow (`.github/workflows/canary.yml`) opens the API's health check. It fails if the 15 minute refresh stopped, WSDOT's page, alerts or travel times can't be read, the camera list is more than 26 hours old, nothing was published in 26 hours, or a document couldn't be read (or is still being read after an hour). It's started by [andrewmacheret/canary](https://github.com/andrewmacheret/canary).

## Development

You need Node.js 24 or later.

| Command | What it does |
| --- | --- |
| `npm install` | Install the dependencies |
| `npm test` | Run the tests. None of them call WSDOT or an LLM. |
| `npm run typecheck` | Check the TypeScript types |
| `npm run api` | Run the API on [localhost:8787](http://localhost:8787/status) from a saved page, with fake models giving the approved answers. Add `-- --page <stamp>` for an older page, or `-- --at <time>` for the newest page at another time, with saved travel times and cameras. |
| `npm run build` | Bundle the three Lambdas into `dist/` |
| `npm run eval -- <model>` | Have a real model read every saved page and alert, and check its answers |
| `npm run note -- list` | List, add or remove [notes for the models](#notes-for-the-models) |

The tests use 93 copies of WSDOT's page saved by the Wayback Machine since 2021 (65 different versions), 11 express lane alerts, and a hand-checked answer for each in `test/answers`. They cover the checks, the timeline from every version, the model chains with fake models, every failure path, the API, and a replay of every saved page and alert in order through all three Lambdas.

## Deploy

Pushes to `main` run the tests, then GitHub Actions ([`deploy.yml`](.github/workflows/deploy.yml)) updates the three Lambdas, has `I5Express` read WSDOT once, and checks that the API serves a timeline. To redeploy without a code change, use "Run workflow" on the Actions tab.

The workflow signs in to AWS with GitHub OIDC, using the IAM role `GitHubDeployI5ServerLambdas` in the `AWS_ROLE_ARN` repo variable. The Lambdas run as their own roles:

- `I5ExpressLambda` (the API and refresh) can read and write the bucket and read `/i5/wsdot-access-code` from SSM.
- `I5ExpressInterpretLambda` can read and write `pages/*`, `alerts/*` and the model files, read `config/notes.json`, and read `/i5/gemini-api-key` and `/i5/groq-api-key`.
- `I5ExpressPublishLambda` can read the bucket, write `published.json`, `publish-state.json` and `log/*`, and send email through SES from `i5@andrewmacheret.com`.

Settings that aren't in git:

- The API Gateway HTTP API's stage is limited to 20 requests a second with bursts of 40. It has no CORS settings, so the Lambda's own `Access-Control-Allow-Origin: *` reaches the browser. Any site may use the badge and API on purpose.
- The bucket sends `document.json` writes to Interpret, and `answer.json`, `override.json` and `active.json` writes to Publish.
- The API keys and WSDOT access code are SSM SecureStrings.

## Run your own copy

Follow the [shared steps](https://github.com/andrewmacheret/andrewmacheret.com#running-your-own-copy-of-a-project) for the deploy workflow and the Lambda. Specific to this project:

- A private S3 bucket, named in `STATE_BUCKET` at the top of the deploy workflow.
- Three functions on Node.js 24 and arm64, `I5Express`, `I5ExpressInterpret` and `I5ExpressPublish`, with execution roles like the ones above. Give Interpret and Publish reserved concurrency 1, so they handle one document at a time, and set Interpret's async retries to 0.
- Three SSM SecureStrings: `/i5/wsdot-access-code` (free from [WSDOT's Traveler Information API](https://wsdot.wa.gov/traffic/api/)), `/i5/gemini-api-key` ([Google AI Studio](https://aistudio.google.com/apikey)) and `/i5/groq-api-key` ([Groq](https://console.groq.com/keys)).
- An SES domain identity for your sender's domain (its DKIM records in DNS), with `REVIEW_FROM` and `REVIEW_TO` at the top of the deploy workflow. While SES is in sandbox mode, verify the `REVIEW_TO` address too.
- Bucket event notifications for object writes: `pages/` and `alerts/` keys ending in `/document.json` go to Interpret, and keys ending in `/answer.json` or `/override.json`, plus `active.json`, go to Publish. Allow `s3.amazonaws.com` to invoke both.
- EventBridge rule `I5ExpressRefresh`, `rate(15 minutes)`, sending `{"refresh": true}` to `I5Express`.
- An HTTP API with a `$default` route to `I5Express`, throttled, and with no CORS settings.
- The deploy role needs the Lambda permissions on all three functions, plus `lambda:InvokeFunction`, since the workflow reads WSDOT once.

## Built with LLM tools

This project was written with LLM coding tools: an AI agent in [Cursor](https://cursor.com) wrote the code, tests and this README, directed by a human. Treat it like any other code from the internet and read it before you rely on it.

## Not affiliated with WSDOT

This is a personal project. Schedule data comes from the Washington State Department of Transportation. Always follow posted signs on the road.

## License

[MIT](LICENSE.md)
