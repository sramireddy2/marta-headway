# Engineering notes

Things that went wrong while building Headway, and what each one taught. Every number here was
measured on MARTA's live feed or its published timetable.

## Reading the feed

- Measuring a bus against **itself** 15 seconds earlier reported severe bunching everywhere. Keep
  only the newest reading per bus in the window.
- Two buses "38 m apart" on route 89 were parked at a depot between shifts. A bus standing still
  near the end of its path is on a break, not half of a bunch.
- Live `route_id` `"15"` did not match GTFS `route_id` `26913`. Join on `route_short_name` or
  you match **zero** rows and nothing fails.
- Later the live feed's `route_id` changed from the short name (`"15"`) to the static id
  (`"29168"`) without notice. Joining through `trip_id` survived it. Joining on route would have
  matched zero rows again.
- MARTA's live `direction_id` is 5, 9, 11 and so on, never the GTFS 0 or 1. Real direction comes
  from the timetable.
- I published "93% of pings are duplicates." Measured: **51%**. Corrected everywhere it appeared.
- MARTA's live feed lists fewer buses than its timetable says are running: on one Sunday
  afternoon, 138 buses against 227 scheduled trips under way. A bus that is not in the feed looks
  exactly like a bus that is not on the road.

## Working out what "scheduled" means

- Route 89 inbound looked like "a bus every 4 minutes". It is two branches, each every 30,
  leaving different terminals at 07:30 and 07:34. Departure times at different first stops are
  not a headway. The site now asks a question that has an answer: how often is a bus meant to
  pass *this place*? On the trunk the two branches share, every 15 minutes; on each branch,
  every 30. The Spark job still uses first-stop departures, and is wrong there.
- Then route 140 read "a bus every 4 minutes". One of its paths drives down the same street
  twice, and "the nearest point on the path" was the other pass, minutes of running time away.
  A place on a path is not a point; it is a point and which time round.
- Assuming a bus covers its trip at constant speed misplaces it by four and a half minutes at
  the 90th percentile of MARTA's own stop times. One 21-number curve per path brings that to
  77 seconds.
- On a Sunday afternoon route 2's two paths pass one stop alternately 6 and 15 minutes apart.
  The middle gap of that list is 6, and against "every 6 minutes" the scheduled 15-minute wait
  reads as a severe gap. Averaging each gap with its neighbour gives what anyone would call that
  service: a bus about every 10 minutes.

## Running it

- Spark crashed because checkpoints lived on a OneDrive bind mount. Non-atomic renames. Move
  them off the synced folder.
- Spring Boot in the parent POM downgraded Netty for Spark. A shared BOM is a constraint on
  every module, not a suggestion. Spark and Spring Boot live in separate modules because their
  dependency trees fight.
- CARTO's dark map tiles started returning an image that says "API KEY REQUIRED". The hosted
  site uses OpenStreetMap's tiles, toned down with a CSS filter. The local dashboard still
  points at CARTO.
- Opened in a background tab, the map fit Atlanta into a 0×0 box and chose zoom level 0: the
  whole planet, every bus under one dot.
- The old "spread out" blue and "long gap" purple were 3.7 apart (OKLab) under red-green colour
  blindness: the same colour to roughly one man in twelve. The palette is now checked with a
  simulation, and every state also has a name and a glyph.

## Concurrency

JMH on an 8-core Ultra 7: `synchronized` is fastest single-threaded and **slows down** at 8
threads; the lock-free-then-`compute` path used in the API goes the other way. Run
`java -jar headway-bench/target/benchmarks.jar` (about 20 minutes).

## Why each piece of the streaming pipeline is there

| Layer | Tools | Reason |
| :--- | :--- | :--- |
| Language | Java 21, Maven wrapper | One JDK. Spark does not support Java 25 yet. |
| Live feed | GTFS-Realtime, Protocol Buffers | About 175 buses, polled every 15 seconds. |
| Timetable | GTFS static, Commons CSV | Reconstructs scheduled headway from 2.4 million `stop_times` rows. |
| Queue | Kafka 4.3 (KRaft) | Durable log keyed **by route**, so buses on the same line stay in order. |
| Stream | Spark 4.1 | Snap GPS onto the route, measure gaps, classify. |
| API | Spring Boot 3.5, REST and WebSocket | Turns a history of measurements into "what is true right now". |
| Map | Leaflet 1.9, plain JavaScript | Three static files. No framework, no bundler. |
| Proof | JUnit 5, JMH | 213 Java tests, plus concurrency benchmarks. |
