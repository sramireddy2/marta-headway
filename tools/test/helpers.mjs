/*
 * Fixtures for the site's tests: a protobuf ENCODER (the site only ships a decoder) and a small
 * invented timetable whose numbers can be checked by hand.
 */

// ---------------------------------------------------------------- protobuf encoder

function varint(value) {
    const bytes = [];
    let rest = value;
    while (rest >= 128) {
        bytes.push((rest % 128) | 0x80);
        rest = Math.floor(rest / 128);
    }
    bytes.push(rest);
    return bytes;
}

const tag = (field, wire) => varint(field * 8 + wire);
const text = new TextEncoder();

export const pb = {
    varintField: (field, value) => [...tag(field, 0), ...varint(value)],
    stringField: (field, value) => {
        const bytes = [...text.encode(value)];
        return [...tag(field, 2), ...varint(bytes.length), ...bytes];
    },
    messageField: (field, body) => [...tag(field, 2), ...varint(body.length), ...body],
    floatField: (field, value) => {
        const buffer = new ArrayBuffer(4);
        new DataView(buffer).setFloat32(0, value, true);
        return [...tag(field, 5), ...new Uint8Array(buffer)];
    }
};

/**
 * Builds a VehiclePositions feed.
 *
 * @param {number} headerSeconds feed timestamp, Unix seconds
 * @param {Array<object>} vehicles { id, tripId, routeId, lat, lon, seconds, speed?, noPosition?, extra? }
 */
export function encodeFeed(headerSeconds, vehicles) {
    const out = [];
    out.push(...pb.messageField(1, [
        ...pb.stringField(1, '2.0'), ...pb.varintField(2, 0), ...pb.varintField(3, headerSeconds)]));
    for (const v of vehicles) {
        const trip = [];
        if (v.tripId != null) trip.push(...pb.stringField(1, v.tripId));
        if (v.routeId) trip.push(...pb.stringField(5, v.routeId));

        const vehicle = [...pb.messageField(1, trip)];
        if (!v.noPosition) {
            const position = [...pb.floatField(1, v.lat), ...pb.floatField(2, v.lon)];
            if (v.speed != null) position.push(...pb.floatField(5, v.speed));
            vehicle.push(...pb.messageField(2, position));
        }
        if (v.seconds) vehicle.push(...pb.varintField(5, v.seconds));
        vehicle.push(...pb.messageField(8, pb.stringField(1, v.id)));
        if (v.extra) vehicle.push(...v.extra);

        out.push(...pb.messageField(2, [
            ...pb.stringField(1, 'entity-' + v.id), ...pb.messageField(4, vehicle)]));
    }
    return new Uint8Array(out);
}

/**
 * Builds a TripUpdates feed: each trip with a dozen stop predictions, as MARTA sends them.
 *
 * @param {number} headerSeconds feed timestamp, Unix seconds
 * @param {Array<{tripId: string, date?: string, cancelled?: boolean}>} trips
 */
export function encodeTripUpdates(headerSeconds, trips) {
    const out = [...pb.messageField(1, [...pb.stringField(1, '2.0'), ...pb.varintField(3, headerSeconds)])];
    for (const { tripId, date, cancelled } of trips) {
        const trip = [...pb.stringField(1, tripId), ...pb.stringField(2, '08:00:00')];
        if (date) trip.push(...pb.stringField(3, date));
        if (cancelled) trip.push(...pb.varintField(4, 3));
        trip.push(...pb.stringField(5, '9001'));
        const update = [...pb.messageField(1, trip)];
        for (let stop = 1; stop <= 12; stop++) {
            update.push(...pb.messageField(2, [...pb.varintField(1, stop), ...pb.stringField(4, 'stop-' + stop),
                ...pb.messageField(2, pb.varintField(2, headerSeconds + stop * 60))]));
        }
        out.push(...pb.messageField(2, [...pb.stringField(1, tripId), ...pb.messageField(3, update)]));
    }
    return new Uint8Array(out);
}

