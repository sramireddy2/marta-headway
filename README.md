<div align="center">

# 🚌 Headway

**Watches Atlanta's buses in real time and spots when they bunch up.**

If a bus is scheduled every 10 minutes, you shouldn't wait 25 just to watch three pull up together. Headway taps into MARTA's live feed to measure the actual gaps between buses, compares them against the timetable, and instantly paints the problem on a map as it unfolds.

<br/>

![Java](https://img.shields.io/badge/Java_21-ED8B00?style=for-the-badge&logo=openjdk&logoColor=white)
![Apache Kafka](https://img.shields.io/badge/Kafka_4-231F20?style=for-the-badge&logo=apachekafka&logoColor=white)
![Apache Spark](https://img.shields.io/badge/Spark_4.1-E25A1C?style=for-the-badge&logo=apachespark&logoColor=white)
![Spring Boot](https://img.shields.io/badge/Spring_Boot_3-6DB33F?style=for-the-badge&logo=springboot&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-2496ED?style=for-the-badge&logo=docker&logoColor=white)
![Leaflet](https://img.shields.io/badge/Leaflet-199900?style=for-the-badge&logo=leaflet&logoColor=white)

<br/>

![Live map](https://img.shields.io/badge/live_map-once_a_second-0ea5e9?style=flat-square)
![Tests](https://img.shields.io/badge/tests-213_Java_+_115_JS-22c55e?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-a855f7?style=flat-square)
![No API key](https://img.shields.io/badge/MARTA_feed-no_API_key-f59e0b?style=flat-square)

</div>

A learning project. Every claim below was measured on the live MARTA feed, including the times I was wrong.

---

## Tech stack

Each piece is there because a real constraint showed up, not because a tutorial listed it.

| Layer | Tools | What it does |
| :--- | :--- | :--- |
| **Language** | ![Java](https://img.shields.io/badge/Java_21-ED8B00?style=flat-square&logo=openjdk&logoColor=white) Maven wrapper | One JDK. Spark does not support Java 25 yet. |
| **Live feed** | ![GTFS](https://img.shields.io/badge/GTFS--Realtime-005DAA?style=flat-square) Protocol Buffers | ~175 buses, polled every 15 seconds. |
| **Timetable** | ![GTFS](https://img.shields.io/badge/GTFS_static-0F9D58?style=flat-square) Commons CSV | Reconstructs scheduled headway from 2.4 million `stop_times` rows. |
| **Queue** | ![Kafka](https://img.shields.io/badge/Kafka_4.3-231F20?style=flat-square&logo=apachekafka&logoColor=white) KRaft | Durable log keyed **by route**, so buses on the same line stay in order. |
| **Stream** | ![Spark](https://img.shields.io/badge/Spark_4.1-E25A1C?style=flat-square&logo=apachespark&logoColor=white) | Snap GPS onto the route, measure gaps, classify bunching vs gapping. |
| **API** | ![Spring](https://img.shields.io/badge/Spring_Boot_3.5-6DB33F?style=flat-square&logo=springboot&logoColor=white) REST + WebSocket | Turns a history of measurements into "what is true right now." |
| **Map** | ![Leaflet](https://img.shields.io/badge/Leaflet_1.9-199900?style=flat-square&logo=leaflet&logoColor=white) vanilla JS | Three static files. No framework, no bundler. |
| **Run / proof** | ![Docker](https://img.shields.io/badge/Docker-2496ED?style=flat-square&logo=docker&logoColor=white) ![JUnit](https://img.shields.io/badge/JUnit_5-25A162?style=flat-square&logo=junit5&logoColor=white) JMH | Kafka + Spark in Compose. 213 Java tests, 115 JavaScript, plus concurrency benchmarks. |

```
MARTA live feed  →  Kafka (by route)  →  Spark (gaps)  →  Spring Boot  →  Leaflet map
  every ~15s         6 partitions         every 30s       1 snapshot/s     1 Hz dots
```

---

## Why buses bunch

One bus hits a red light and falls a minute behind. It then finds **more** people waiting, boards slower, and falls further behind. The bus behind finds **fewer** people, boards fast, and catches up. Within a few stops they are nose to tail, and behind them is a hole where a bus should have been.

That is **bus bunching**. The fixes only work *while it is happening*, so someone has to see it. **"Headway"** is the gap between consecutive buses — ten-minute headway means a bus every ten minutes.

---

## What you see

A dark map of Atlanta, every bus, updating once a second.

<p>
  <img alt="on schedule" src="https://img.shields.io/badge/on_schedule-22c55e?style=for-the-badge" />
  <img alt="bunched" src="https://img.shields.io/badge/bunched-f97316?style=for-the-badge" />
  <img alt="severe bunching" src="https://img.shields.io/badge/severe_bunching-ef4444?style=for-the-badge" />
  <img alt="gapping" src="https://img.shields.io/badge/a_hole_opened-3b82f6?style=for-the-badge" />
  <img alt="severe gapping" src="https://img.shields.io/badge/severe_gapping-a855f7?style=for-the-badge" />
  <img alt="unknown" src="https://img.shields.io/badge/cannot_say-6b7280?style=for-the-badge" />
</p>

Dots are buses. A **white ring** marks the pair in an actual incident. The side panel lists problems worst-first; click a row to fly to those two buses, or click a bus for route, spacing, and how far it *should* be.

---

## How it works

1. **Ingest** — poll MARTA's GTFS-Realtime protobuf every 15s. About half the polls are duplicates; only a *newer* timestamp replaces what we already have.
2. **Queue** — Kafka keyed by **route**, not bus id. Ordering is per partition, and headway only makes sense among buses on the same line.
3. **Measure** — snap each GPS point onto the route shape (straight-line distance is meaningless on a winding road). Gap = subtraction. Compare the ratio to the timetable: ≤0.5 is bunching, ≥1.5 is a hole.
4. **API** — Spark windows report the same incident many times. The API collapses those into one **episode** that opens, absorbs, and closes.
5. **Map** — one WebSocket, a full snapshot every second (~84 KB). Markers are moved, not rebuilt.

Parked buses at a terminal are excluded (stationary **and** near a route end). Red lights still count — that is how bunching starts.

---

## Run it

**Java 21** (not 25) and **Docker Desktop**. The Maven wrapper downloads itself.

```bash
.\mvnw.cmd clean package          # also runs 213 tests
docker compose up -d              # wait until `docker compose ps` says healthy
```

Then three terminals:

```bash
.\mvnw.cmd -q -pl headway-ingest -am package exec:java -DskipTests
docker compose --profile stream up spark
java -jar headway-api/target/headway-api-0.1.0-SNAPSHOT.jar
```

Open [http://localhost:8080/](http://localhost:8080/). The first minute is empty — each bus has to be seen twice. `curl -s http://localhost:8080/api/status` should show `routes` above zero.

```bash
docker compose --profile stream down
```

Ctrl+C the other terminals. On Windows a leftover Java process will lock jars:

```powershell
Get-CimInstance Win32_Process -Filter "Name='java.exe'" | Where-Object { $_.CommandLine -like "*headway*" } | Stop-Process -Force
```

3 AM looks empty. That is Atlanta asleep, not a bug.

---

## The hosted version (no server, no cost)

Everything above needs Kafka, Spark and two JVMs, which is fine on a laptop and not something to pay for every month. So there is a second way to run Headway, in [`site/`](site/): the same maths, in the browser, served as static files from GitHub Pages.

```
MARTA live feed  →  relay (15s cache)  →  your browser: decode, snap to route, measure gaps  →  map
```

- **The page** is plain HTML, CSS and JavaScript modules. No framework, no build step.
- **The timetable** is boiled down from MARTA's 140 MB zip to about 200 KB by `SiteDataExporter`, which reuses the Java loader. A GitHub Action rebuilds it every day.
- **The relay** exists because MARTA's feed does not send the header that lets a browser read it. [`worker/relay.js`](worker/relay.js) is a ~100-line Cloudflare Worker that fetches the feed, caches it for 15 seconds and adds that header. It can only reach two fixed MARTA URLs.

It adds things a rider wants and a dispatcher does not: pick your route and see its path, a plain-language verdict per direction ("two buses are only 0.3 mi apart; the longest wait is about 24 min"), a phone layout, and a link you can share (`#route=39`).

**Try it locally** — Node 22, nothing to install:

```bash
.\mvnw.cmd -q -pl headway-gtfs compile exec:java "-Dexec.skip=false" "-Dexec.mainClass=dev.headway.gtfs.SiteDataExporter"
npm run dev                       # http://localhost:8788/
npm test                          # 115 tests of the browser-side maths, the relay and the record
```

**Put it online:**

1. `cd worker`, then `npx wrangler login` and `npx wrangler deploy`. Free Cloudflare account. It prints the relay's address.
2. Paste that address plus `/vehiclepositions.pb` into `FEED_URL` in [`site/config.js`](site/config.js). If your Pages address is not `sramireddy2.github.io`, change `ALLOWED_ORIGINS` in [`worker/wrangler.toml`](worker/wrangler.toml) too.
3. In the repository's **Settings → Pages**, set the source to **GitHub Actions**, then push. [`site.yml`](.github/workflows/site.yml) tests, builds the timetable and publishes.

**What it cannot do**, said plainly:

- The live page only knows what it has seen since you opened it. An alert that says "for at least 4 min" means *this tab* has watched it for 4 minutes. Past days come from the record, below, which starts when recording was switched on.
- The free relay allows 100,000 requests a day — roughly 550 hours of people looking at the map.
- On routes with branches or short-turns (2, 3, 20, 23, 26, 71, 89, 121, 140, 180, 193 and a few more) two buses are only compared where their paths share a road, against how often a bus is meant to pass *that place*. Buses on two different branches are not compared at all. When a scheduled trip reaches a place is worked out from a timing curve per path, which is within 77 seconds of MARTA's stop times nine times out of ten, not exact.
- MARTA's live feed lists fewer buses than its timetable says are running: on one Sunday afternoon, 138 buses against 227 scheduled trips under way. A bus that is not in the feed looks exactly like a bus that is not on the road, so a "long gap" can be either.

**The record.** A page with no server cannot remember last Tuesday, so the relay keeps a raw copy of MARTA's feed every two minutes, and a workflow replays those copies through the same engine a few times a day and counts what it finds: for each route and direction, how many two-minute readings were bunched, even or gapped, and how many scheduled trips had a bus reporting at all. The raw copies are deleted after three weeks; the daily counts are kept on the `history` branch and published with the site.

```
relay, every 2 min  →  raw copies (21 days)  →  history.yml: replay, count  →  history branch  →  /data/history.json
```

To switch it on for your own copy: `npx wrangler kv namespace create HISTORY`, put the id it prints into [`worker/wrangler.toml`](worker/wrangler.toml), and deploy the relay again. Everything else runs by itself.

The record has its own sheet on the site, [`record.html`](site/record.html). It shows, day by day, how much of the judged time was evenly spaced and how many scheduled trips had a bus reporting; when bunching happens (part of the day against weekday, Saturday, Sunday); frequent routes against the rest; and one line per route and direction, ranked, which opens to show where along the route the bunching was. It also writes out, in plain sentences, what the record supports saying - and only when both sides of a comparison have enough readings behind them. A direction judged for less than two hours is listed but not ranked.

What is tracked follows what other cities publish: the share of scheduled service that showed up (New York's "service delivered", Chicago's ghost-bus trackers), bunching at a quarter of the scheduled gap (New York's bus report cards), and frequent routes on their own (15 minutes or better). The sums behind an average-wait figure, the measure London uses, are recorded but not shown yet: with part of the fleet not reporting, the gaps are too long by an unknown amount.

**The data is open.** The record, each day in full, the raw copies and the timetable are plain files anyone can fetch, with no key: see [`docs/API.md`](docs/API.md). To help, or to tell us a number is wrong, see [`CONTRIBUTING.md`](CONTRIBUTING.md).

Not affiliated with or endorsed by MARTA.

---

## Layout

```
headway-common     shared types + JSON
headway-gtfs       timetable, shapes, geometry
headway-ingest     MARTA → Kafka
headway-stream     Spark gap maths
headway-api        REST, WebSocket, map
headway-bench      JMH concurrency numbers

site/              the hosted version: static page + the same maths in JavaScript
worker/            Cloudflare Worker that relays MARTA's feed to the browser
tools/             local dev server and the JavaScript tests
```

Spark and Spring Boot live in separate modules because their dependency trees fight. Kafka: `HEADWAY_KAFKA_BOOTSTRAP` (default `localhost:9092`).

---

## Things that actually happened

- Measuring a bus against **itself** 15s earlier reported severe bunching everywhere. Keep the newest reading per bus in the window.
- Two buses "38 m apart" on route 89 were parked at a depot between shifts.
- Live `route_id` `"15"` does not match GTFS `route_id` `26913`. Join on `route_short_name` or you match **zero** rows and nothing fails.
- MARTA's live `direction_id` is 5, 9, 11… never the GTFS 0/1. Real direction comes from the timetable.
- Spark crashed because checkpoints lived on a OneDrive bind mount. Non-atomic renames. Move them off the synced folder.
- Spring Boot in the parent POM downgraded Netty for Spark. A shared BOM is a constraint on every module, not a suggestion.
- I published "93% of pings are duplicates." Measured: **51%**. Corrected everywhere it appeared.
- Route 89 inbound looked like "a bus every 4 minutes". It is two branches, each every 30, leaving different terminals at 07:30 and 07:34. Departure times at different first stops are not a headway. The hosted site first refused to judge those routes, and now asks a question that has an answer: how often is a bus meant to pass *this place*? On the trunk the two branches share, every 15 minutes; on each branch, every 30. The Spark job still uses first-stop departures, and is wrong there.
- Then route 140 read "a bus every 4 minutes". One of its paths drives down the same street twice, and "the nearest point on the path" was the other pass, minutes of running time away. A place on a path is not a point; it is a point and which time round.
- Assuming a bus covers its trip at constant speed misplaces it by four and a half minutes at the 90th percentile of MARTA's own stop times. One 21-number curve per path brings that to 77 seconds.
- The live feed's `route_id` changed from the short name (`"15"`) to the static id (`"29168"`) without notice. Joining through `trip_id` survived it. Joining on route would have matched zero rows again.
- CARTO's dark map tiles started returning an image that says "API KEY REQUIRED". The hosted site uses OpenStreetMap's tiles, darkened with a CSS filter. The local dashboard still points at CARTO.
- Opened in a background tab, the map fit Atlanta into a 0×0 box and chose zoom level 0: the whole planet, every bus under one dot.

JMH on an 8-core Ultra 7: `synchronized` is fastest single-threaded and **slows down** at 8 threads; the lock-free-then-`compute` path used here goes the other way. Run `java -jar headway-bench/target/benchmarks.jar` (~20 min).

---

## Feeds

| Feed | Format |
|---|---|
| [Live vehicle positions](https://gtfs-rt.itsmarta.com/TMGTFSRealTimeWebService/vehicle/vehiclepositions.pb) | GTFS-Realtime protobuf |
| [Scheduled timetable](https://itsmarta.com/google_transit_feed/google_transit.zip) | GTFS static zip |

No API key. The poller will not request faster than once per 15 seconds.

Map tiles: [CARTO](https://carto.com/attributions) in the local dashboard, [OpenStreetMap](https://www.openstreetmap.org/copyright) in the hosted site. Map data: OpenStreetMap contributors.

## License

MIT. MARTA's data is under their own terms.
