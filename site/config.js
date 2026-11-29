/*
 * The one thing that differs between your deployment and anyone else's.
 *
 * A browser cannot read MARTA's feed directly: the feed does not send the cross-origin header that
 * would allow it. So the page reads it through a small relay (see worker/relay.js) that fetches
 * the feed, caches it for 15 seconds and adds that header.
 *
 * After deploying the relay, paste its address here, ending in /vehiclepositions.pb:
 *
 *   export const FEED_URL = 'https://headway-relay.YOUR-NAME.workers.dev/vehiclepositions.pb';
 *
 * On your own machine (`npm run dev`) this address is not used: the local dev server plays the
 * relay's part, because the relay only lets the published site read it.
 */
export const FEED_URL = 'https://headway-relay.sramireddy2.workers.dev/vehiclepositions.pb';

/**
 * How often the page asks the relay for the feed.
 *
 * MARTA republishes its feed about every 30 seconds, so asking much faster than this mostly
 * fetches the same bytes again - and every request counts against the relay's free allowance of
 * 100,000 a day. At 20 seconds that allowance is roughly 550 hours of people looking at the map
 * per day. Raise this number if the site ever gets close to it.
 */
export const POLL_SECONDS = 20;

/**
 * Where the background map comes from.
 *
 * OpenStreetMap's own tile server needs no account or key, which is why it is the default. It is
 * run by volunteers for modest use: fine for a community site, not for something with heavy
 * traffic. If this site grows, switch to a provider with a free keyed tier and put its URL here.
 * The tiles are light-coloured; style.css darkens them so the status colours stand out.
 */
export const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
export const TILE_ATTRIBUTION =
    '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
