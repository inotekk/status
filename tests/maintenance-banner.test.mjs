import test from "node:test";
import assert from "node:assert/strict";
import { noticeAt, observeWindows } from "../assets/avis-maintenance-v3.js";

const start = Date.parse("2026-12-03T17:20:00+01:00");
const minute = 60_000;
const window = { id: 1, start, end: start + 24 * minute, closed: null, services: ["veille-marches-publics"] };

test("seule la dernière reprise est affichée, même si les fenêtres sont désordonnées", () => {
  const older = { ...window, id: 348, closed: start + 6 * minute };
  const latest = { ...window, id: 349, closed: start + 11 * minute };
  const now = latest.closed + minute;
  assert.equal(noticeAt([older, latest], now).notice.id, latest.id);
  assert.equal(noticeAt([latest, older], now).notice.id, latest.id);
  assert.equal(noticeAt([older, latest], now, {}, { [latest.id]: ["done"] }).notice, null);
  const observed = { [older.id]: latest.closed + 5 * minute };
  assert.equal(noticeAt([older, latest], latest.closed + 10 * minute, observed).notice, null);
});

test("une interruption prime sur un préavis, puis une reprise", () => {
  const running = { ...window, id: 2, start: start - minute };
  const planned = { ...window, id: 3, start: start + minute };
  const done = { ...window, id: 4, start: start - 2 * minute, closed: start - minute };
  assert.equal(noticeAt([planned, done, running], start).notice.id, running.id);
  assert.equal(noticeAt([planned, done], start).notice.id, planned.id);
  assert.equal(noticeAt([planned, done, running], start, {}, { [running.id]: ["active"] }).notice, null);
});

test("fermer le préavis laisse s’afficher l’interruption et la reprise anticipée", () => {
  const now = start - 10 * minute;
  assert.equal(noticeAt([window], now - 1).next, now);
  assert.equal(noticeAt([window], now).notice.phase, "planned");
  const dismissed = { [window.id]: ["planned"] };
  assert.deepEqual(noticeAt([window], now, {}, dismissed), { notice: null, next: start });
  const active = noticeAt([window], start, {}, dismissed).notice;
  assert.equal(active.phase, "active");
  assert.match(active.message, /sans réponse.*17:44/);
  const closed = { ...window, closed: start + minute };
  assert.equal(noticeAt([closed], closed.closed, {}, dismissed).notice.phase, "done");
  assert.match(noticeAt([closed], closed.closed).notice.message, /17:21/);
});

test("un dépassement ne déclenche pas une reprise et le retour d’un onglet prévient de la clôture", () => {
  const back = window.end + minute;
  assert.match(noticeAt([window], back).notice.message, /Estimation de fin dépassée/);
  const seen = observeWindows([window], start, {});
  const closed = { ...window, closed: start + minute };
  assert.equal(noticeAt([closed], back).notice, null);
  assert.equal(noticeAt([closed], back, observeWindows([closed], back, seen)).notice.phase, "done");
});
