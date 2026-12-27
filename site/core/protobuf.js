/*
 * A GTFS-Realtime decoder, by hand: vehicle positions, and which trips are cancelled.
 *
 * The server-side poller uses Google's generated Java bindings. The browser equivalent is a
 * protobuf runtime plus a generated schema - a few hundred kilobytes to read one message type out
 * of a feed this page fetches four times a minute. Protobuf's wire format is small enough that
 * reading the dozen fields actually used takes less code than loading the library would.
 *
 * Everything not listed below is skipped by wire type, which is what makes this forward
 * compatible: a field MARTA starts sending tomorrow is stepped over, not choked on.
 *
 *   FeedMessage      1 header            2 entity (repeated)
 *   FeedHeader       3 timestamp
 *   FeedEntity       1 id                3 trip_update         4 vehicle
 *   TripUpdate       1 trip
 *   VehiclePosition  1 trip   2 position 5 timestamp   8 vehicle
 *   TripDescriptor   1 trip_id   2 start_time   3 start_date   4 schedule_relationship
 *                    5 route_id  6 direction_id
 *   Position         1 latitude  2 longitude  3 bearing  5 speed     (all 32-bit floats)
 *   VehicleDescriptor 1 id
 */

const VARINT = 0;
const FIXED64 = 1;
const LENGTH_DELIMITED = 2;
const FIXED32 = 5;

const utf8 = new TextDecoder('utf-8');

class Reader {
    constructor(bytes, start = 0, end = bytes.length) {
        this.bytes = bytes;
        this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        this.pos = start;
        this.end = end;
    }

    more() {
        return this.pos < this.end;
    }

    /*
     * Multiplication, not bit shifts. JavaScript's shift operators work on 32-bit integers, so
     * `value << 35` silently wraps - and a Unix timestamp in seconds already needs 31 bits. Doubles
     * hold integers exactly up to 2^53, which covers every value this feed carries.
     */
    varint() {
        let result = 0;
        let scale = 1;
        for (let i = 0; i < 10; i++) {
            if (this.pos >= this.end) throw new Error('truncated varint');
            const byte = this.bytes[this.pos++];
            result += (byte & 0x7f) * scale;
            if ((byte & 0x80) === 0) return result;
            scale *= 128;
        }
        throw new Error('varint longer than 10 bytes');
    }

    /** Returns [fieldNumber, wireType]. */
    tag() {
        const key = this.varint();
        return [Math.floor(key / 8), key % 8];
    }

    /** A reader over an embedded message, leaving this one positioned after it. */
    message() {
        const length = this.varint();
        const start = this.pos;
        const end = start + length;
        if (end > this.end) throw new Error('embedded message runs past its parent');
        this.pos = end;
        return new Reader(this.bytes, start, end);
    }

    string() {
        const length = this.varint();
        const end = this.pos + length;
        if (end > this.end) throw new Error('string runs past its message');
        const text = utf8.decode(this.bytes.subarray(this.pos, end));
        this.pos = end;
        return text;
    }

    float() {
        if (this.pos + 4 > this.end) throw new Error('truncated float');
        const value = this.view.getFloat32(this.pos, true);
        this.pos += 4;
        return value;
    }

    skip(wireType) {
        switch (wireType) {
            case VARINT: this.varint(); break;
            case FIXED64: this.pos += 8; break;
            case LENGTH_DELIMITED: {
                // Not `this.pos += this.varint()`: that reads pos, then advances it inside the
                // call, then adds the length to the stale value - landing mid-field.
                const length = this.varint();
                this.pos += length;
                break;
            }
            case FIXED32: this.pos += 4; break;
            default: throw new Error('unsupported wire type ' + wireType);
        }
        if (this.pos > this.end) throw new Error('field runs past its message');
    }
}

function readHeader(reader) {
    let timestamp = 0;
    while (reader.more()) {
        const [field, wire] = reader.tag();
        if (field === 3 && wire === VARINT) timestamp = reader.varint();
        else reader.skip(wire);
    }
    return timestamp;
}

function readTrip(reader) {
    const trip = { tripId: null, routeId: '', directionId: null };
    while (reader.more()) {
        const [field, wire] = reader.tag();
        if (field === 1 && wire === LENGTH_DELIMITED) trip.tripId = reader.string();
        else if (field === 5 && wire === LENGTH_DELIMITED) trip.routeId = reader.string();
        else if (field === 6 && wire === VARINT) trip.directionId = reader.varint();
        else reader.skip(wire);
    }
    return trip;
}

function readPosition(reader) {
    const position = { latitude: NaN, longitude: NaN, bearing: null, speed: null };
    while (reader.more()) {
        const [field, wire] = reader.tag();
        if (wire !== FIXED32) { reader.skip(wire); continue; }
        const value = reader.float();
        if (field === 1) position.latitude = value;
        else if (field === 2) position.longitude = value;
        else if (field === 3) position.bearing = value;
        else if (field === 5) position.speed = value;
    }
    return position;
}

