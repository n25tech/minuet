import test from 'node:test';
import assert from 'node:assert';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

// Runs the real browser scripts' pure logic (calendar-core.js, and mergeById from sync.js) in a sandbox.
const source = file => readFileSync(new URL(`../js/${file}`, import.meta.url), 'utf8');
const sandbox = { window: { APP_CONFIG: { BACKEND_API_URL: '' } } };
vm.createContext(sandbox);
vm.runInContext(source('calendar-core.js') + source('sync.js')
    + '\nglobalThis.api = { expandEvents, layoutDay, parseLocal, toLocalISO, toYMD, mergeById, resolveSchedule, setTaskDone };', sandbox);
const { expandEvents, layoutDay, parseLocal, toLocalISO, toYMD, mergeById, resolveSchedule, setTaskDone } = sandbox.api;

// Occurrences of one event in [from, to), as "start>end" strings.
const occurrences = (event, from, to, today) => Array.from(expandEvents([{ id: 'e', ...event }], parseLocal(from), parseLocal(to), today && parseLocal(today)),
    o => `${toLocalISO(o.start)}>${toLocalISO(o.end)}`);
const starts = (event, from, to, today) => Array.from(expandEvents([{ id: 'e', ...event }], parseLocal(from), parseLocal(to), today && parseLocal(today)), o => o.key);
const plain = value => JSON.parse(JSON.stringify(value));

test('A single timed event appears only in ranges it overlaps', () => {
    const event = { start: '2026-11-17T15:00', end: '2026-11-17T16:00' };
    assert.deepStrictEqual(occurrences(event, '2026-11-17', '2026-11-18'), ['2026-11-17T15:00>2026-11-17T16:00']);
    assert.deepStrictEqual(occurrences(event, '2026-11-18', '2026-11-19'), []);
    assert.deepStrictEqual(occurrences(event, '2026-11-17T16:00', '2026-11-18'), []);
});

test('An all-day event covers its last day and ends at the following midnight', () => {
    const event = { allDay: true, start: '2026-11-17', end: '2026-11-18' };
    assert.deepStrictEqual(occurrences(event, '2026-11-18', '2026-11-19'), ['2026-11-17T00:00>2026-11-19T00:00']);
    assert.deepStrictEqual(occurrences(event, '2026-11-19', '2026-11-20'), []);
});

test('Daily, weekly, monthly and yearly events repeat on the right dates', () => {
    const at = { start: '2026-01-05T09:00', end: '2026-01-05T10:00' };
    assert.deepStrictEqual(starts({ ...at, repeat: { freq: 'daily' } }, '2026-03-01', '2026-03-04'), ['2026-03-01', '2026-03-02', '2026-03-03']);
    assert.deepStrictEqual(starts({ ...at, repeat: { freq: 'weekly' } }, '2026-11-01', '2026-11-30'), ['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23']);
    assert.deepStrictEqual(starts({ ...at, repeat: { freq: 'monthly' } }, '2027-01-01', '2027-04-01'), ['2027-01-05', '2027-02-05', '2027-03-05']);
    assert.deepStrictEqual(starts({ ...at, repeat: { freq: 'yearly' } }, '2030-01-01', '2033-01-01'), ['2030-01-05', '2031-01-05', '2032-01-05']);
    // Nothing before the first occurrence.
    assert.deepStrictEqual(starts({ ...at, repeat: { freq: 'daily' } }, '2026-01-01', '2026-01-07'), ['2026-01-05', '2026-01-06']);
});

test('Monthly on the 31st skips shorter months; yearly on 29 Feb skips non-leap years', () => {
    const monthly = { allDay: true, start: '2026-01-31', end: '2026-01-31', repeat: { freq: 'monthly' } };
    assert.deepStrictEqual(starts(monthly, '2026-01-01', '2026-06-01'), ['2026-01-31', '2026-03-31', '2026-05-31']);
    const yearly = { allDay: true, start: '2024-02-29', end: '2024-02-29', repeat: { freq: 'yearly' } };
    assert.deepStrictEqual(starts(yearly, '2025-01-01', '2029-01-01'), ['2028-02-29']);
});

