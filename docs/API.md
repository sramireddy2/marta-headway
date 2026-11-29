# Headway data

Everything Headway works out is published as plain files anyone can fetch. There is no key, no
sign-up and no rate limit of our own. The files are served by GitHub Pages and a Cloudflare
Worker, and the record and the archive can be read from a browser on any website. (The live
feed pass-through answers any script, but a browser only on the Headway site itself.)

Base addresses:

- Site data: `https://sramireddy2.github.io/marta-headway/data/`
- Relay: `https://headway-relay.sramireddy2.workers.dev/`

This is an independent project and is not affiliated with or endorsed by MARTA. The underlying
data is MARTA's public GTFS and GTFS-realtime feeds.

The record can also be read as a page: <https://sramireddy2.github.io/marta-headway/record.html>.

## What is available

| Address | What it is | How fresh |
|---|---|---|
| `data/history.json` | The record, added up over the last 7 and 28 days, per route and direction | Rebuilt daily |
| `data/days/index.json` | The dates that have a record | Rebuilt daily |
| `data/days/YYYY-MM-DD.json` | One day in full | Rebuilt daily; a day is complete by the next morning |
| `data/timetable.json`, `data/shapes.json` | MARTA's bus timetable and route paths, reduced for the browser | Rebuilt daily |
| relay `/archive/YYYY-MM-DDTHH` | Every raw copy of MARTA's vehicle feed taken in that hour (UTC) | Kept for 21 days |
| relay `/vehiclepositions.pb` | MARTA's live vehicle feed, passed through | At most 15 seconds old |

