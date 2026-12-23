import test from "node:test";
import assert from "node:assert/strict";
import { publicWindow, maintenanceFeed } from "../worker/maintenance.mjs";
import { noticesAt, observeWindows } from "../assets/avis-maintenance-v1.js";

const start = Date.parse("2026-12-03T15:00:00+01:00");
const end = start + 3_600_000;
const body = "<!--\nstart: 2026-12-03T15:00:00+01:00\nend: 2026-12-03T16:00:00+01:00\nexpectedDown: application-vigiao, espace-client\nexpectedDegraded: espace-client\n-->\nTexte public";
const issue = { number: 12, state: "open", body };
const window = publicWindow(issue);
const cache = { match: async () => undefined, put: async () => {} };

test("projette uniquement le contrat Upptime et exclut une annulation ou des dates invalides", () => {
  assert.deepEqual(window, { id: 12, start, end, closed: null, services: ["application-vigiao", "espace-client"] });
  for (const change of [{ body: "2026-12-03" }, { body: body.replace("16:00", "13:00") },
    { state: "closed", closed_at: new Date(start - 1).toISOString() }, { state_reason: "not_planned" }]) {
    assert.equal(publicWindow({ ...issue, ...change }), null);
  }
});

test("préavis à dix minutes exactement, début, prolongation et dépassement sans fausse reprise", () => {
  const phase = now => noticesAt([window], now).notices[0]?.phase;
  assert.equal(phase(start - 600_001), undefined);
  assert.equal(noticesAt([window], start - 600_001).next, start - 600_000);
  assert.equal(phase(start - 600_000), "planned");
  assert.equal(phase(start), "active");
  assert.match(noticesAt([window], start).notices[0].message, /16:00/);
  assert.match(noticesAt([{ ...window, end: end + 3_600_000 }], start).notices[0].message, /17:00/);
  assert.equal(phase(end + 1), "active");
  assert.match(noticesAt([window], end).notices[0].message, /estimation.*dépassée/);
});

test("une clôture anticipée est visible dix minutes, y compris au rechargement et en parallèle d’un autre service", () => {
  const closed = start + 60_000;
  const done = { ...window, closed };
  const notices = noticesAt([done, { ...window, id: 14, services: ["site-vigiao-fr"] }], closed).notices;
  assert.deepEqual(notices.map(n => n.phase), ["active", "done"]);
  assert.match(notices[1].message, /15:01/);
  assert.equal(noticesAt([done], closed + 600_000).notices.length, 0);
});

test("le flux parcourt les pages, préfère la clôture récente et mutualise les lectures", async () => {
  const closed = new Date(start + 60_000).toISOString();
  const calls = [];
  const read = async url => {
    const params = new URL(url).searchParams;
    calls.push(params);
    if (params.get("state") === "closed") return Response.json([{ ...issue, state: "closed", closed_at: closed }]);
    if (params.get("page") === "1") return Response.json([issue], { headers: { Link: '<page-2>; rel="next"' } });
    return Response.json([{ ...issue, number: 16 }]);
  };
  const response = await maintenanceFeed("fixture", cache, read, start + 60_000);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
  assert.deepEqual((await response.clone().json()).windows.map(w => [w.id, w.closed]), [[12, Date.parse(closed)], [16, null]]);
  assert.equal(calls.length, 3);
});

test("le navigateur ne conserve jamais le flux, même quand Cloudflare allonge la durée de la copie partagée", async () => {
  let stored;
  const store = { ...cache, put: async (_key, response) => { stored = response; } };
  const fresh = await maintenanceFeed("fixture", store, async () => Response.json([issue]), start);
  assert.equal(fresh.headers.get("Cache-Control"), "no-store");
  assert.equal(stored.headers.get("Cache-Control"), "public, max-age=15");
  const rewritten = new Response(stored.body, { headers: { ...Object.fromEntries(stored.headers), "Cache-Control": "public, max-age=14400" } });
  const hit = await maintenanceFeed("fixture", { match: async () => rewritten }, assert.fail);
  assert.equal(hit.headers.get("Cache-Control"), "no-store");
  assert.equal(hit.headers.get("Access-Control-Allow-Origin"), "*");
  assert.match(hit.headers.get("Content-Type"), /application\/json/);
  assert.deepEqual(await hit.json(), await fresh.json());
});

test("une erreur de lecture ne renvoie ni liste vide ni rétablissement", async () => {
  const res = await maintenanceFeed("fixture", { ...cache, put: assert.fail }, async () => new Response(null, { status: 429 }));
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
});

test("un onglet averti retrouve la clôture après une absence ou un rechargement", () => {
  const seen = observeWindows([window], start, {});
  const closed = { ...window, closed: start + 60_000 };
  const back = start + 20 * 60_000;
  const observed = observeWindows([closed], back, seen);
  assert.equal(noticesAt([closed], back, {}).notices.length, 0);
  assert.equal(noticesAt([closed], back, observed).notices[0].phase, "done");
  const restored = observeWindows([closed], back + 600_000, JSON.parse(JSON.stringify(observed)));
  assert.equal(noticesAt([closed], back + 600_000, restored).notices.length, 0);
  assert.deepEqual(observeWindows([], back, restored), {});
});