test('"Until" is inclusive and removed occurrences (exdates) are skipped', () => {
    const event = { start: '2026-11-16T09:00', end: '2026-11-16T09:30', repeat: { freq: 'daily', until: '2026-11-19' }, exdates: ['2026-11-18'] };
    assert.deepStrictEqual(starts(event, '2026-11-01', '2026-12-01'), ['2026-11-16', '2026-11-17', '2026-11-19']);
});

test('A repeating event that runs past midnight is found from the day it ends on', () => {
    const event = { start: '2026-11-16T23:00', end: '2026-11-17T01:00', repeat: { freq: 'daily' } };
    assert.deepStrictEqual(occurrences(event, '2026-11-20', '2026-11-21'),
        ['2026-11-19T23:00>2026-11-20T01:00', '2026-11-20T23:00>2026-11-21T01:00']);
});

test('Far-future ranges of an old repeating event are still found', () => {
    const event = { start: '2000-01-01T09:00', end: '2000-01-01T10:00', repeat: { freq: 'daily' } };
    assert.deepStrictEqual(starts(event, '2026-11-16', '2026-11-18'), ['2026-11-16', '2026-11-17']);
    const monthly = { ...event, repeat: { freq: 'monthly' } };
    assert.deepStrictEqual(starts(monthly, '2026-11-01', '2026-12-01'), ['2026-11-01']);
});

test('Overlapping events share the width; separate ones keep the full width', () => {
    const laid = plain(layoutDay([
        { id: 'a', startMin: 540, endMin: 600 },
        { id: 'b', startMin: 570, endMin: 630 },
        { id: 'c', startMin: 600, endMin: 660 },
        { id: 'd', startMin: 720, endMin: 780 },
    ]));
    const byId = Object.fromEntries(laid.map(s => [s.id, [s.col, s.cols]]));
    assert.deepStrictEqual(byId, { a: [0, 2], b: [1, 2], c: [0, 2], d: [0, 1] });
});

test('mergeById keeps additions and edits from both devices and applies deletions', () => {
    const base = [{ id: 'keep', v: 1 }, { id: 'mineEdit', v: 1 }, { id: 'theirEdit', v: 1 }, { id: 'mineDel', v: 1 }, { id: 'theirDel', v: 1 }];
    const mine = [{ id: 'keep', v: 1 }, { id: 'mineEdit', v: 2, updatedAt: 5 }, { id: 'theirEdit', v: 1 }, { id: 'theirDel', v: 1 }, { id: 'mineNew', v: 1 }];
    const theirs = [{ id: 'keep', v: 1 }, { id: 'mineEdit', v: 1 }, { id: 'theirEdit', v: 3, updatedAt: 6 }, { id: 'mineDel', v: 1 }, { id: 'theirNew', v: 1 }];
    assert.deepStrictEqual(plain(mergeById(base, mine, theirs)), [
        { id: 'keep', v: 1 },
        { id: 'mineEdit', v: 2, updatedAt: 5 },
        { id: 'theirEdit', v: 3, updatedAt: 6 },
        { id: 'theirNew', v: 1 },
        { id: 'mineNew', v: 1 },
    ]);
});

test('mergeById: the newer edit wins when both devices edit, and an edit beats a deletion', () => {
    const base = [{ id: 'both', v: 1, updatedAt: 1 }, { id: 'editedHere', v: 1 }, { id: 'editedThere', v: 1 }];
    const mine = [{ id: 'both', v: 'mine', updatedAt: 10 }, { id: 'editedHere', v: 2, updatedAt: 3 }];
    const theirs = [{ id: 'both', v: 'theirs', updatedAt: 20 }, { id: 'editedThere', v: 2, updatedAt: 3 }];
    assert.deepStrictEqual(plain(mergeById(base, mine, theirs)), [
        { id: 'both', v: 'theirs', updatedAt: 20 },
        { id: 'editedThere', v: 2, updatedAt: 3 },
        { id: 'editedHere', v: 2, updatedAt: 3 },
    ]);
});

