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

The record can also be read as a page: <https://sramireddy2.github.io/marta-headway/record.html>,
and the few things in it most worth acting on are set out at
<https://sramireddy2.github.io/marta-headway/findings.html>.

## What is available

| Address | What it is | How fresh |
|---|---|---|
| `data/history.json` | The record, added up over the last 7 and 28 days, per route and direction | Rebuilt daily |
| `data/days/index.json` | The dates that have a record | Rebuilt daily |
| `data/days/YYYY-MM-DD.json` | One day in full | Rebuilt daily; a day is complete by the next morning |
| `data/timetable.json`, `data/shapes.json` | MARTA's bus timetable and route paths, reduced for the browser | Rebuilt daily |
| relay `/archive/YYYY-MM-DDTHH` | Every raw copy of MARTA's vehicle feed taken in that hour (UTC) | Kept for 21 days |
| relay `/archive/trips/YYYY-MM-DDTHH` | The lists of trips MARTA said were cancelled, taken every ten minutes in that hour (UTC) | Kept for 21 days, from late December 2026 |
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
| `matched` | Of those, the ones that had a bus reporting at that very moment |
| `tripsDue` | Scheduled trips whose whole run fell inside the hours recorded. A count of trips, not of copies |
| `tripsSeen` | Of those, the trips a bus reported at any point |
| `checked` | Of the trips due, the ones MARTA's list of cancelled trips was being kept for |
| `checkedSeen` | Of those, the trips a bus reported |
| `cancelled` | Of those, the trips MARTA listed as cancelled and no bus reported |
| `cancelledSeen` | Of those, the trips listed as cancelled that a bus reported all the same. Also in `checkedSeen` |

`together + bunched + even + spread + longGap = measured`. Shares should be taken **of
`measured`**, not of `seen`: a direction that could not be judged was not "fine".

`tripsSeen / tripsDue` is the share of that direction's timetable that showed up in the feed. A
trip is due when the record watched every hour from the one it was scheduled to start in to the
one after it was scheduled to finish, an hour being watched when at least ten of its thirty
copies could be used. It is seen if any bus reported its trip id in any copy from the hour before
its start to the hour after its finish. So a trip that ran through a hole in the record is
counted neither for nor against the feed. A direction with trips scheduled and no bus
reporting at all is in the record, with `seen` of 0 and `tripsSeen` of 0.

### Cancelled trips

MARTA's trip updates feed marks the trips it has cancelled. The relay began keeping that list, every
ten minutes, in late December 2026, and trips from before it have `checked` of 0. Always divide by
`checked` and never by `tripsDue`:

- `checkedSeen / checked` appeared in the vehicle feed;
- `cancelled / checked` were listed as cancelled and did not;
- the rest, `checked - checkedSeen - cancelled`, were not listed and did not. They may have run
  without reporting or not run at all.

A cancelled trip stays on MARTA's list until it was due to leave, and is then taken off. So a trip
is checked when at least three of an hour's six lists could be used both in the hour it was due to
start and in the hour before. A cancellation made after a trip was due to leave is not on any list
and leaves the trip among the rest. `cancelledTrips` in a day file holds the ids by hour and then
by the date the feed gave them, written as `seenTrips` is; a trip that leaves after midnight carries
the calendar date.

### Trips seen against trips under way

Use `tripsSeen / tripsDue` and not `matched / scheduled`. A bus running ten minutes late spends ten minutes
reporting a trip the timetable says is over, while the trip it should have begun has no bus:
moment by moment it is missing twice. Over the first day recorded that put `matched / scheduled`
at 45% where 54% of trips had in fact appeared.

Where a file gives these as an array, the order is the `counts` field of `history.json`:
`seen, measured, together, bunched, even, spread, longGap, scheduled, matched, tripsDue, tripsSeen,
checked, checkedSeen, cancelled, cancelledSeen`. Counts are only ever added at the end.

### Which buses are measured

MARTA's feed goes on listing a bus under a trip it has finished: parked at the end of the line,
or driving back. Such a bus is shown on the map and left out of the gaps. A bus is left out while
any of these holds:

- it has moved less than 25 m lately and is within 250 m of either end of its path;
- it is within 250 m of either end and the timetable does not have its trip running (not yet due
  to leave, or already due to have arrived);
- it has not moved 25 m in 90 seconds and its trip has not begun or was due to finish more than
  five minutes ago, wherever on the path it is;
- it has travelled 100 m backwards along its path.

A bus listed under an old trip that is still moving forward along the path is measured like any
other. The day files count both kinds per copy, as `running` and `setAside`.

Each direction also carries, in the day files and (summed over 28 days) in `history.json`:

