/*
 * The findings sheet: the few things in the record that someone could act on, each with what it
 * rests on and what it cannot show.
 *
 * What is said, and how much is needed before it is said, is decided in core/brief.js, where it
 * is tested. This file only draws it. A finding that comes back null is left off the sheet.
 */
import { brief, listed, MIN_TO_NAME, MIN_TRIPS_TO_NAME } from './core/brief.js';
import { hoursOf, PERIOD_NAMES } from './core/history.js';
import {
    PERIOD_LABELS, percent, whole, asDate, longDay, withYear, dateRange, hours, esc, splitBar, whereStrip
} from './sheet.js';

const $ = id => document.getElementById(id);
const set = (id, text) => { $(id).textContent = text; };
const show = id => { $(id).hidden = false; };

const PERIOD_LABEL = Object.fromEntries(PERIOD_LABELS);

/** A count said after "about": to the nearest hundred from a thousand up, the nearest ten from a hundred. */
const roughly = number => whole(number >= 1000 ? Math.round(number / 100) * 100 : number >= 100 ? Math.round(number / 10) * 10 : number);

let history = null;
let found = null;

// ---------------------------------------------------------------- the head of the sheet

function renderHead() {
    const { window } = found;
    if (!window.days) {
        set('f-lede', 'Nothing has been recorded yet. A copy of MARTA\'s feed is being kept every two '
            + 'minutes; findings will appear here once there are days to draw them from.');
        set('f-range', 'no days yet');
        return;
    }
    const range = dateRange(window.from, window.to);
    const count = [found.coverage, found.parts, found.tiers, found.directions].filter(Boolean).length;
    set('f-range', range);
    set('f-updated', longDay.format(new Date(history.generatedAt)));
    set('f-lede', (window.days === 1 ? 'On ' : 'From ') + range + ', a copy of MARTA\'s live bus feed was kept every two minutes '
        + 'and compared with MARTA\'s own timetable. '
        + (count ? 'This sheet sets out what in that record is most worth acting on, with what each finding rests on and what it cannot show.'
            : 'There is not yet enough in that record to support a finding.'));

    const days = history.days.slice(-window.days);
    set('fact-days', window.days);
    set('fact-readings', whole(days.reduce((total, day) => total + (day.copies || 0), 0)));
    set('fact-trips', found.coverage ? whole(found.coverage.trips) : '–');
    set('fact-routes', new Set(history.routes.map(route => route.route)).size);

    if (found.thin) {
        show('f-caution');
        set('f-caution', 'Recording began on ' + withYear.format(asDate(window.from)) + '. '
            + (window.days === 1 ? 'One day' : window.days + ' days')
            + ' is a short record: read these as first figures, which will move as more days are added.');
    }
}

// ---------------------------------------------------------------- trips missing from the feed

function renderCoverage() {
    const coverage = found.coverage;
    if (!coverage) return;
    show('coverage-plank');
    set('coverage-claim', coverage.claim);

    const sentences = [];
    if (coverage.perDay) {
        sentences.push('On a day recorded in full, about ' + roughly(coverage.perDay.missing) + ' of '
            + roughly(coverage.perDay.due) + ' scheduled trips did not appear.');
    }
    if (coverage.also) sentences.push(coverage.also);
    set('coverage-also', sentences.join(' '));

    // A column per route, least reported on the left. A fixed scale of 0 to 100%, as on the record.
    const box = $('coverage-bars');
    box.textContent = '';
    const firstHeard = coverage.routes.findIndex(route => route.seen > 0);
    coverage.routes.forEach((route, index) => {
        const column = document.createElement('div');
        const silent = route.seen === 0;
        column.className = 'bar-col' + (silent ? ' silent' : '') + (index < coverage.routes.length / 2 ? ' tip-left' : ' tip-right');
        column.tabIndex = 0;
        column.dataset.tip = 'Route ' + route.route + ': ' + (silent ? 'none' : percent(route.share)) + ' of its '
            + whole(route.trips) + ' scheduled trips appeared' + (silent ? '' : ' (' + whole(route.seen) + ')');
        column.style.setProperty('--n', index);
        const labelled = index === firstHeard || index === coverage.routes.length - 1;
        column.innerHTML = '<span class="bar-val">' + (labelled && !silent ? percent(route.share) : '') + '</span>'
            + '<i style="height:' + (silent ? 0 : Math.max(1, route.share * 100)).toFixed(1) + '%"></i>';
        box.append(column);
    });
    // With no value printed on most columns, the scale is written on two of its lines.
    for (const [at, label] of [[1, 'all trips'], [0.5, 'half']]) {
        const mark = document.createElement('span');
        mark.className = 'axis';
        mark.style.setProperty('--at', at);
        mark.textContent = label;
        box.append(mark);
    }

    set('coverage-caption', 'Each column is a route: the share of its scheduled trips that a bus reported in the feed at '
        + 'any point, least reported on the left.'
        + (coverage.silent.length ? ' The ' + coverage.silent.length + ' marked in red have no column because none of their trips appeared.' : '')
        + (coverage.best.length ? ' The most reported ' + (coverage.best.length === 1 ? 'was route ' : 'were routes ')
            + listed(coverage.best.map(route => route.route)) + '.' : '')
        + (coverage.unlisted ? ' ' + coverage.unlisted + (coverage.unlisted === 1 ? ' route' : ' routes') + ' with fewer than '
            + MIN_TRIPS_TO_NAME + ' scheduled trips ' + (coverage.unlisted === 1 ? 'is' : 'are') + ' not drawn.' : ''));

    const body = $('coverage-table').tBodies[0];
    body.textContent = '';
    for (const route of coverage.routes) {
        const row = body.insertRow();
        row.innerHTML = '<td>' + esc(route.route) + '</td><td>' + whole(route.trips) + '</td><td>' + whole(route.seen)
            + '</td><td>' + percent(route.share) + '</td>';
    }
}