test('mergeById: a checklist edited on both devices is merged item by item', () => {
    const todo = items => ({ id: 'pomodoro-todo', title: 'To-do list', items });
    const base = [todo([{ id: '1', text: 'a', done: false }, { id: '2', text: 'b', done: false }])];
    const mine = [{ ...todo([{ id: '1', text: 'a', done: true }, { id: '2', text: 'b', done: false }, { id: '3', text: 'mine', done: false }]), updatedAt: 10 }];
    const theirs = [{ ...todo([{ id: '1', text: 'a', done: false }, { id: '4', text: 'theirs', done: false }]), updatedAt: 20 }];
    assert.deepStrictEqual(plain(mergeById(base, mine, theirs)), [{
        id: 'pomodoro-todo', title: 'To-do list', updatedAt: 20,
        items: [{ id: '1', text: 'a', done: true }, { id: '4', text: 'theirs', done: false }, { id: '3', text: 'mine', done: false }],
    }]);
});

test('mergeById: text changed on both devices keeps both versions; changed on one keeps that one', () => {
    const base = [{ id: 'd', text: 'start', color: 'default' }];
    const both = mergeById(base, [{ id: 'd', text: 'start mine', color: 'default', updatedAt: 30 }], [{ id: 'd', text: 'start theirs', color: 'default', updatedAt: 20 }]);
    assert.strictEqual(both[0].text, 'start mine\n\n--- From another device ---\nstart theirs');
    // The other device only changed the colour (more recently): its colour and our text both survive.
    const one = mergeById(base, [{ id: 'd', text: 'typed here', color: 'default', updatedAt: 10 }], [{ id: 'd', text: 'start', color: 'red', updatedAt: 20 }]);
    assert.deepStrictEqual(plain(one), [{ id: 'd', text: 'typed here', color: 'red', updatedAt: 20 }]);
});

// resolveSchedule's outcome in plain values: who was demoted, where each suggested occurrence went, and the patches.
const settle = (tasks, changedIds) => {
    const result = resolveSchedule(tasks, changedIds);
    return {
        demoted: Array.from(result.demoted, d => `${d.task.id}<${d.blocker.id}`),
        moved: Array.from(result.moved, m => `${m.task.id}@${m.key}>${m.to ? toLocalISO(m.to) : 'removed'}`),
        patches: plain(Object.fromEntries(result.patches)),
    };
};
const task = (id, start, end, extra = {}) => ({ id, start: `2026-11-17T${start}`, end: `2026-11-17T${end}`, ...extra });
const committed = { status: 'committed' };

test('A single occurrence of a repeating event can be moved to another time that day', () => {
    const event = { start: '2026-11-16T09:00', end: '2026-11-16T09:30', repeat: { freq: 'daily' }, moves: { '2026-11-17': '2026-11-17T14:00' } };
    assert.deepStrictEqual(occurrences(event, '2026-11-16', '2026-11-19'),
        ['2026-11-16T09:00>2026-11-16T09:30', '2026-11-17T14:00>2026-11-17T14:30', '2026-11-18T09:00>2026-11-18T09:30']);
});

test('Suggested tasks may share a time; nothing changes without a committed task', () => {
    const tasks = [task('a', '09:00', '10:00'), task('b', '09:30', '10:30')];
    assert.deepStrictEqual(settle(tasks, ['b']), { demoted: [], moved: [], patches: {} });
});

test('A committed task pushes overlapping suggested tasks to the next free time', () => {
    const tasks = [task('a', '09:00', '10:00'), task('b', '09:30', '10:00'), task('free', '11:00', '12:00'), task('c', '09:30', '10:30', committed)];
    assert.deepStrictEqual(settle(tasks, ['c']), {
        demoted: [],
        moved: ['a@2026-11-17>2026-11-17T10:30', 'b@2026-11-17>2026-11-17T10:30'],
        patches: { a: { start: '2026-11-17T10:30', end: '2026-11-17T11:30' }, b: { start: '2026-11-17T10:30', end: '2026-11-17T11:00' } },
    });
});

