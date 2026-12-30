'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { before, after, beforeEach, test } = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'time-tracker-lunch-'));
const tempDbPath = path.join(tempDir, 'time-tracker.db');
const tempStaticPath = path.join(tempDir, 'static');
fs.mkdirSync(tempStaticPath, { recursive: true });

process.env.TIME_TRACKER_DB_PATH = tempDbPath;
process.env.TIME_TRACKER_STATIC_PATH = tempStaticPath;

const server = require('../server');

const { database } = server;

function resetDatabase() {
  database.exec(`
    DELETE FROM weekly_summaries;
    DELETE FROM work_day_summaries;
    DELETE FROM work_sessions;
    DELETE FROM archived_months;
    DELETE FROM app_settings;
  `);
}

function getWeeklyTotals() {
  return database
    .prepare('SELECT week_start_date, total_minutes FROM weekly_summaries ORDER BY week_start_date')
    .all();
}

before(() => {
  resetDatabase();
});

beforeEach(() => {
  resetDatabase();
});

after(() => {
  database.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('deducts lunch from completed session, updates weekly summaries, and allows editing or clearing lunch', () => {
  const created = server.createWorkSession({
    date: '2026-12-29',
    startTime: '08:00:00',
    stopTime: '16:00:00',
    totalMinutes: 480,
    lunchMinutes: 0,
    isManualEntry: false,
  });
  assert.equal(created.totalMinutes, 480);
  assert.equal(created.lunchMinutes, 0);

  const afterLunch = server.updateSessionLunch(created.id, 45);
  assert.equal(afterLunch.totalMinutes, 435);
  assert.equal(afterLunch.lunchMinutes, 45);
  assert.equal(getWeeklyTotals()[0].total_minutes, 435);

  // Exceeding gross time clamps to 0 without losing original gross minutes
  const clamped = server.updateSessionLunch(created.id, 600);
  assert.equal(clamped.totalMinutes, 0);
  assert.equal(clamped.lunchMinutes, 600);

  // Clearing lunch restores full original 480 minutes
  const cleared = server.updateSessionLunch(created.id, 0);
  assert.equal(cleared.totalMinutes, 480);
  assert.equal(cleared.lunchMinutes, 0);
  assert.equal(getWeeklyTotals()[0].total_minutes, 480);
});

test('saves lunch on an in-progress session and deducts it automatically when stopped', () => {
  const started = server.createWorkSession({
    date: '2026-12-29',
    startTime: '09:00:00',
    stopTime: null,
    totalMinutes: null,
    lunchMinutes: 0,
    isManualEntry: false,
  });
  assert.equal(started.totalMinutes, null);

  const withLunch = server.updateSessionLunch(started.id, 30);
  assert.equal(withLunch.totalMinutes, null);
  assert.equal(withLunch.lunchMinutes, 30);
  assert.equal(getWeeklyTotals()[0].total_minutes, 0);

  // Stopwatch stops and sends gross elapsed minutes without lunchMinutes
  const stopped = server.updateWorkSession(started.id, {
    date: '2026-12-29',
    startTime: '09:00:00',
    stopTime: '17:00:00',
    totalMinutes: 480,
    isManualEntry: false,
  });
  assert.equal(stopped.totalMinutes, 450);
  assert.equal(stopped.lunchMinutes, 30);
  assert.equal(getWeeklyTotals()[0].total_minutes, 450);
});

test('preserves lunch when editing session date or net worked time and sorts by net worked time', () => {
  const first = server.createWorkSession({
    date: '2026-12-29',
    startTime: null,
    stopTime: null,
    totalMinutes: 120,
    lunchMinutes: 60,
    isManualEntry: true,
  });
  const second = server.createWorkSession({
    date: '2026-12-28',
    startTime: null,
    stopTime: null,
    totalMinutes: 90,
    lunchMinutes: 0,
    isManualEntry: true,
  });

  // Sort by workedTime DESC: second (90m net) should come before first (60m net)
  const sorted = server.selectVisibleSessions({ sortBy: 'workedTime', order: 'desc' });
  assert.deepEqual(
    sorted.map((session) => session.id),
    [second.id, first.id]
  );

  // Edit worked time on first session from 60m net to 100m net
  const edited = server.updateWorkSession(first.id, {
    ...first,
    totalMinutes: 100,
  });
  assert.equal(edited.totalMinutes, 100);
  assert.equal(edited.lunchMinutes, 60);
});

test('validates lunch input and rejects archived months', () => {
  const created = server.createWorkSession({
    date: '2026-06-10',
    startTime: '08:00:00',
    stopTime: '12:00:00',
    totalMinutes: 240,
    lunchMinutes: 0,
    isManualEntry: false,
  });

  assert.throws(
    () => server.updateSessionLunch(created.id, -10),
    (error) => error.statusCode === 400
  );
  assert.throws(
    () => server.updateSessionLunch(created.id, 12.5),
    (error) => error.statusCode === 400
  );
  assert.equal(server.updateSessionLunch('does-not-exist', 30), null);

  server.archiveMonth('2026-06');
  assert.throws(
    () => server.updateSessionLunch(created.id, 30),
    (error) => error.statusCode === 409
  );
});
