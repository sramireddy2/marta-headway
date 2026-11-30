/*
 * The record page: past days, drawn from data/history.json.
 *
 * The file is small and already added up (tools/history/rollup.mjs), so this is one fetch and
 * some drawing. The arithmetic that could be got wrong - what a share is a share OF, what is too
 * little to rank, what the record supports saying - lives in core/history.js, where it is tested.
 */
import {
    rankRoutes, summarise, dayShares, totals, hoursOf, whereBunched, findings,
    MIN_MEASURED, MIN_TRIPS
} from './core/history.js';

const $ = id => document.getElementById(id);
const set = (id, text) => { $(id).textContent = text; };

const STATES = [
    ['together', 'severe-bunching', 'Running together'],
    ['bunched', 'bunching', 'Bunched'],
    ['even', 'on-schedule', 'Evenly spaced'],
    ['spread', 'gapping', 'Spread out'],
    ['longGap', 'severe-gapping', 'Long gap']
];

const PERIOD_LABELS = [
    ['am', '6 to 9 AM'], ['midday', '9 AM to 3 PM'], ['pm', '3 to 7 PM'], ['evening', '7 PM to midnight'], ['night', 'Midnight to 6 AM']
];
const DAY_TYPE_LABELS = [['weekday', 'Weekdays'], ['saturday', 'Saturdays'], ['sunday', 'Sundays']];

const percent = share => share == null ? '–' : Math.round(share * 100) + '%';
const whole = number => Math.round(number).toLocaleString('en-US');

/** "2026-11-29" as a date that does not shift with the reader's time zone. */
const asDate = text => new Date(text + 'T12:00:00Z');
const dayMonth = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', day: 'numeric', month: 'short' });
const longDay = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' });
const withYear = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });

function hours(readings, minutesPerCopy) {
    const value = hoursOf(readings, minutesPerCopy);
    if (value < 1) return '<1 h';
    return value < 10 ? value.toFixed(1).replace(/\.0$/, '') + ' h' : whole(value) + ' h';
}