test('A suggested task saved onto a committed one moves past every committed task in the way', () => {
    const tasks = [task('c1', '09:00', '10:00', committed), task('c2', '10:15', '11:00', committed), task('s', '09:30', '10:00')];
    assert.deepStrictEqual(settle(tasks, ['s']).moved, ['s@2026-11-17>2026-11-17T11:00']);
});

test('A suggested task with no room left that day comes off the calendar', () => {
    const tasks = [task('late', '22:00', '23:30', committed), task('s', '22:30', '23:30')];
    assert.deepStrictEqual(settle(tasks, ['late']), { demoted: [], moved: ['s@2026-11-17>removed'], patches: { s: { removed: true } } });
});

test('Only one committed task can hold a time: the newcomer is demoted and then moved', () => {
    const tasks = [task('first', '09:00', '10:00', committed), task('second', '09:30', '10:30', committed)];
    assert.deepStrictEqual(settle(tasks, ['second']), {
        demoted: ['second<first'],
        moved: ['second@2026-11-17>2026-11-17T10:00'],
        patches: { second: { start: '2026-11-17T10:00', end: '2026-11-17T11:00' } },
    });
});

test('A committed repeating task moves only the clashing occurrence of a suggested series; all-day tasks are ignored', () => {
    const tasks = [
        { id: 'series', start: '2026-11-16T09:00', end: '2026-11-16T09:30', repeat: { freq: 'daily', until: '2026-11-20' }, exdates: ['2026-11-16'] },
        { id: 'weekly', start: '2026-11-18T09:15', end: '2026-11-18T10:00', repeat: { freq: 'weekly', until: '2026-11-30' }, status: 'committed' },
        { id: 'day', allDay: true, start: '2026-11-18', end: '2026-11-18' },
    ];
    assert.deepStrictEqual(settle(tasks, ['weekly']), {
        demoted: [],
        moved: ['series@2026-11-18>2026-11-18T10:00'],
        patches: { series: { moves: { '2026-11-18': '2026-11-18T10:00' }, exdates: ['2026-11-16'] } },
    });
});

// Helper for calendar task expansion with an explicit "today".
const expandTasks = (list, from, to, today) => Array.from(
    expandEvents(list, parseLocal(from), parseLocal(to), parseLocal(today)),
    o => ({ key: o.key, start: toLocalISO(o.start), end: toLocalISO(o.end), done: o.done, rolledOver: o.rolledOver }),
);

test('Fixed tasks (default) stay on their scheduled date; moving tasks roll forward day by day and freeze when completed', () => {
    const fixedPast = { id: 'f1', type: 'task', allDay: true, start: '2026-12-01', end: '2026-12-01', done: false };
    const fixedRepeat = { id: 'f2', type: 'task', allDay: true, start: '2026-11-01', end: '2026-11-01', repeat: { freq: 'monthly', until: null }, completed: [] };
    // Fixed tasks do NOT roll forward to Dec 6: they stay on Dec 1.
    assert.deepStrictEqual(expandTasks([fixedPast, fixedRepeat], '2026-12-01', '2026-12-07', '2026-12-06'), [
        { key: '2026-12-01', start: '2026-12-01T00:00', end: '2026-12-02T00:00', done: false, rolledOver: false },
        { key: '2026-12-01', start: '2026-12-01T00:00', end: '2026-12-02T00:00', done: false, rolledOver: false },
    ]);

    const allDay = { id: 't1', type: 'task', moving: true, allDay: true, start: '2026-12-01', end: '2026-12-01', done: false };
    const timed = { id: 't2', type: 'task', moving: true, allDay: false, start: '2026-12-01T09:30', end: '2026-12-01T10:15', done: false };
    const future = { id: 't3', type: 'task', moving: true, allDay: true, start: '2026-12-10', end: '2026-12-10', done: false };

    // On Dec 6, Dec 1 moving tasks are no longer on Dec 1 — they rolled forward to Dec 6 keeping their time of day.
    assert.deepStrictEqual(expandTasks([allDay, timed], '2026-12-01', '2026-12-06', '2026-12-06'), []);
    assert.deepStrictEqual(expandTasks([allDay, timed, future], '2026-12-06', '2026-12-12', '2026-12-06'), [
        { key: '2026-12-01', start: '2026-12-06T00:00', end: '2026-12-07T00:00', done: false, rolledOver: true },
        { key: '2026-12-01', start: '2026-12-06T09:30', end: '2026-12-06T10:15', done: false, rolledOver: true },
        { key: '2026-12-10', start: '2026-12-10T00:00', end: '2026-12-11T00:00', done: false, rolledOver: false },
    ]);

    // Completing a rolled-over moving task on Dec 6 keeps it on Dec 6 even when tomorrow (Dec 7) arrives.
    const [occ] = expandEvents([allDay], parseLocal('2026-12-06'), parseLocal('2026-12-07'), parseLocal('2026-12-06'));
    const doneTask = setTaskDone(allDay, occ.key, true, occ.start, occ.end);
    assert.deepStrictEqual([doneTask.done, doneTask.start, doneTask.end], [true, '2026-12-06', '2026-12-06']);
    assert.deepStrictEqual(expandTasks([doneTask], '2026-12-06', '2026-12-08', '2026-12-07'), [
        { key: '2026-12-06', start: '2026-12-06T00:00', end: '2026-12-07T00:00', done: true, rolledOver: false },
    ]);
});