function readDescriptorId(reader) {
    let id = '';
    while (reader.more()) {
        const [field, wire] = reader.tag();
        if (field === 1 && wire === LENGTH_DELIMITED) id = reader.string();
        else reader.skip(wire);
    }
    return id;
}

function readVehicle(reader) {
    const vehicle = { trip: null, position: null, timestamp: 0, descriptorId: '' };
    while (reader.more()) {
        const [field, wire] = reader.tag();
        if (field === 1 && wire === LENGTH_DELIMITED) vehicle.trip = readTrip(reader.message());
        else if (field === 2 && wire === LENGTH_DELIMITED) vehicle.position = readPosition(reader.message());
        else if (field === 5 && wire === VARINT) vehicle.timestamp = reader.varint();
        else if (field === 8 && wire === LENGTH_DELIMITED) vehicle.descriptorId = readDescriptorId(reader.message());
        else reader.skip(wire);
    }
    return vehicle;
}

function readEntity(reader) {
    const entity = { id: '', vehicle: null };
    while (reader.more()) {
        const [field, wire] = reader.tag();
        if (field === 1 && wire === LENGTH_DELIMITED) entity.id = reader.string();
        else if (field === 4 && wire === LENGTH_DELIMITED) entity.vehicle = readVehicle(reader.message());
        else reader.skip(wire);
    }
    return entity;
}

/**
 * Decodes a VehiclePositions feed into plain objects.
 *
 * The filtering rules are the same ones GtfsRealtimeClient.toVehiclePositions applies on the
 * server, in the same order, so the two versions of this project disagree about nothing:
 *
 *   - no GPS fix: skipped, there is nothing to place
 *   - no route: skipped, headway is a per-route idea
 *   - the bus's own timestamp is when the GPS was read; the feed's is only when the file was
 *     assembled, and is used only when the bus's is missing
 *
 * @param {Uint8Array} bytes the raw response body
 * @returns {{timestampMs: number, vehicles: Array}} timestampMs is 0 if the header had none
 */
export function decodeVehiclePositions(bytes) {
    const reader = new Reader(bytes);
    let headerSeconds = 0;
    const entities = [];

    while (reader.more()) {
        const [field, wire] = reader.tag();
        if (field === 1 && wire === LENGTH_DELIMITED) headerSeconds = readHeader(reader.message());
        else if (field === 2 && wire === LENGTH_DELIMITED) entities.push(readEntity(reader.message()));
        else reader.skip(wire);
    }

    const vehicles = [];
    for (const entity of entities) {
        const vehicle = entity.vehicle;
        if (!vehicle || !vehicle.position) continue;

        const { latitude, longitude, bearing, speed } = vehicle.position;
        if (!(latitude >= -90 && latitude <= 90) || !(longitude >= -180 && longitude <= 180)) continue;

        const trip = vehicle.trip || { tripId: null, routeId: '', directionId: null };
        if (!trip.routeId) continue;

        const vehicleId = vehicle.descriptorId || entity.id;
        if (!vehicleId) continue;

        vehicles.push({
            vehicleId,
            routeId: trip.routeId,
            tripId: trip.tripId,
            directionId: trip.directionId,
            latitude,
            longitude,
            bearingDegrees: bearing,
            speedMetersPerSecond: speed,
            timestampMs: (vehicle.timestamp > 0 ? vehicle.timestamp : headerSeconds) * 1000
        });
    }

    return { timestampMs: headerSeconds * 1000, vehicles };
}

// ------------------------------------------------------------------------ cancelled trips

/** TripDescriptor.schedule_relationship for a trip that will not run. */
const CANCELED = 3;

/** The bytes of the trip a feed entity's trip_update is about, or null. */
function tripBytesOf(entity) {
    while (entity.more()) {
        const [field, wire] = entity.tag();
        if (field !== 3 || wire !== LENGTH_DELIMITED) { entity.skip(wire); continue; }
        const update = entity.message();
        while (update.more()) {
            const [inner, innerWire] = update.tag();
            // The trip comes first and the predictions for every stop after it, so stopping here
            // steps over nearly all of the feed without reading it.
            if (inner === 1 && innerWire === LENGTH_DELIMITED) {
                const trip = update.message();
                return trip.bytes.subarray(trip.pos, trip.end);
            }
            update.skip(innerWire);
        }
    }
    return null;
}

/**
 * A TripUpdates feed with everything taken out but its header and each entity's trip: which trip,
 * which day, and whether it is cancelled.
 *
 * MARTA's feed is about 770 KB, nearly all of it arrival predictions; this is about 20 KB. The
 * relay keeps one of these every ten minutes, where the whole feed would not fit in its free
 * storage. The parts kept are MARTA's bytes, copied and not rewritten.
 *
 * Written as one pass over the bytes, without the Reader above. This runs on a free Worker, which
 * is allowed 10 ms of processor time and starts cold each time; a Reader for every trip took most
 * of that.
 *
 * @param {Uint8Array} bytes the raw response body
 * @returns {Uint8Array} still a FeedMessage, readable by decodeCancelledTrips
 * @throws if it is not a feed, so that an error page is never filed as "nothing cancelled"
 */