function esc(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

let history = null;
const choice = { window: 'last28', period: 'all', sort: 'bunched', tier: 'all', when: 'close' };
const open = new Set();         // route directions whose detail is showing

// ---------------------------------------------------------------- the head of the sheet

function renderHead() {
    const days = history.days;
    if (!days.length) {
        set('rec-lede', 'Nothing has been recorded yet. A copy of MARTA\'s feed is being kept every two '
            + 'minutes, and the record is added to several times a day; the first day will appear here soon.');
        set('rec-range', 'no days yet');
        return;
    }
    const all = totals(days);
    const oneDay = history.to === history.from;
    const range = oneDay ? withYear.format(asDate(history.from))
        : dayMonth.format(asDate(history.from)) + ' to ' + withYear.format(asDate(history.to));
    set('rec-range', range);
    set('rec-updated', longDay.format(new Date(history.generatedAt)));

    set('rec-lede', (oneDay ? 'On ' : 'From ') + range + ', in the readings where a route could be judged, its buses were '
        + 'evenly spaced ' + percent(all.even) + ' of the time.'
        + (all.reporting == null ? '' : ' Over the same ' + (oneDay ? 'hours ' : 'days ')
            + percent(all.reporting) + ' of scheduled trips appeared in MARTA\'s feed.'));

    const ranked = rankRoutes(history.routes, { window: 'last28' }).filter(row => row.ranked).length;
    set('fact-days', days.length);
    set('fact-hours', whole(all.hours) + ' of ' + whole(days.length * 24));
    set('fact-readings', whole(all.copies));
    set('fact-ranked', ranked + ' of ' + history.routes.length);

    if (days.length < 7) {
        const caution = $('rec-caution');
        caution.hidden = false;
        caution.textContent = 'Recording began on ' + withYear.format(asDate(history.from)) + '. With '
            + (days.length === 1 ? 'one day' : days.length + ' days')
            + ' so far, treat every figure on this sheet as a first look, not a finding.';
    }
}

// ---------------------------------------------------------------- what the record says

function renderFindings() {
    const list = findings(history);
    $('findings-plank').hidden = !list.length;
    $('findings').innerHTML = list.map(item => '<li>' + esc(item.text) + '</li>').join('');
}

// ---------------------------------------------------------------- day by day

/*
 * A column per day, on a fixed scale of 0 to 100%.
 *
 * Fixed, because both charts are shares: a scale that stretched to fit the data would make the
 * difference between 71% and 74% look like a collapse. Each column says its own value when
 * pointed at or tabbed to; with a fortnight or less every value is also printed, and with more,
 * only the latest - a number on every one of 28 columns is a wall, not a label.
 */
function renderBars(id, days, share, describe) {
    const box = $(id);
    box.textContent = '';
    if (!days.length) {
        box.innerHTML = '<p class="bars-empty">No days recorded yet.</p>';
        return;
    }
    const labelAll = days.length <= 14;
    days.forEach((day, index) => {
        const value = share(day);
        const date = asDate(day.date);
        const column = document.createElement('div');
        column.className = 'bar-col' + (value == null ? ' no-value' : '');
        column.tabIndex = 0;
        column.dataset.tip = longDay.format(date) + ': ' + describe(day, value);
        column.style.setProperty('--n', index);

        const last = index === days.length - 1;
        // The month is named under the first column and whenever it changes.
        const newMonth = index === 0 || date.getUTCDate() === 1;
        column.innerHTML =
            '<span class="bar-val">' + (value != null && (labelAll || last) ? percent(value) : '') + '</span>'
            + '<i style="height:' + (value == null ? 0 : Math.max(1, value * 100)).toFixed(1) + '%"></i>'
            + '<span class="bar-date">' + date.getUTCDate()
            + (newMonth ? '<em>' + date.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short' }) + '</em>' : '')
            + '</span>';
        box.append(column);
    });
}

function renderDays() {
    const days = history.days;
    const per = history.minutesPerCopy;
    renderBars('chart-even', days, day => dayShares(day).even,
        (day, value) => value == null ? 'nothing could be judged'
            : percent(value) + ' evenly spaced (' + whole(day.even) + ' of ' + whole(day.measured) + ' judged readings)');
    renderBars('chart-reporting', days, day => dayShares(day).reporting,
        (day, value) => value == null ? 'no scheduled trip fell wholly inside the hours recorded'
            : percent(value) + ' of scheduled trips appeared in the feed (' + whole(day.tripsSeen) + ' of '
                + whole(day.tripsDue) + ')');

    const body = $('days-table').tBodies[0];
    body.textContent = '';
    for (const day of days) {
        const shares = dayShares(day);
        const row = body.insertRow();
        row.innerHTML = '<td>' + esc(longDay.format(asDate(day.date))) + '</td>'
            + '<td>' + day.hours + ' of 24</td>'
            + '<td>' + percent(shares.even) + '</td>'
            + '<td>' + whole(day.measured) + ' (' + hours(day.measured, per) + ')</td>'
            + '<td>' + percent(shares.reporting) + '</td>';
    }
}

// ---------------------------------------------------------------- bars shared by several parts

/** The share of judged time in each state, as one bar split in up to five. */
function splitBar(summary, per) {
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

// ---------------------------------------------------------------- when, and which routes

const WHEN_METRICS = {
    close: { label: 'bunched', of: summary => summary.judged ? summary.shares.close : null },
    far: { label: 'gapped', of: summary => summary.judged ? summary.shares.far : null },
    reporting: { label: 'of scheduled trips seen in the feed', of: summary => summary.trips >= MIN_TRIPS ? summary.reporting : null }
};

/*
 * Part of the day down the side, kind of day across the top. One hue, darker for more: the
 * darkest cell is where the chosen thing happened most. Every cell prints its number, so the
 * shade is a guide to the eye and not the only way to read it.
 */
function renderWhen() {
    const metric = WHEN_METRICS[choice.when];
    const when = (history.network && history.network.when) || {};
    const cells = [];
    for (const [period] of PERIOD_LABELS) {
        for (const [type] of DAY_TYPE_LABELS) {
            const summary = summarise((when[period] && when[period][type]) || []);
            cells.push({ period, type, summary, value: metric.of(summary) });
        }
    }
    const values = cells.map(cell => cell.value).filter(value => value != null);
    const low = Math.min(...values);
    const high = Math.max(...values);
    const per = history.minutesPerCopy;

    let html = '<thead><tr><th></th>' + DAY_TYPE_LABELS.map(([, label]) => '<th>' + label + '</th>').join('') + '</tr></thead><tbody>';
    for (const [period, label] of PERIOD_LABELS) {
        html += '<tr><th scope="row">' + label + '</th>';
        for (const [type] of DAY_TYPE_LABELS) {
            const cell = cells.find(c => c.period === period && c.type === type);
            if (cell.value == null) {
                html += '<td class="cell none" data-tip="Too little recorded to say" tabindex="0">–</td>';
                continue;
            }
            // 0 for the lowest value on the sheet, 1 for the highest.
            const depth = high > low ? (cell.value - low) / (high - low) : 0.5;
            html += '<td class="cell' + (depth > 0.55 ? ' deep' : '') + '" style="--depth:' + depth.toFixed(2) + '" tabindex="0" data-tip="'
                + esc(percent(cell.value) + ' ' + metric.label + (choice.when === 'reporting'
                    ? '; ' + whole(cell.summary.trips) + ' trips scheduled'
                    : '; judged for ' + hours(cell.summary.measured, per))) + '">'
                + percent(cell.value) + '</td>';
        }
        html += '</tr>';
    }
    $('when-grid').innerHTML = html + '</tbody>';
    set('when-caption', choice.when === 'reporting'
        ? 'Of the scheduled trips the record covers, the share a bus reported at any point. Darker is more.'
        : 'Of the readings in which a route could be judged, the share that were ' + metric.label
            + '. Darker is more. Over the last 28 days recorded.');
}

function renderTiers() {
    const tiers = (history.network && history.network.tiers) || {};
    const per = history.minutesPerCopy;
    const rows = [
        ['Frequent routes', 'scheduled every ' + (history.frequentMinutes || 15) + ' minutes or better', tiers.frequent],
        ['All other routes', 'scheduled less often', tiers.other]
    ];
    $('tiers').innerHTML = rows.map(([name, note, counts]) => {
        const summary = summarise(counts || []);
        return '<div class="tier">'
            + '<div class="tier-name"><b>' + name + '</b><span>' + note + '</span></div>'
            + splitBar(summary, per)
            + '<div class="tier-nums">' + (summary.judged
                ? '<span><b>' + percent(summary.shares.close) + '</b> bunched</span><span><b>' + percent(summary.shares.even)
                    + '</b> even</span><span><b>' + percent(summary.shares.far) + '</b> gapped</span><span><b>'
                    + percent(summary.reporting) + '</b> of trips seen</span>'
                : '<span>Too little recorded to say.</span>') + '</div></div>';
    }).join('');
}

// ---------------------------------------------------------------- by route and direction

function detail(route, per) {
    const all = summarise(route.last28);
    const lines = [];
    if (route.headwayMinutes) lines.push('Scheduled about every <b>' + Math.round(route.headwayMinutes) + ' min</b> while it was being judged');
    if (all.trips > 0) lines.push('<b>' + whole(all.tripsSeen) + ' of its ' + whole(all.trips) + '</b> scheduled trips appeared in the feed');
    lines.push('judged for <b>' + hours(all.measured, per) + '</b> of the <b>' + hours(all.seen, per) + '</b> it had a bus out');

    const breakdown = (title, labels, source) => '<div class="d-block"><h4>' + title + '</h4>'
        + labels.map(([key, label]) => {
            const summary = summarise((source && source[key]) || []);
            return '<div class="d-row"><span>' + label + '</span>' + splitBar(summary, per)
                + '<span class="num">' + (summary.judged ? percent(summary.shares.close) : '–') + '</span></div>';
        }).join('') + '<p class="d-note">The figure is the share bunched.</p></div>';

    const where = whereBunched(route.where28);
    const strip = where
        ? '<div class="strip" role="img" aria-label="Where along the route the bunching was">'
            + where.shares.map((share, i) => '<i style="--depth:' + (share / Math.max(...where.shares)).toFixed(2)
                + '" tabindex="0" data-tip="' + esc(percent(share) + ' of bunched readings were ' + (i * 10) + ' to ' + (i * 10 + 10)
                + '% of the way along') + '"></i>').join('')
            + '</div><div class="strip-ends"><span>First stop</span><span>' + esc(route.headsign || 'Last stop') + '</span></div>'
            + '<p class="d-note">Darker is where the closest pair was most often, over ' + whole(where.total) + ' bunched readings.</p>'
        : '<p class="d-note">Too few bunched readings to say where on the route they were.</p>';

    return '<div class="ledger-detail" role="row"><div role="cell">'
        + '<p class="d-lede">' + lines.join(' · ') + '. <a href="./#route=' + encodeURIComponent(route.route)
        + '">Show route ' + esc(route.route) + ' on the live map</a></p>'
        + '<div class="d-grid">'
        + breakdown('By part of the day', PERIOD_LABELS, route.periods28)
        + breakdown('By kind of day', DAY_TYPE_LABELS, route.dayTypes28)
        + '<div class="d-block"><h4>Where the bunching was</h4>' + strip + '</div>'
        + '</div></div></div>';
}

function renderLedger() {
    const rows = rankRoutes(history.routes, choice);
    const per = history.minutesPerCopy;
    const box = $('ledger-rows');
    if (!rows.length) {
        box.innerHTML = '<p class="bars-empty">No route has a reading in this part of the record yet.</p>';
        set('ledger-note', '');
        return;
    }

    let html = '';
    let ruled = false;
    for (const { route, summary, ranked } of rows) {
        const name = route.headsign ? 'toward ' + route.headsign : 'direction ' + route.direction;
        const isOpen = open.has(route.group);

        if (!ranked && !ruled) {
            // One rule across the ledger where the ranked directions stop.
            html += '<div class="ledger-rule" role="row"><span role="cell">'
                + (choice.sort === 'reported' ? 'Too few scheduled trips in this part of the record: listed, not ranked'
                    : 'Judged for less than two hours: listed, not ranked') + '</span></div>';
            ruled = true;
        }
        const numbers = summary.judged
            ? [percent(summary.shares.close), percent(summary.shares.even), percent(summary.shares.far)]
            : ['–', '–', '–'];
        html += '<div class="ledger-row' + (summary.judged ? '' : ' faint') + (isOpen ? ' open' : '') + '" role="row">'
            + '<a class="badge" role="cell" href="./#route=' + encodeURIComponent(route.route) + '" title="Show route '
            + esc(route.route) + ' on the live map">' + esc(route.route) + '</a>'
            + '<button type="button" class="ledger-name" role="cell" aria-expanded="' + isOpen + '" data-group="' + esc(route.group) + '">'
            + '<span>' + esc(name) + '</span>' + (route.frequent ? '<em>frequent</em>' : '') + '</button>'
            + '<span role="cell">' + splitBar(summary, per) + '</span>'
            + numbers.map(text => '<span class="num" role="cell">' + text + '</span>').join('')
            + '<span class="num" role="cell">' + percent(summary.reporting) + '</span>'
            + '<span class="num hours" role="cell">' + hours(summary.measured, per) + '</span>'
            // The same numbers in words, for screens too narrow for columns.
            + '<span class="ledger-words">' + (summary.judged
                ? 'bunched ' + numbers[0] + ' · even ' + numbers[1] + ' · gapped ' + numbers[2] : 'too little to judge')
            + (summary.reporting != null ? ' · ' + percent(summary.reporting) + ' of trips seen' : '') + '</span>'
            + '</div>'
            + (isOpen ? detail(route, per) : '');
    }
    box.innerHTML = html;

    const count = rows.filter(row => row.ranked).length;
    set('ledger-note', choice.sort === 'route'
        ? rows.length + ' directions, in route order. Select a direction for its breakdown.'
        : count + ' of ' + rows.length + ' directions are ranked: '
            + (choice.sort === 'reported' ? 'those with at least ' + MIN_TRIPS + ' scheduled trips in the record'
                : 'those judged for at least ' + hours(MIN_MEASURED, per).replace(' h', ' hours'))
            + '. "Bunched" adds running together and bunched; "gapped" adds spread out and long gap. '
            + 'Select a direction for its breakdown.');
}

// ---------------------------------------------------------------- controls

function wireControls() {
    for (const input of document.querySelectorAll('.controls input')) {
        input.addEventListener('change', () => {
            choice[input.name] = input.value;
            if (input.name === 'when') {
                renderWhen();
                return;
            }
            // Parts of the day are only kept for 28 days. Asking for one moves the window there
            // and says so, instead of quietly answering a different question.
            if (input.name === 'period' && input.value !== 'all') choice.window = 'last28';
            for (const other of document.querySelectorAll('.controls input[name=window]')) {
                other.checked = other.value === choice.window;
                other.disabled = choice.period !== 'all' && other.value === 'last7';
            }
            renderLedger();
        });
    }
    $('ledger-rows').addEventListener('click', event => {
        const button = event.target.closest('button.ledger-name');
        if (!button) return;
        const group = button.dataset.group;
        if (open.has(group)) open.delete(group);
        else open.add(group);
        renderLedger();
        const again = document.querySelector('button.ledger-name[data-group="' + CSS.escape(group) + '"]');
        if (again) again.focus();
    });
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
        set('rec-lede', 'The record could not be loaded. Try reloading the page.');
        return;
    }
    renderHead();
    renderFindings();
    renderDays();
    const any = history.days.length > 0;
    $('when-plank').hidden = !any;
    if (any) {
        renderWhen();
        renderTiers();
    }
    renderLedger();
    wireControls();
}

start();