test('A monthly repeating moving task tracks completion per month and rolls over only the current cycle', () => {
    const rent = {
        id: 'rent', type: 'task', moving: true, allDay: true,
        start: '2026-10-01', end: '2026-10-01',
        repeat: { freq: 'monthly', until: null },
        completed: ['2026-10-01'],
    };
    // On Dec 6:
    // - Oct 1 was completed -> stays done on Oct 1.
    // - Nov 1 was missed (Dec 1 cycle already started) -> stays incomplete on Nov 1 (doesn't pile onto Dec 6).
    // - Dec 1 is the current uncompleted cycle -> rolled forward to Dec 6.
    // - Jan 1 is in the future -> stays incomplete on Jan 1.
    assert.deepStrictEqual(expandTasks([rent], '2026-10-01', '2027-01-05', '2026-12-06'), [
        { key: '2026-10-01', start: '2026-10-01T00:00', end: '2026-10-02T00:00', done: true, rolledOver: false },
        { key: '2026-11-01', start: '2026-11-01T00:00', end: '2026-11-02T00:00', done: false, rolledOver: false },
        { key: '2026-12-01', start: '2026-12-06T00:00', end: '2026-12-07T00:00', done: false, rolledOver: true },
        { key: '2027-01-01', start: '2027-01-01T00:00', end: '2027-01-02T00:00', done: false, rolledOver: false },
    ]);

    // Completing December's rolled-over task on Dec 6 freezes it on Dec 6, while January still needs completion.
    const [dec] = expandEvents([rent], parseLocal('2026-12-06'), parseLocal('2026-12-07'), parseLocal('2026-12-06'));
    const updated = setTaskDone(rent, dec.key, true, dec.start, dec.end);
    assert.deepStrictEqual(plain(updated.completed), ['2026-10-01', '2026-12-01']);
    assert.deepStrictEqual(plain(updated.moves), { '2026-12-01': '2026-12-06' });
    // On Dec 7, Dec's stays done on Dec 6; on Jan 2, Jan's rolls over to Jan 2!
    assert.deepStrictEqual(expandTasks([updated], '2026-12-06', '2026-12-08', '2026-12-07'), [
        { key: '2026-12-01', start: '2026-12-06T00:00', end: '2026-12-07T00:00', done: true, rolledOver: false },
    ]);
    assert.deepStrictEqual(expandTasks([updated], '2027-01-01', '2027-01-03', '2027-01-02'), [
        { key: '2027-01-01', start: '2027-01-02T00:00', end: '2027-01-03T00:00', done: false, rolledOver: true },
    ]);
});