| Field | Meaning |
|---|---|
| `headway` / `headwayMinutes` | The scheduled gap, summed over the measured copies in a day file; its average, in minutes, in `history.json` |
| `frequent` | True when that average is 15 minutes or less |
| `where` / `where28` | Ten counts: which tenth of the route the closest pair was on, each time the verdict was `together` or `bunched`. The first is nearest the first stop |
| `wait` / `wait28` | Two sums over the gaps between consecutive buses, in seconds: the gaps, and their squares. The average wait of a rider arriving at random is the second divided by twice the first. Treat it with care: buses that do not report make the gaps too long |
| `periods28` | The counts above for each part of the day |
| `dayTypes28` | The counts above for `weekday`, `saturday` and `sunday` |
| `weeks` | The counts above for each week listed in the top-level `weeks` (each named by its Monday), up to eight |

`history.json` also has a `network` section: `when` (part of the day, then kind of day, then the
counts), `tiers` (`frequent` and `other`) and `weeks`. Beside the top-level `weeks`,
`weekDays` says how many days of each week are in the record.

### The way of counting has a version

Every day file carries `method`, and `history.json` carries the `method` its totals were made by.
The number goes up whenever the same raw copies would give different numbers. When that happens,
days still inside the relay's three weeks of copies are counted again; older days are published
exactly as they were, listed in `history.json` under `olderMethod`, and left out of every total.

| `method` | What changed |
|---|---|
| 1 | The first record (29 and 30 November 2026 only; since counted again) |
| 2 | Buses between trips are no longer measured as if they were running, and `tripsDue` / `tripsSeen` were added |
| 3 | A day comes out the same whichever hours its runs start at. Against method 2, about three bus-readings a day move between `running` and `setAside` and a few branching directions change `headsign`; no verdict count changes |

A day file also holds `seenTrips`: for each UTC hour that was watched, the trip ids buses reported in it. Where
the ids are whole numbers they are written sorted, as the first id followed by the step to each
next one (`[11715026, 7, 2]` is 11715026, 11715033, 11715035). `tripHours` lists the hours whose
scheduled trips have been counted, which is always one hour behind `hours`.

For the network as a whole, per day:

| Field | Meaning |
|---|---|
| `copies` | Copies of the feed that were used |
| `scheduled` | Trips the timetable had under way, summed over those copies |
| `reporting` | Buses in the feed with a position less than 90 seconds old, summed |
| `onTrip` | Of those, buses on a trip the timetable knows |
| `matched` | Of those, buses on a trip the timetable had under way at that moment |
| `running` | Buses on their path and counted in the gaps, summed |
| `setAside` | Buses on their path but between trips, summed (see above) |
| `directions` | Route directions with a bus reporting, summed |
| `measured`, `even`, `problems` | Verdicts given, verdicts of "even", and all the rest |
| `tripsDue`, `tripsSeen` | Scheduled trips the record covered, and how many of them a bus ever reported |
| `checked`, `checkedSeen`, `cancelled`, `cancelledSeen` | What became of the trips that could be checked against MARTA's cancellations (see above) |

`tripsSeen / tripsDue` is the share of scheduled trips that appeared in the feed. Read every
"long gap" against it: a bus missing from the feed and a bus missing from the road look the same,
and so do a bus that ran without reporting and a trip that did not run, unless MARTA listed it as
cancelled.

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

How much of the scheduled service appeared in the feed each day:

```js
for (const day of history.days) {
    console.log(day.date, Math.round(100 * day.tripsSeen / day.tripsDue) + '%');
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
- **The closest pair decides.** A direction is `even` when its closest pair of buses is about the
  scheduled distance apart, and `spread` or `longGap` only when even its closest pair is far
  apart. A direction with one tight pair and one long gap is counted once, as bunched. Bunching is
  therefore the firm figure, and it does not depend on every bus reporting; the gap figures do.
- **Check `method`.** Days counted different ways are not comparable; see above.
- **You can recount it.** `node tools/history/build.mjs --out somewhere` rebuilds every day the
  relay still has copies for, and gives the published day files byte for byte whether it does so
  in one run or in many. (Days counted before late December 2026 were written without the four
  counts of cancelled trips; recounted, they have them, as noughts.)
- **Infrequent routes are rarely measured.** A verdict needs two buses out in the same direction
  and at least two scheduled trips within 45 minutes.
- **Gaps are distances.** They are compared with the distance the timetable implies. Minutes
  shown on the site assume buses move at timetable speed.
- **Formats can change.** Every file carries a version number, `v`. Check it.

If a number looks wrong, it may be: please
[open an issue](https://github.com/sramireddy2/marta-headway/issues) with the route, the date and
what you expected.