/** Seen, cancelled or neither: only once MARTA's list of cancelled trips has been kept long enough. */
function renderCancellations() {
    const fate = found.cancellations;
    if (!fate || !found.coverage) return;
    show('cancel-figure');
    const parts = [
        ['seen', 'Appeared in the live feed'],
        ['cancelled', 'Cancelled, and no bus appeared'],
        ['unexplained', 'Not listed as cancelled, but no bus appeared']
    ];
    $('cancel-split').innerHTML = '<div class="tier"><span class="split" role="img" aria-label="'
        + esc(parts.map(([name, label]) => label + ' ' + percent(fate.shares[name])).join(', ')) + '">'
        + parts.filter(([name]) => fate[name] > 0).map(([name, label]) =>
            '<i class="fate-' + name + '" style="flex:' + (fate.shares[name] * 1000).toFixed(0) + ' 0 0" tabindex="0" data-tip="'
            + esc(label + ': ' + whole(fate[name]) + ' trips') + '"></i>').join('')
        + '</span><div class="tier-nums">' + parts.map(([name, label]) =>
            '<span><i class="swatch fate-' + name + '"></i><b>' + percent(fate.shares[name]) + '</b>'
            + esc(label[0].toLowerCase() + label.slice(1)) + '</span>').join('')
        + '</div></div>';
    set('cancel-claim', fate.claim + (fate.also ? ' ' + fate.also : ''));
    set('cancel-caption', 'What became of ' + whole(fate.checked) + ' scheduled trips, ' + dateRange(fate.from, fate.to)
        + '. MARTA\'s list of cancelled trips was not being kept before then.'
        + (fate.cancelledSeen ? ' A trip on the list that a bus reported all the same is counted as appeared; there were '
            + whole(fate.cancelledSeen) + '.' : ''));
}

// ---------------------------------------------------------------- when buses bunch

function renderWhen() {
    const parts = found.parts;
    if (!parts) return;
    show('when-plank');
    set('when-claim', parts.claim);
    const per = history.minutesPerCopy;
    $('when-rows').innerHTML = parts.parts.map(part =>
        '<div class="row' + (part === parts.worst ? ' marked' : '') + '">'
        + '<span class="row-name">' + esc(PERIOD_LABEL[part.period] || part.period) + '</span>'
        + splitBar(part.summary, per)
        + '<span class="num">' + percent(part.summary.shares.close) + '</span></div>').join('');
    set('when-caption', 'Over ' + parts.weekdays + ' weekdays.'
        + (parts.parts.length < PERIOD_LABELS.length ? ' A part of the day with too few readings is left out.' : ''));
}

// ---------------------------------------------------------------- frequent routes

function renderTiers() {
    const tiers = found.tiers;
    if (!tiers) return;
    show('tiers-plank');
    set('tiers-claim', tiers.claim);
    const per = history.minutesPerCopy;
    const rows = [
        ['Frequent routes', 'scheduled every ' + tiers.minutes + ' minutes or better', tiers.frequent],
        ['All other routes', 'scheduled less often', tiers.other]
    ];
    $('tiers').innerHTML = rows.map(([name, note, summary]) =>
        '<div class="tier"><div class="tier-name"><b>' + name + '</b><span>' + note + '</span></div>'
        + splitBar(summary, per)
        + '<div class="tier-nums"><span><b>' + percent(summary.shares.close) + '</b> bunched</span><span><b>'
        + percent(summary.shares.even) + '</b> even</span><span><b>' + percent(summary.shares.far)
        + '</b> gapped</span><span>judged for <b>' + hours(summary.measured, per) + '</b></span></div></div>').join('');
}

// ---------------------------------------------------------------- where to look first

