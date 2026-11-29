# Contributing to Headway

Thank you for looking. Headway is a small project with one aim: say truthfully how evenly
Atlanta's buses are spaced, in a form riders, advocates and the agency can all check. Corrections
are the most valuable contribution there is.

## The most useful things you can do

- **Tell us when it is wrong.** If the map says a route is bunched and you are standing at the
  stop watching evenly spaced buses go by, that is a bug in the method or the data, and we want
  it. Open an issue with the route, direction, date and time, and what you saw.
- **Check the method.** [`docs/API.md`](docs/API.md) and the "Method" sheet on the site say how
  every number is produced. If a step is unsound, say so.
- **Use the data.** Everything is published as plain files. If something you need is missing or
  awkward, an issue describing what you were trying to do is welcome.

## Running it

You need Node 22. Java 21 is only needed to rebuild the timetable from MARTA's zip.

```bash
npm test                          # the browser-side maths, the relay and the record: no network
.\mvnw.cmd -q -pl headway-gtfs compile exec:java "-Dexec.skip=false" "-Dexec.mainClass=dev.headway.gtfs.SiteDataExporter"
npm run dev                       # http://localhost:8788/, against MARTA's live feed
```

On macOS or Linux use `./mvnw` in place of `.\mvnw.cmd`.

## Where things are

| Path | What is there |
|---|---|
| `site/` | The hosted page. `site/core/` is the calculation, with no DOM and no network in it |
| `worker/` | The Cloudflare Worker that relays MARTA's feed and keeps the raw copies |
| `tools/history/` | Turns the raw copies into the daily record |
| `tools/test/` | Tests for all of the above |
| `headway-gtfs/` | Java that reads MARTA's timetable and exports it for the browser |
| `headway-ingest/`, `headway-stream/`, `headway-api/` | The original Kafka and Spark version |

## Changes

- **Tests come with the change.** The calculation has no clock, network or screen in it so that
  every rule can be tested with invented buses whose right answer is arithmetic. A change to a
  rule should change or add a test that would have failed before.
- **Say what you measured.** If a change makes something more accurate or faster, the pull
  request should say how you know.
- **Comments explain why.** The code is full of them because the reasons are not obvious and
  several were learned the hard way. Keep that up.
- **Plain language on the page.** The people this is for are waiting for a bus. "Running
  together", not "severe bunching".
- **It has to stay free to run.** The site runs on GitHub Pages, GitHub Actions and Cloudflare's
  free plan. A change that needs a paid service will not be merged.

Small pull requests are easier to review than large ones. If you are planning something big,
open an issue first so nobody builds the same thing twice.

## Ground rules

Be decent to each other. Criticise methods and numbers as hard as you like; leave people out of
it. This project is independent of MARTA and is not a place for abuse of the people who run or
drive its buses.

## Licence

Headway is released under the [MIT licence](LICENSE). By contributing you agree that your
contribution is released under the same licence.
