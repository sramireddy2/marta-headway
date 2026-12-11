<div align="center">

# Headway

**How evenly Atlanta's buses are spaced: measured live, recorded over time, published as open data.**

[**Live map**](https://sramireddy2.github.io/marta-headway/) &nbsp;·&nbsp;
[**The record**](https://sramireddy2.github.io/marta-headway/record.html) &nbsp;·&nbsp;
[**Findings**](https://sramireddy2.github.io/marta-headway/findings.html) &nbsp;·&nbsp;
[**Method**](https://sramireddy2.github.io/marta-headway/#method) &nbsp;·&nbsp;
[**Open data**](docs/API.md)

[![Publish site](https://github.com/sramireddy2/marta-headway/actions/workflows/site.yml/badge.svg)](https://github.com/sramireddy2/marta-headway/actions/workflows/site.yml)
[![Record history](https://github.com/sramireddy2/marta-headway/actions/workflows/history.yml/badge.svg)](https://github.com/sramireddy2/marta-headway/actions/workflows/history.yml)
![Tests](https://img.shields.io/badge/tests-213_Java_%2B_179_JavaScript-14233f?style=flat-square)
[![Data](https://img.shields.io/badge/data-open%2C_no_key-178f63?style=flat-square)](docs/API.md)
[![License](https://img.shields.io/badge/license-MIT-d8381c?style=flat-square)](LICENSE)

<br/>

<a href="https://sramireddy2.github.io/marta-headway/">
  <img src="docs/img/live-map.jpg" alt="The Headway live map: every MARTA bus reporting, coloured by how evenly its route is spaced, beside a panel of headline figures and current problems" width="100%">
</a>

</div>

## Why spacing

A bus scheduled every 10 minutes should not leave you waiting 25, only for three to arrive together. One bus falls a minute behind, finds more people waiting, and falls further behind; the bus after it finds fewer and catches up. That is bunching, and it happens to buses that are individually close to on time.

On a frequent route nobody reads a timetable, so the gap between buses *is* the service. Headway measures that gap for every MARTA bus route, compares it with the gap the timetable implies, and shows the result.

## What it does

| Part | What you get |
| :--- | :--- |
| **[Live map](https://sramireddy2.github.io/marta-headway/)** | Every bus reporting to MARTA's feed, coloured by how its route is spaced. Pick a route for a plain-language verdict per direction. Updates every 20 seconds. |
| **[The record](https://sramireddy2.github.io/marta-headway/record.html)** | What the buses were doing on past days: evenly spaced time, bunching by time of day, frequent routes against the rest, how many scheduled trips appeared in MARTA's feed, and every route and direction ranked. |
| **[Findings](https://sramireddy2.github.io/marta-headway/findings.html)** | The few things in the record that someone could act on: trips and routes missing from the live feed, when buses bunch, frequent routes against the rest, and the directions to look at first. Each comes with what it rests on, what the record cannot tell, and the question it leaves for MARTA. A route is named only after 20 hours of being judged. |
| **[Open data](docs/API.md)** | The record, each day in full, raw copies of the feed and the timetable, as plain files. No key, no sign-up. |

## How it measures

1. **Locate.** Read MARTA's live vehicle feed, match each bus to its scheduled trip, and snap its position onto that trip's path.
2. **Measure.** Order the buses on each route and direction along the road. The distance to the bus ahead is the gap. Buses between trips are left out: on a break at the end of the line, parked after their trip is over, or driving back. On routes with branches, buses are compared only where their paths share a road.
3. **Compare.** From the timetable, work out how far apart buses are meant to be at that place and hour. Observed gap divided by scheduled gap is the ratio.
4. **Classify.** The tightest pair on a route decides its state.

| Observed gap ÷ scheduled gap | State | What a rider sees |
| :--- | :--- | :--- |
| ¼ or less | Running together | Two buses arrive almost at once |
| ¼ to ½ | Bunched | The second bus is close behind the first |
| ½ to 1½ | Evenly spaced | About what the timetable says |
| 1½ to 2½ | Spread out | A noticeably longer wait |
| 2½ or more | Long gap | At least two and a half times the scheduled wait |

The full method, with its settings and figures, is on the site under [Method](https://sramireddy2.github.io/marta-headway/#method).

## How it runs

No server, no database and no API key. The whole calculation runs in the visitor's browser; everything else is static files and two scheduled jobs, all on free tiers.

```mermaid
flowchart TD
    feed["MARTA live feed"] --> relay["Relay: Cloudflare Worker, 15 s cache"]
    gtfs["MARTA timetable"] --> build["GitHub Actions: daily build"]

    relay -- "every 20 s" --> browser["Your browser: snap, measure, classify"]
    relay -- "copy every 2 min" --> archive[("Archive, kept 21 days")]
    archive --> replay["GitHub Actions: replay and count, every 3 h"]
    replay --> history["history branch: one file per day"]
    history --> build
    build --> pages["GitHub Pages"]
    pages --> browser
    browser --> map["Live map"]
    pages --> record["Record page and open data"]
```

The record is made by replaying the archived copies through the same engine the live map runs, so a figure on the record page and a colour on the map come from one piece of code: [`site/core/`](site/core/).

It keeps itself up to date. The relay starts the record job every three hours, each run that adds to the record republishes the site, and the publish job counts any hours the record is behind before it deploys. Every day's file carries the version of the method that counted it, so a change to the method recounts the days the archive still covers instead of mixing old numbers with new.

## Quick start

Node 22. Java 21 is needed once, to build the timetable from MARTA's published feed.

```bash
./mvnw -q -pl headway-gtfs compile exec:java "-Dexec.skip=false" "-Dexec.mainClass=dev.headway.gtfs.SiteDataExporter"
npm run dev        # http://localhost:8788/ against MARTA's live feed
npm test           # 179 tests: the calculation, the relay, the record and the findings
```

On Windows use `.\mvnw.cmd` in place of `./mvnw`.

<details>
<summary><b>Run your own copy</b></summary>

<br/>

1. **Relay.** `cd worker`, then `npx wrangler login` and `npx wrangler deploy` on a free Cloudflare account. It prints the relay's address.
2. **Point the site at it.** Put that address plus `/vehiclepositions.pb` into `FEED_URL` in [`site/config.js`](site/config.js), and your Pages origin into `ALLOWED_ORIGINS` in [`worker/wrangler.toml`](worker/wrangler.toml).
3. **Publish.** In the repository's Settings → Pages, set the source to GitHub Actions, then push. [`site.yml`](.github/workflows/site.yml) tests, builds the timetable and publishes, and rebuilds daily.
4. **Record.** `npx wrangler kv namespace create HISTORY`, put the id it prints into `worker/wrangler.toml`, and deploy the relay again. [`history.yml`](.github/workflows/history.yml) does the rest. If GitHub's scheduler does not start that workflow for you, give the relay a token so it can: see `GITHUB_REPO` in `worker/wrangler.toml`.

</details>

## Accuracy and limits

- **A missing bus and an unreported bus look the same.** In the first days recorded, about half of MARTA's scheduled trips appeared in its feed and eleven routes never did, so a long gap may be a bus that is on the road but not in the feed. The record publishes how many scheduled trips appeared, per route, so every gap can be read against it. Bunching is the firmer reading: two buses seen close together are close together.
- **The feed lists buses under trips they have finished.** A bus is measured only while the timetable has its trip running or it is plainly still moving forward along the route. The rules, and what was measured to set them, are in the [engineering notes](docs/NOTES.md).
- **Gaps are distances.** Minutes shown assume buses move at timetable speed.
- **Infrequent routes are rarely judged.** A verdict needs two buses out in the same direction and two scheduled trips within 45 minutes.
- **Short records mislead.** A direction judged for less than two hours is listed but never ranked, and a finding is written only when both sides of the comparison have enough readings and enough days behind them.
- **Raw copies are kept for three weeks.** A day can be recounted with a better method only inside that window. Older days are published as they were and left out of the totals.
- **A day is judged only against a timetable published for it.** When MARTA's timetable runs out before the next one is posted, the site is not republished, the map says its timetable is out of date, and the record waits. Copies keep being taken, and the waiting hours are counted when the new timetable arrives, for up to twenty days.

### How it is checked

- **Tests.** 179 JavaScript and 213 Java tests. Those for the calculation use invented buses whose right answer is arithmetic.
- **A recount from the raw copies.** The record's first days were counted again from the archived feed by a separate script, and copies used and buses reporting matched exactly. Rebuilt with the project's own tools, the day files come out byte for byte the same whether that is done in one run or many.
- **What the recount changed.** It showed parked and finished buses being measured as if they were running: a third of "running together" readings had one in the deciding pair. With those left out, evenly spaced time went from 72% to 80%, and the two days were recounted before any figure was quoted.

What went wrong along the way, and what it taught, is in the [engineering notes](docs/NOTES.md).

## The streaming pipeline

Headway began as a streaming system, and that implementation is still here: MARTA's feed into Kafka keyed by route, gaps measured in Spark Structured Streaming, and a Spring Boot service that turns measurements into incidents for a live dashboard.

![Java](https://img.shields.io/badge/Java_21-14233f?style=flat-square&logo=openjdk&logoColor=white)
![Kafka](https://img.shields.io/badge/Kafka_4-14233f?style=flat-square&logo=apachekafka&logoColor=white)
![Spark](https://img.shields.io/badge/Spark_4.1-14233f?style=flat-square&logo=apachespark&logoColor=white)
![Spring Boot](https://img.shields.io/badge/Spring_Boot_3.5-14233f?style=flat-square&logo=springboot&logoColor=white)
![Docker](https://img.shields.io/badge/Docker_Compose-14233f?style=flat-square&logo=docker&logoColor=white)

<details>
<summary><b>Run the pipeline</b></summary>

<br/>

Java 21 and Docker Desktop.

```bash
./mvnw clean package              # also runs 213 tests
docker compose up -d              # wait until `docker compose ps` says healthy
```

Then, in three terminals:

```bash
./mvnw -q -pl headway-ingest -am package exec:java -DskipTests
docker compose --profile stream up spark
java -jar headway-api/target/headway-api-0.1.0-SNAPSHOT.jar
```

Open <http://localhost:8080/>. The first minute is empty, because each bus has to be seen twice. Stop it with `docker compose --profile stream down`.

The pipeline measures scheduled frequency from first-stop departures, which is wrong on routes with branches; the hosted site is the reference for the method.

</details>

## Repository

```
site/              the hosted site; site/core/ is the calculation, with no DOM or network in it
worker/            the Cloudflare Worker: feed relay and archive
tools/             the record tools, a local dev server and the JavaScript tests
docs/              the data reference and the engineering notes
headway-gtfs/      reads MARTA's timetable and exports it for the browser
headway-*/         the streaming pipeline: ingest, stream, api, common, bench
```

## Data sources

| Source | Format |
| :--- | :--- |
| [MARTA live vehicle positions](https://gtfs-rt.itsmarta.com/TMGTFSRealTimeWebService/vehicle/vehiclepositions.pb) | GTFS-realtime |
| [MARTA scheduled timetable](https://itsmarta.com/google_transit_feed/google_transit.zip) | GTFS |
| [OpenStreetMap](https://www.openstreetmap.org/copyright) | Map tiles and map data |

MARTA's feeds need no key. The relay never asks MARTA for the same feed more than once in 15 seconds, however many people have the map open.

## Contributing

Corrections are the most valuable contribution: if the map or the record is wrong, [open an issue](https://github.com/sramireddy2/marta-headway/issues/new/choose) with the route, the time and what you saw. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). MARTA's data is under MARTA's own terms.

Headway is an independent project. It is not affiliated with or endorsed by MARTA.