export function trimTripUpdates(bytes) {
    const size = bytes.length;
    const out = new Uint8Array(size);
    let at = 0;             // where the next byte goes in `out`
    let pos = 0;            // where the next byte comes from in `bytes`
    let headers = 0;

    const varint = () => {
        let result = 0;
        let scale = 1;
        for (let i = 0; i < 10 && pos < size; i++) {
            const byte = bytes[pos++];
            result += (byte & 0x7f) * scale;
            if (byte < 128) return result;
            scale *= 128;
        }
        throw new Error('truncated varint');
    };
    /** Reads one field's key. Leaves `pos` at its contents and `next` just past them. */
    let next = 0;
    const field = end => {
        const key = varint();
        const wire = key % 8;
        if (wire === LENGTH_DELIMITED) { const length = varint(); next = pos + length; }
        else if (wire === VARINT) { varint(); next = pos; }
        else if (wire === FIXED64) next = pos + 8;
        else if (wire === FIXED32) next = pos + 4;
        else throw new Error('unsupported wire type ' + wire);
        if (next > end) throw new Error('field runs past its message');
        return wire === LENGTH_DELIMITED ? (key - wire) / 8 : 0;      // 0: a kind not looked for here
    };
    const sizeOf = length => length < 128 ? 1 : length < 16384 ? 2 : length < 2097152 ? 3 : 4;
    const open = (number, length) => {
        out[at++] = number * 8 + LENGTH_DELIMITED;
        for (; length >= 128; length = Math.floor(length / 128)) out[at++] = (length % 128) | 0x80;
        out[at++] = length;
    };
    const copy = (from, to) => { while (from < to) out[at++] = bytes[from++]; };

    while (pos < size) {
        const outer = field(size);
        const entityEnd = next;
        if (outer === 1) {
            headers++;
            open(1, entityEnd - pos);
            copy(pos, entityEnd);
        } else if (outer === 2) {
            // Into the entity's trip_update, and into that as far as its trip. The predictions
            // for every stop come after the trip, so nearly all of the feed is stepped over.
            let found = false;
            while (!found && pos < entityEnd) {
                const isUpdate = field(entityEnd) === 3;
                const updateEnd = next;
                while (isUpdate && !found && pos < updateEnd) {
                    found = field(updateEnd) === 1;
                    if (found) {
                        const length = next - pos;
                        const update = 1 + sizeOf(length) + length;
                        open(2, 1 + sizeOf(update) + update);
                        open(3, update);
                        open(1, length);
                        copy(pos, next);
                    }
                    pos = next;
                }
                pos = updateEnd;
            }
        }
        pos = entityEnd;
    }
    if (!headers) throw new Error('not a GTFS-realtime feed: it has no header');
    return out.slice(0, at);
}

/**
 * The trips a TripUpdates feed says are cancelled. Reads the whole feed or a trimmed one.
 *
 * `startDate` is the date the feed gives, as "YYYYMMDD". For a trip that leaves after midnight
 * MARTA gives the calendar date, where the timetable files the trip under the day before.
 *
 * @param {Uint8Array} bytes
 * @returns {{timestampMs: number, trips: number, cancelled: Array<{tripId: string, startDate: string}>}}
 *          trips is how many trips the feed spoke of at all
 */
export function decodeCancelledTrips(bytes) {
    const reader = new Reader(bytes);
    let headerSeconds = 0;
    let trips = 0;
    const cancelled = [];
    while (reader.more()) {
        const [field, wire] = reader.tag();
        if (field === 1 && wire === LENGTH_DELIMITED) { headerSeconds = readHeader(reader.message()); continue; }
        if (field !== 2 || wire !== LENGTH_DELIMITED) { reader.skip(wire); continue; }
        const found = tripBytesOf(reader.message());
        if (!found) continue;
        trips++;
        const trip = new Reader(found);
        let tripId = '';
        let startDate = '';
        let relationship = 0;
        while (trip.more()) {
            const [inner, innerWire] = trip.tag();
            if (inner === 1 && innerWire === LENGTH_DELIMITED) tripId = trip.string();
            else if (inner === 3 && innerWire === LENGTH_DELIMITED) startDate = trip.string();
            else if (inner === 4 && innerWire === VARINT) relationship = trip.varint();
            else trip.skip(innerWire);
        }
        if (relationship === CANCELED && tripId) cancelled.push({ tripId, startDate });
    }
    return { timestampMs: headerSeconds * 1000, trips, cancelled };
}
