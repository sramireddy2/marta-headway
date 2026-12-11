/*
 * Drawing shared by the sheets that read the record: record.html and findings.html.
 *
 * Small things both pages must do the same way - how a share is printed, how readings become
 * hours, how a date is written so it does not shift with the reader's time zone, and the one
 * bar that splits judged time into its five states. No arithmetic about the record lives here;
 * that is in core/history.js and core/brief.js, where it is tested.
 */
import { hoursOf } from './core/history.js';

/** The five verdicts: the field in a summary's shares, its colour class, and its name. */
export const STATES = [
    ['together', 'severe-bunching', 'Running together'],
    ['bunched', 'bunching', 'Bunched'],
    ['even', 'on-schedule', 'Evenly spaced'],
    ['spread', 'gapping', 'Spread out'],
    ['longGap', 'severe-gapping', 'Long gap']
];

export const PERIOD_LABELS = [
    ['am', '6 to 9 AM'], ['midday', '9 AM to 3 PM'], ['pm', '3 to 7 PM'], ['evening', '7 PM to midnight'], ['night', 'Midnight to 6 AM']
];
export const DAY_TYPE_LABELS = [['weekday', 'Weekdays'], ['saturday', 'Saturdays'], ['sunday', 'Sundays']];

export const percent = share => share == null ? '–' : Math.round(share * 100) + '%';
export const whole = number => Math.round(number).toLocaleString('en-US');

/** "2026-11-29" as a date that does not shift with the reader's time zone. */
export const asDate = text => new Date(text + 'T12:00:00Z');
export const dayMonth = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', day: 'numeric', month: 'short' });
export const longDay = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' });
export const withYear = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });

/** "29 Nov to 10 Dec 2026", or the one day when both ends are the same. */
export function dateRange(from, to) {
    return from === to ? withYear.format(asDate(from)) : dayMonth.format(asDate(from)) + ' to ' + withYear.format(asDate(to));
}

/** Readings as "<1 h", "4.5 h" or "152 h". */
export function hours(readings, minutesPerCopy) {
    const value = hoursOf(readings, minutesPerCopy);
    if (value < 1) return '<1 h';
    return value < 10 ? value.toFixed(1).replace(/\.0$/, '') + ' h' : whole(value) + ' h';
}

export function esc(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** The share of judged time in each state, as one bar split in up to five. */
export function splitBar(summary, per) {
    if (!summary.shares || !summary.judged) {
        return '<span class="split too-little" role="img" aria-label="Too little to judge"></span>';
    }
    const parts = STATES.filter(([field]) => summary.shares[field] > 0);
    const said = parts.map(([field, , label]) => label + ' ' + percent(summary.shares[field])).join(', ');
    return '<span class="split" role="img" aria-label="' + esc(said) + '">'
        + parts.map(([field, css, label]) =>
            '<i class="' + css + '" style="flex:' + (summary.shares[field] * 1000).toFixed(0) + ' 0 0" data-tip="'
            + esc(label + ': ' + percent(summary.shares[field]) + ' of judged time, about '
                + hours(summary.shares[field] * summary.measured, per)) + '" tabindex="0"></i>').join('')
        + '</span>';
}

/**
 * Ten stretches of a route, first stop on the left, darker where more of the bunching was.
 *
 * @param {{shares: number[]}} where from whereBunched()
 * @param {string} [lastStop] what to call the far end
 */
export function whereStrip(where, lastStop) {
    const most = Math.max(...where.shares);
    return '<div class="strip" role="img" aria-label="Where along the route the bunching was">'
        + where.shares.map((share, i) => '<i style="--depth:' + (share / most).toFixed(2)
            + '" tabindex="0" data-tip="' + esc(percent(share) + ' of bunched readings were ' + (i * 10) + ' to ' + (i * 10 + 10)
            + '% of the way along') + '"></i>').join('')
        + '</div><div class="strip-ends"><span>First stop</span><span>' + esc(lastStop || 'Last stop') + '</span></div>';
}
