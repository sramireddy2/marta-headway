/*
 * Collapses repeated measurements of one problem into one alert.
 *
 * A port of dev.headway.api.state.AlertTracker and AlertEpisode. A bunched pair of buses is
 * measured again on every feed update; a list that grew a new row each time would be unreadable
 * within a minute. So an episode OPENS the first time a route reports trouble, ABSORBS every later
 * reading that agrees, and CLOSES when the route recovers or stops reporting.
 *
 * One honest limit that the server version does not have: this lives in a browser tab, so an
 * episode starts when THIS PAGE first saw it. A route that has been bunched for twenty minutes
 * shows as two minutes old to someone who opened the page two minutes ago. The UI words the
 * duration as "at least" for that reason.
 */

import { isAlertable, severity } from './gaps.js';

/**
 * Is `candidate` a more serious reading than `incumbent`?
 *
 * Severity is not a straight line: bunching and gapping run in opposite directions from normal.
 * So this compares severity ranks, and within a rank, distance from a ratio of 1.0.
 */
export function isWorse(candidateStatus, candidateRatio, incumbentStatus, incumbentRatio) {
    const a = severity(candidateStatus);
    const b = severity(incumbentStatus);
    if (a !== b) return a > b;
    if (candidateRatio == null || incumbentRatio == null) return false;
    return Math.abs(candidateRatio - 1.0) > Math.abs(incumbentRatio - 1.0);
}

function opening(route) {
    return {
        id: route.headwayGroup + '@' + route.observedAtMs,
        headwayGroup: route.headwayGroup,
        routeShortName: route.routeShortName,
        routeLongName: route.routeLongName,
        headsign: route.headsign,
        status: route.status,
        worstStatus: route.status,
        ratio: route.headwayRatio,
        worstRatio: route.headwayRatio,
        gapMetres: route.worstGapMetres ?? route.minGapMetres,
        expectedSpacingMetres: route.expectedSpacingMetres,
        scheduledHeadwaySeconds: route.scheduledHeadwaySeconds,
        vehicles: route.worstPairVehicles ? [...route.worstPairVehicles] : [],
        startedAtMs: route.observedAtMs,
        lastSeenAtMs: route.observedAtMs,
        endedAtMs: null,
        readings: 1
    };
}

function absorb(episode, route) {
    const worse = isWorse(route.status, route.headwayRatio, episode.worstStatus, episode.worstRatio);
    return {
        ...episode,
        headsign: route.headsign || episode.headsign,
        status: route.status,
        worstStatus: worse ? route.status : episode.worstStatus,
        ratio: route.headwayRatio,
        worstRatio: worse ? route.headwayRatio : episode.worstRatio,
        gapMetres: route.worstGapMetres ?? route.minGapMetres,
        expectedSpacingMetres: route.expectedSpacingMetres ?? episode.expectedSpacingMetres,
        scheduledHeadwaySeconds: route.scheduledHeadwaySeconds ?? episode.scheduledHeadwaySeconds,
        vehicles: route.worstPairVehicles ? [...route.worstPairVehicles] : episode.vehicles,
        lastSeenAtMs: Math.max(route.observedAtMs, episode.lastSeenAtMs),
        readings: episode.readings + 1
    };
}

export class AlertTracker {
    constructor(historyLimit = 200) {
        this.open = new Map();          // headwayGroup -> episode
        this.history = [];              // closed episodes, newest first
        this.historyLimit = historyLimit;
    }

    /**
     * Feeds one route measurement in.
     *
     * @param {object} route needs headwayGroup, observedAtMs, status and the fields opening() copies
     * @returns {'OPENED'|'ESCALATED'|'CONTINUED'|'CLEARED'|'NONE'}
     */
    observe(route) {
        if (!route || !route.headwayGroup || route.observedAtMs == null) return 'NONE';

        if (!isAlertable(route.status)) {
            return this.close(route.headwayGroup, route.observedAtMs) ? 'CLEARED' : 'NONE';
        }

        const existing = this.open.get(route.headwayGroup);
        if (!existing) {
            this.open.set(route.headwayGroup, opening(route));
            return 'OPENED';
        }
        // An out-of-order reading adds nothing and would drag "current status" backwards.
        if (route.observedAtMs < existing.lastSeenAtMs) return 'CONTINUED';

        const updated = absorb(existing, route);
        this.open.set(route.headwayGroup, updated);
        return updated.worstStatus !== existing.worstStatus ? 'ESCALATED' : 'CONTINUED';
    }

    /**
     * Ends episodes for routes that have stopped reporting.
     *
     * A route that recovers sends an on-schedule reading, which closes its episode through
     * observe(). A route whose buses go out of service sends nothing at all, and without this its
     * episode would sit on the screen forever describing a problem with no buses left in it.
     */
    sweep(nowMs, lingerMs) {
        const closed = [];
        for (const [group, episode] of [...this.open]) {
            if (episode.lastSeenAtMs < nowMs - lingerMs) {
                const ended = this.close(group, episode.lastSeenAtMs);
                if (ended) closed.push(ended);
            }
        }
        return closed;
    }

    close(group, atMs) {
        const episode = this.open.get(group);
        if (!episode) return null;
        this.open.delete(group);
        const ended = { ...episode, endedAtMs: atMs };
        this.history.unshift(ended);
        if (this.history.length > this.historyLimit) this.history.length = this.historyLimit;
        return ended;
    }

    /** Everything currently going wrong, worst first, then longest-running first. */
    openEpisodes() {
        return [...this.open.values()].sort((a, b) =>
            severity(b.worstStatus) - severity(a.worstStatus) || a.startedAtMs - b.startedAtMs);
    }

    recentHistory(limit = 50) {
        return this.history.slice(0, limit);
    }
}

/** How long an episode has run, or ran, in whole seconds. */
export function durationSeconds(episode) {
    const end = episode.endedAtMs != null ? episode.endedAtMs : episode.lastSeenAtMs;
    return Math.floor((end - episode.startedAtMs) / 1000);
}