test('Daily and weekly repeating moving tasks do not pile up duplicates on today', () => {
    const daily = { id: 'd', type: 'task', moving: true, allDay: true, start: '2026-12-01', end: '2026-12-01', repeat: { freq: 'daily' } };
    assert.deepStrictEqual(expandTasks([daily], '2026-12-06', '2026-12-07', '2026-12-06'), [
        { key: '2026-12-06', start: '2026-12-06T00:00', end: '2026-12-07T00:00', done: false, rolledOver: false },
    ]);

    const weekly = { id: 'w', type: 'task', moving: true, allDay: true, start: '2026-11-23', end: '2026-11-23', repeat: { freq: 'weekly' } };
    // On Sun Dec 6, Nov 30 rolls to Dec 6; Nov 23 stays on Nov 23.
    assert.deepStrictEqual(expandTasks([weekly], '2026-12-06', '2026-12-07', '2026-12-06'), [
        { key: '2026-11-30', start: '2026-12-06T00:00', end: '2026-12-07T00:00', done: false, rolledOver: true },
    ]);
    // On Mon Dec 7, only Dec 7 appears on Dec 7 (Nov 30 stays missed on Nov 30).
    assert.deepStrictEqual(expandTasks([weekly], '2026-12-07', '2026-12-08', '2026-12-07'), [
        { key: '2026-12-07', start: '2026-12-07T00:00', end: '2026-12-08T00:00', done: false, rolledOver: false },
    ]);
});

test('Repeating moving task rollover edge cases: 31st, leap day, past until, and excluded current cycle', () => {
    // Monthly on 31st: Jan 31 rolls to Mar 10 even in a 1-day view for Mar 10.
    const m31 = { id: 'm31', type: 'task', moving: true, allDay: true, start: '2026-01-31', end: '2026-01-31', repeat: { freq: 'monthly' } };
    assert.deepStrictEqual(expandTasks([m31], '2026-03-10', '2026-03-11', '2026-03-10'), [
        { key: '2026-01-31', start: '2026-03-10T00:00', end: '2026-03-11T00:00', done: false, rolledOver: true },
    ]);

    // Yearly on Feb 29: 2024-02-29 rolls to 2026-12-06 in a 1-day view.
    const leap = { id: 'leap', type: 'task', moving: true, allDay: true, start: '2024-02-29', end: '2024-02-29', repeat: { freq: 'yearly' } };
    assert.deepStrictEqual(expandTasks([leap], '2026-12-06', '2026-12-07', '2026-12-06'), [
        { key: '2024-02-29', start: '2026-12-06T00:00', end: '2026-12-07T00:00', done: false, rolledOver: true },
    ]);

    // Series whose "until" already passed still rolls its last uncompleted occurrence to today,
    // and once completed there, stays visible on that day even in a 1-day view.
    const ended = { id: 'ended', type: 'task', moving: true, allDay: true, start: '2025-01-01', end: '2025-01-01', repeat: { freq: 'monthly', until: '2025-03-01' } };
    const [rolled] = expandEvents([ended], parseLocal('2026-12-06'), parseLocal('2026-12-07'), parseLocal('2026-12-06'));
    assert.strictEqual(rolled.key, '2025-03-01');
    assert.strictEqual(rolled.rolledOver, true);
    const finishedEnded = setTaskDone(ended, rolled.key, true, rolled.start, rolled.end);
    assert.deepStrictEqual(expandTasks([finishedEnded], '2026-12-06', '2026-12-07', '2026-12-07'), [
        { key: '2025-03-01', start: '2026-12-06T00:00', end: '2026-12-07T00:00', done: true, rolledOver: false },
    ]);

    // Excluding the current cycle does not resurrect an earlier missed cycle onto today.
    const skipped = {
        id: 'skip', type: 'task', moving: true, allDay: true, start: '2026-11-01', end: '2026-11-01',
        repeat: { freq: 'monthly' }, exdates: ['2026-12-01'],
    };
    assert.deepStrictEqual(expandTasks([skipped], '2026-12-06', '2026-12-07', '2026-12-06'), []);
});

