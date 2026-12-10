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

## Checking the record against the raw copies

The first two days of the record were recounted from the archived copies before anyone was shown
a number. Four things were wrong, and all four made the buses look worse than they were.

- Route 78 read as bunched for **77%** of a day. Two buses were parked at East Point station,
  257 m and 370 m from the end of the path, just outside the 250 m the end-of-line rule looked
  at. One was listed under a trip that had finished two hours earlier. The feed keeps a bus under
  the trip it has finished until the next one begins, so "is this bus running?" has to be asked
  of the timetable as well as of the map. A third of all "running together" readings had such a
  bus in the pair that decided them. Recounted, route 78 is bunched 21% of the time and the
  network's evenly spaced share went from 72% to 80%.
- A bus at a terminal is rarely quite still. It pulls up to its bay, turns round, moves forward
  when the one in front leaves, and each shuffle of more than 25 m put it back among the running
  buses, a few metres from its neighbour. Route 39 "bunched" in its first tenth and its last.
  At either end of the path, a bus whose trip the timetable does not have running is waiting.
- Of the moving buses 15 to 30 minutes past their trip's scheduled end, **four in ten were
  travelling backwards** along its path: finished, heading back, still listed under the old
  trip. Among buses inside their trip's times it is one reading in a hundred.
- "45% of scheduled trips had a bus reporting" was counted moment by moment. A bus ten minutes
  late spends those ten minutes on a trip the timetable says is over while its next trip has no
  bus, so it is missing twice. Counted trip by trip, the way ghost buses are counted elsewhere,
  **54%** of scheduled trips appeared in the feed, and the more useful finding was underneath:
  11 of 80 routes never appeared at all.
- The copies are meant to be two minutes apart. MARTA republishes its feed every 30 seconds, so
  they are 60, 90, 120, 150 or 240 seconds apart, and a 150-second memory left more than one bus
  in ten with a single sighting, which cannot be told from a parked one. The sighting before is now
  always kept.
- Every run of the recount started cold, so its first copy judged every bus on one sighting. It
  is now shown the last copies of the hour before.
- Routes 187 and 67 go out and come back along one road, so every place on the path is passed
  twice. A bus setting off was as likely to be snapped to the last metres of the path as the
  first, and then seen to travel "backwards". The first time a bus is seen on a trip, where the
  timetable says the trip should be by now decides which pass it is on. And the search for a
  bus's next position reached as far behind it as ahead: harmless at 20 seconds a reading, 3.6 km
  each way at two minutes, which on a 5.6 km loop takes in the other pass.
- The first version of the recount deleted a day's old file before counting it again. Had the
  relay been unreachable at that moment the day would have been gone for good, with the copies
  to rebuild it still sitting in the archive. A second reviewer found that, not me. The old file
  now stays until its replacement is written.
- Readings pile up fast, and "enough readings" was the only test a finding had to pass. Two days
  produced "on weekdays, bunching was most common in the afternoon peak" from one Monday, and a
  week-on-week trend from a Sunday evening and that Monday. Comparisons between kinds of day and
  between weeks now need days as well as readings.
- On the second evening Cloudflare ran the relay's 23:10 and 23:20 firings at 00:00 and 00:10.
  The relay named each copy for when it was due, not when it was taken, so twenty minutes of
  copies were filed fifty minutes early. The recorder threw them out, because each copy carries
  MARTA's own timestamp and a copy more than ten minutes from it is not used. That check was
  written for a feed that had stopped; it caught a clock that was wrong on our side. A batch that
  begins a whole batch late is now dropped, and one that begins a little late is filed under the
  time it was really taken.
- Rebuilding the published record from the raw copies gave every count exactly - if the rebuild
  was split into the same eight runs. In one run, three bus-readings in a day moved between
  "running" and "set aside" and three branching directions changed name. Each run began by
  looking at only the last three copies of the hour before, and a tie between headsigns went to
  whichever bus the engine had met first. Showing each run the whole hour before fixed the
  first and exposed a worse fault on the way: the warm-up was also showing the engine the
  mislabelled copies above, which made the count throw away the ten good copies after them. A
  record anyone is invited to recount has to give the same answer however it is recounted.
- Filing a late batch under its true times left a smaller fault behind. On 2 December the 15:50
  batch began at 15:57 and ran to 16:05 while the 16:00 batch ran beside it. The recorder reads
  the hours in order, so it met 16:00, 16:02 and 16:04 after 16:05, took them for copies it
  already had and counted three as repeats: 717 copies that day, not 720. No reading was wrong
  and the stretch still had a copy every two minutes; what was really lost was 15:50 to 15:57,
  when nothing was taken. A late batch now stops when the next one is due. That day's count is
  left as it stands.
- MARTA's timetable was published to run out on 11 December, and the day before I read what
  would happen. The record job checked that the timetable covered today before doing anything,
  a check written for publishing the site. After midnight on the last day it would have failed
  with two hours of that day still uncounted, and the timetable that could count them would
  be replaced by the next one. The record is about hours already over, so it now asks only
  whether the timetable covers each hour's day. An hour after the timetable's end waits for
  the next timetable as long as the relay keeps its copies, twenty days, not three; an hour
  from before a timetable began still waits only three, since nothing later will cover it.
  Rehearsed on real copies by cutting the timetable short at 8 December: the record stopped
  at midnight, waited, and counted the 9th byte for byte the same when the timetable came back.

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