// ---------------------------------------------------------------- an invented timetable

export const BASE_LAT = 33.75;
export const BASE_LON = -84.39;
export const METRES_PER_DEGREE_LAT = 111195.08;

/** Latitude of a point this many metres due north of the base point. */
export const latAt = metres => BASE_LAT + metres / METRES_PER_DEGREE_LAT;

function deltas(values, scale) {
    let previous = 0;
    return values.map(v => {
        const rounded = Math.round(v * scale);
        const delta = rounded - previous;
        previous = rounded;
        return delta;
    });
}

/**
 * One route, "X", running 10 km due north (direction 0, shape N) and back (direction 1, shape S).
 *
 *   weekdays  (service WK)  every 10 minutes, 06:00 to 25:00   - runs past midnight on purpose
 *   Saturdays (service SA)  every 30 minutes, 06:00 to 22:00
 *   Sundays                 nothing
 *   2026-07-04, a Saturday: SA removed, holiday service HOL added, every 60 minutes
 *
 * Every trip takes 2,000 seconds to cover 10,000 m, so the timetable speed is exactly 5 m/s and
 * correctly spaced buses are 3,000 m apart on a weekday.
 */
export function tinyFeed() {
    const points = [0, 2500, 5000, 7500, 10000];
    const north = { lat: points.map(latAt), lon: points.map(() => BASE_LON), d: points };
    const south = { lat: [...north.lat].reverse(), lon: north.lon, d: points };
    const shapesJson = {
        v: 1, degreeScale: 1e6, distanceScale: 10, toleranceMetres: 2.5,
        shapes: Object.fromEntries(Object.entries({ N: north, S: south }).map(([id, s]) =>
            [id, { lat: deltas(s.lat, 1e6), lon: deltas(s.lon, 1e6), d: deltas(s.d, 10) }]))
    };

    const patterns = [];
    const ids = [];
    const p = [];
    const s = [];
    const e = [];
    let nextId = 1000;
    const add = (direction, shapeId, serviceId, headsign, from, to, every) => {
        const pattern = patterns.push([0, direction, shapeId, serviceId, headsign]) - 1;
        for (let start = from; start <= to; start += every) {
            ids.push(nextId++);
            p.push(pattern);
            s.push(start);
            e.push(start + 2000);
        }
    };
    for (const [direction, shapeId, headsign] of [[0, 'N', 'Northside'], [1, 'S', 'Southside']]) {
        add(direction, shapeId, 'WK', headsign, 6 * 3600, 25 * 3600, 600);
        add(direction, shapeId, 'SA', headsign, 6 * 3600, 22 * 3600, 1800);
        add(direction, shapeId, 'HOL', headsign, 6 * 3600, 22 * 3600, 3600);
    }

    const timetableJson = {
        v: 1,
        generatedAt: '2026-06-01T00:00:00Z',
        feedLastModified: '2026-06-01T00:00:00Z',
        validFrom: '20260601',
        validTo: '20261231',
        routes: [{ i: '9001', s: 'X', l: 'Example Street', c: '367AA8' }],
        patterns,
        trips: { numericIds: true, id: deltas(ids, 1), p, s, e },
        calendar: {
            permissive: false,
            weekly: [
                ['HOL', 0, '20260601', '20261231'],
                ['SA', 1 << 5, '20260601', '20261231'],
                ['WK', 0b11111, '20260601', '20261231']
            ],
            added: { '20260704': ['HOL'] },
            removed: { '20260704': ['SA'] }
        }
    };
    // Ids run 1000-1114 northbound weekday, then Saturday and holiday, then 1165 onwards southbound.
    return { shapesJson, timetableJson };
}

/** Unix seconds for a wall-clock time in Atlanta during daylight time (UTC-4). */
export const edt = isoLocal => Date.parse(isoLocal + '-04:00') / 1000;