test('Moving tasks respect allowedDays and advance to the next allowed weekday without colliding with repeating cycles', () => {
    // 2026-12-11 is Friday; 2026-12-12 is Saturday; 2026-12-14 is Monday.
    const weekdayTask = {
        id: 'wd', type: 'task', moving: true, allDay: true,
        start: '2026-12-11', end: '2026-12-11', done: false,
        allowedDays: [1, 2, 3, 4, 5],
    };
    // On Saturday Dec 12, it skips Sat & Sun and appears on Monday Dec 14.
    assert.deepStrictEqual(expandTasks([weekdayTask], '2026-12-12', '2026-12-14', '2026-12-12'), []);
    assert.deepStrictEqual(expandTasks([weekdayTask], '2026-12-12', '2026-12-16', '2026-12-12'), [
        { key: '2026-12-11', start: '2026-12-14T00:00', end: '2026-12-15T00:00', done: false, rolledOver: true },
    ]);

    // Weekly Monday task restricted to Mon–Wed: on Thu Dec 10, next allowed day is Mon Dec 14 (which IS the next cycle),
    // so Mon Dec 7 stays missed on Dec 7 instead of colliding with Dec 14.
    const monWed = {
        id: 'mw', type: 'task', moving: true, allDay: true,
        start: '2026-12-07', end: '2026-12-07',
        repeat: { freq: 'weekly', until: null },
        allowedDays: [1, 2, 3],
    };
    assert.deepStrictEqual(expandTasks([monWed], '2026-12-07', '2026-12-15', '2026-12-10'), [
        { key: '2026-12-07', start: '2026-12-07T00:00', end: '2026-12-08T00:00', done: false, rolledOver: false },
        { key: '2026-12-14', start: '2026-12-14T00:00', end: '2026-12-15T00:00', done: false, rolledOver: false },
    ]);
});

test('resolveSchedule ignores completed timed tasks, handles rolled-over moving tasks, and respects moving windows', () => {
    const today = parseLocal('2026-12-06');
    const tasks = [
        { id: 'doneCommitted', type: 'task', start: '2026-12-06T09:00', end: '2026-12-06T10:00', status: 'committed', done: true },
        { id: 'doneSuggested', type: 'task', start: '2026-12-06T09:00', end: '2026-12-06T10:00', status: 'suggested', done: true },
        { id: 'overdue', type: 'task', moving: true, start: '2026-12-04T09:00', end: '2026-12-04T09:30', status: 'suggested', done: false },
        { id: 'meeting', start: '2026-12-06T09:00', end: '2026-12-06T10:00', status: 'committed' },
    ];
    const result = resolveSchedule(tasks, ['meeting'], today);
    assert.deepStrictEqual(plain(result.demoted), []);
    assert.deepStrictEqual(Array.from(result.moved, m => `${m.task.id}>${toLocalISO(m.to)}`), ['overdue>2026-12-06T10:00']);
    assert.deepStrictEqual(plain(Object.fromEntries(result.patches)), {
        overdue: { start: '2026-12-06T10:00', end: '2026-12-06T10:30' },
    });

    // Two suggested moving tasks can share the same time inside a window without clashing.
    const shared = resolveSchedule([
        { id: 'm1', type: 'task', moving: true, start: '2026-12-11T10:00', end: '2026-12-11T11:00', window: { start: '09:00', end: '12:00' }, allowedDays: [1, 2, 3, 4, 5] },
        { id: 'm2', type: 'task', moving: true, start: '2026-12-11T10:00', end: '2026-12-11T11:00', window: { start: '09:00', end: '12:00' }, allowedDays: [1, 2, 3, 4, 5] },
    ], ['m2'], parseLocal('2026-12-11'));
    assert.deepStrictEqual(plain(shared.moved), []);

    // If a committed event fills Friday's entire 09:00–12:00 window, a Mon–Fri moving task advances to Monday 09:00 instead of being dropped.
    const nextAllowed = resolveSchedule([
        { id: 'block', start: '2026-12-11T09:00', end: '2026-12-11T12:00', status: 'committed' },
        { id: 'm1', type: 'task', moving: true, start: '2026-12-11T10:00', end: '2026-12-11T11:00', window: { start: '09:00', end: '12:00' }, allowedDays: [1, 2, 3, 4, 5] },
    ], ['block'], parseLocal('2026-12-11'));
    assert.deepStrictEqual(Array.from(nextAllowed.moved, m => `${m.task.id}>${toLocalISO(m.to)}`), ['m1>2026-12-14T09:00']);
});