function renderRoutes() {
    const directions = found.directions;
    if (!directions) return;
    show('routes-plank');
    set('routes-claim', directions.claim);
    const per = history.minutesPerCopy;
    const count = directions.rows.length;
    const named = MIN_TO_NAME * per / 60;

    set('routes-also', directions.concentration == null || count < 2 ? ''
        : 'The ' + count + ' directions below are ' + percent(directions.concentration) + ' of all the bunching the record saw, '
            + 'out of ' + directions.ofDirections + ' directions with a bus judged.');

    $('worst-rows').innerHTML = directions.rows.map(({ route, summary, where }) => {
        const name = route.headsign ? 'toward ' + route.headsign : 'direction ' + route.direction;
        return '<div class="worst-row" role="row">'
            + '<a class="badge" role="cell" href="./#route=' + encodeURIComponent(route.route) + '" title="Show route '
            + esc(route.route) + ' on the live map">' + esc(route.route) + '</a>'
            + '<span class="worst-name" role="cell"><span>' + esc(name) + '</span>' + (route.frequent ? '<em>frequent</em>' : '') + '</span>'
            + '<span role="cell">' + splitBar(summary, per) + '</span>'
            + '<span class="num" role="cell">' + percent(summary.shares.close) + '</span>'
            + '<span class="num hours" role="cell">' + hours(summary.measured, per) + '</span>'
            + '<span class="worst-where" role="cell">' + (where ? whereStrip(where, route.headsign)
                : '<span class="d-note">Too few bunched readings to say where.</span>') + '</span>'
            + '<span class="worst-words">bunched ' + percent(summary.shares.close) + ' of the ' + hours(summary.measured, per)
            + ' it was judged</span>'
            + '</div>';
    }).join('');

    set('worst-note', directions.eligible + ' directions have been judged for ' + named + ' hours or more. These are the '
        + count + ' bunched for the largest share of that time, where "bunched" adds running together and bunched. '
        + 'A route number opens that route on the live map; every direction is in the record.');

    const where = found.where;
    if (where) {
        show('along-figure');
        $('along').innerHTML = whereStrip(where, 'Last stop');
        set('along-caption', where.claim + ' Each box is a tenth of the route, darker where more of the '
            + whole(where.total) + ' bunched readings were.');
    }
}

// ---------------------------------------------------------------- what only MARTA can answer

function renderAsk() {
    const asks = [];
    const { coverage, parts, tiers, directions } = found;
    if (coverage) {
        const left = found.cancellations;
        const missing = coverage.perDay && (left ? coverage.perDay.due * left.shares.unexplained : coverage.perDay.missing);
        asks.push('Of the scheduled trips that ' + (left ? 'were neither listed as cancelled nor seen in the feed' : 'did not appear in the feed')
            + (missing ? ', about ' + roughly(missing) + ' on a full day' : '') + ', how many ran?');
        if (coverage.silent.length === 1) {
            asks.push('Is route ' + coverage.silent[0].route + ' running? If it is, why do its buses not report to the feed?');
        } else if (coverage.silent.length) {
            asks.push('Are routes ' + listed(coverage.silent.map(route => route.route))
                + ' running? If they are, why do their buses not report to the feed?');
        }
    }
    if (tiers) {
        asks.push('Does MARTA measure the spacing between buses on its frequent routes, as well as whether each bus is on time?');
    }
    if (directions) {
        const routes = [...new Set(directions.rows.map(row => row.route.route))].slice(0, 3);
        asks.push('What is done ' + (parts ? 'in ' + PERIOD_NAMES[parts.worst.period] + ' ' : '') + 'to keep buses apart on '
            + (routes.length === 1 ? 'route ' + routes[0] : 'routes such as ' + listed(routes)) + '?');
    }
    if (!asks.length) return;
    asks.push('Is any figure on this sheet wrong? The copies and the code are public, and a correction will be made and noted.');
    show('ask-plank');
    $('ask').innerHTML = asks.map(text => '<li>' + esc(text) + '</li>').join('');
}

function renderTrust() {
    const { window } = found;
    set('trust-hours', whole(hoursOf(MIN_TO_NAME, history.minutesPerCopy)));
    set('trust-trips', MIN_TRIPS_TO_NAME);
    if (found.thin && window.days) {
        const item = $('trust-days');
        item.hidden = false;
        const plural = (number, word) => number + ' ' + word + (number === 1 ? '' : 's');
        item.innerHTML = '<b>' + esc(plural(window.days, 'day')) + ' is a short record.</b> It holds '
            + esc(plural(window.weekdays, 'weekday')) + ' and ' + esc(plural(window.weekendDays, 'weekend day'))
            + '. One bad afternoon still weighs heavily in it, and a route can look worse or better here than it will over a month.';
    }
}

// ---------------------------------------------------------------- start

async function start() {
    try {
        const response = await fetch('data/history.json', { cache: 'no-cache' });
        if (!response.ok) throw new Error('history.json returned HTTP ' + response.status);
        history = await response.json();
        if (history.v !== 1) throw new Error('history.json is format ' + history.v + ', this page reads 1');
    } catch (error) {
        console.error(error);
        set('f-lede', 'The record could not be loaded. Try reloading the page.');
        return;
    }
    found = brief(history);
    renderHead();
    renderCoverage();
    renderCancellations();
    renderWhen();
    renderTiers();
    renderRoutes();
    renderAsk();
    renderTrust();
}

start();