There is no address that returns "the gaps right now" as JSON. The live calculation runs in each
visitor's browser, and the relay's free plan does not allow enough processing time to do it
there. To get live gaps in your own program, run the same engine: see
[Running the calculation yourself](#running-the-calculation-yourself).

## How the record is made

Every two minutes the relay keeps a copy of MARTA's vehicle feed exactly as it arrived. A few
times a day those copies are replayed through the same engine the live map runs, and what it
finds is counted. So every number in the record is **a count of copies**, and one copy stands for
two minutes.

For each route and direction:

| Field | Meaning |
|---|---|
| `seen` | Copies in which that direction had at least one bus reporting |
| `measured` | Of those, copies in which it had a verdict: two buses out, and a timetable to compare with |
| `together` | Verdict "running together": the closest pair was a quarter of the scheduled gap or less |
| `bunched` | A quarter to a half |
| `even` | A half to one and a half |
| `spread` | One and a half to two and a half |
| `longGap` | Two and a half times the scheduled gap or more |
| `scheduled` | Trips the timetable had under way in that direction, summed over the copies |
| `matched` | Of those, the ones that had a bus reporting |

`together + bunched + even + spread + longGap = measured`. Shares should be taken **of
`measured`**, not of `seen`: a direction that could not be judged was not "fine".

`matched / scheduled` is the share of that direction's timetable that showed up in the feed. A
direction with trips scheduled and no bus reporting at all is in the record, with `seen` of 0.

Where a file gives these as an array, the order is the `counts` field of `history.json`:
`seen, measured, together, bunched, even, spread, longGap, scheduled, matched`.

Each direction also carries, in the day files and (summed over 28 days) in `history.json`:

| Field | Meaning |
|---|---|
| `headway` / `headwayMinutes` | The scheduled gap, summed over the measured copies in a day file; its average, in minutes, in `history.json` |
| `frequent` | True when that average is 15 minutes or less |
| `where` / `where28` | Ten counts: which tenth of the route the closest pair was on, each time the verdict was `together` or `bunched`. The first is nearest the first stop |
| `wait` / `wait28` | Two sums over the gaps between consecutive buses, in seconds: the gaps, and their squares. The average wait of a rider arriving at random is the second divided by twice the first. Treat it with care: buses that do not report make the gaps too long |
| `periods28` | The nine counts for each part of the day |
| `dayTypes28` | The nine counts for `weekday`, `saturday` and `sunday` |
| `weeks` | The nine counts for each week listed in the top-level `weeks` (each named by its Monday), up to eight |

`history.json` also has a `network` section: `when` (part of the day, then kind of day, then the
nine counts), `tiers` (`frequent` and `other`) and `weeks`.

For the network as a whole, per day:

| Field | Meaning |
|---|---|
| `copies` | Copies of the feed that were used |
| `scheduled` | Trips the timetable had under way, summed over those copies |
| `reporting` | Buses in the feed with a position less than 90 seconds old, summed |
| `onTrip` | Of those, buses on a trip the timetable knows |
| `matched` | Of those, buses on a trip the timetable had under way at that moment |
| `directions` | Route directions with a bus reporting, summed |
| `measured`, `even`, `problems` | Verdicts given, verdicts of "even", and all the rest |

`matched / scheduled` is the share of scheduled trips that had a bus reporting. Read every
"long gap" against it: a bus missing from the feed and a bus missing from the road look the same.

Parts of the day are in Atlanta time: `night` 00:00 to 06:00, `am` 06:00 to 09:00, `midday`
09:00 to 15:00, `pm` 15:00 to 19:00, `evening` 19:00 to 24:00.

## Examples

Which directions were bunched most in the last week:

```js
const history = await fetch('https://sramireddy2.github.io/marta-headway/data/history.json').then(r => r.json());
const worst = history.routes
    .filter(r => r.last7[1] >= 60)                      // judged for at least two hours
    .map(r => ({ route: r.route, toward: r.headsign, bunched: (r.last7[2] + r.last7[3]) / r.last7[1] }))
    .sort((a, b) => b.bunched - a.bunched)
    .slice(0, 10);
```

How much of the scheduled service was reporting each day:

```js
for (const day of history.days) {
    console.log(day.date, Math.round(100 * day.matched / day.scheduled) + '%');
}
```

One hour of raw copies, from the command line:

```
curl -o hour.bin https://headway-relay.sramireddy2.workers.dev/archive/2026-12-01T13
```

The file starts with the four bytes `HWA1`. After that, for each copy: the time it was taken as
seconds since 1970 (four bytes, big-endian), its length (four bytes, big-endian), and the copy
itself, which is a GTFS-realtime `FeedMessage`. [`worker/bundle.js`](../worker/bundle.js) reads
and writes it in thirty lines.

## Running the calculation yourself

The engine is ordinary JavaScript with no dependencies, in [`site/core/`](../site/core/). It
runs unchanged in a browser and in Node 22:

```js
import { decodeShapes, Timetable } from './site/core/timetable.js';
import { decodeVehiclePositions } from './site/core/protobuf.js';
import { HeadwayEngine } from './site/core/engine.js';

const base = 'https://sramireddy2.github.io/marta-headway/data/';
const [shapes, timetable] = await Promise.all(
    ['shapes.json', 'timetable.json'].map(name => fetch(base + name).then(r => r.json())));
const engine = new HeadwayEngine(new Timetable(timetable, decodeShapes(shapes)));

const feed = await fetch('https://headway-relay.sramireddy2.workers.dev/vehiclepositions.pb');
const snapshot = engine.ingest(decodeVehiclePositions(new Uint8Array(await feed.arrayBuffer())));
console.log(snapshot.routes.filter(r => r.status).map(r => [r.headwayGroup, r.status, r.headwayRatio]));
```

Feed it a new copy of the feed every 20 seconds or so and it keeps track of which problems are
still going on. Please do not ask the relay more often than that; it will only give you the same
bytes, and every request counts against a free allowance shared with the map.

## Limits worth knowing before you quote a number

- **The record starts when recording started.** There is nothing before it, and a day with few
  `hours` listed was only partly recorded.
- **Two-minute copies.** A bunch that formed and cleared inside two minutes may not appear.
- **Infrequent routes are rarely measured.** A verdict needs two buses out in the same direction
  and at least two scheduled trips within 45 minutes.
- **Gaps are distances.** They are compared with the distance the timetable implies. Minutes
  shown on the site assume buses move at timetable speed.
- **Formats can change.** Every file carries a version number, `v`. Check it.

If a number looks wrong, it may be: please
[open an issue](https://github.com/sramireddy2/marta-headway/issues) with the route, the date and
what you expected.
