// Projection publique des mêmes tickets de maintenance que la page Upptime.
const ISSUES = "https://api.github.com/repos/inotekk/status/issues";
const RECENT_MS = 24 * 60 * 60 * 1000;
const HEADERS = { "Access-Control-Allow-Origin": "*" };
// Durée de la copie partagée entre visiteurs, côté Cloudflare uniquement.
const SHARED = { ...HEADERS, "Cache-Control": "public, max-age=15" };
// Le navigateur ne garde rien : il relit déjà le flux toutes les 30 secondes.
const CLIENT = { ...HEADERS, "Cache-Control": "no-store", "Content-Type": "application/json" };

/**
 * Sert le flux au navigateur sans reprendre les en-têtes de la copie partagée : en sortie de cache,
 * Cloudflare y porte la durée à 4 heures (réglage du domaine), et un avis clos restait affiché.
 */
const toClient = response => new Response(response.body, { headers: CLIENT });

/** Extrait uniquement les horaires et les services du commentaire Upptime. */
export function publicWindow(issue) {
  const comment = issue.body?.match(/<!--([\s\S]*?)-->/u)?.[1];
  if (!comment || issue.pull_request || issue.state_reason === "not_planned") return null;
  const fields = Object.fromEntries([...comment.matchAll(/^\s*(start|end|expectedDown|expectedDegraded):[ \t]*(.+)$/gmu)]
    .map(([, key, value]) => [key, value.trim()]));
  const start = Date.parse(fields.start);
  const end = Date.parse(fields.end);
  if (!Number.isFinite(start) || !(end > start)) return null;
  const closed = issue.state === "closed" ? Date.parse(issue.closed_at) : null;
  // Une fenêtre retirée avant son début ne constitue pas un rétablissement.
  if (closed !== null && (!Number.isFinite(closed) || closed < start)) return null;
  const services = [fields.expectedDown, fields.expectedDegraded].filter(Boolean)
    .flatMap(value => value.split(",")).map(value => value.trim()).filter(Boolean);
  return { id: issue.number, start, end, closed, services: [...new Set(services)] };
}

/** Parcourt toutes les pages du filtre fixe, sans accepter d'URL fournie par le client. */
async function listWindows(state, since, token, fetchIssues) {
  const url = new URL(ISSUES);
  url.search = new URLSearchParams({ labels: "maintenance", state, per_page: "100" });
  if (state === "closed") url.searchParams.set("since", new Date(since).toISOString());
  const windows = [];
  for (let page = 1; ; page++) {
    url.searchParams.set("page", String(page));
    const response = await fetchIssues(url.toString(), { signal: AbortSignal.timeout(8000), headers: {
      "Authorization": `Bearer ${token}`,
      "Accept": "application/vnd.github+json",
      "User-Agent": "vigiao-status-maintenance",
    } });
    if (!response.ok) throw new Error(`Statut source ${response.status}`);
    for (const issue of await response.json()) {
      const window = publicWindow(issue);
      if (window && (window.closed === null || window.closed >= since)) windows.push(window);
    }
    if (!response.headers.get("Link")?.includes('rel="next"')) return windows;
  }
}

/** Mutualise la lecture entre visiteurs et distingue une source indisponible d'une liste vide. */
export async function maintenanceFeed(token, cache, fetchIssues = fetch, now = Date.now()) {
  const key = "https://api.status.vigiao.fr/v1/maintenances";
  const cached = await cache.match(key);
  if (cached) return toClient(cached);
  try {
    // Lire les clôtures après les ouvertures : un ticket clos entre les lectures reste représenté.
    const since = now - RECENT_MS;
    const open = await listWindows("open", since, token, fetchIssues);
    const closed = await listWindows("closed", since, token, fetchIssues);
    const windows = [...new Map([...open, ...closed].map(window => [window.id, window])).values()];
    const response = Response.json({ windows }, { headers: SHARED });
    await cache.put(key, response.clone());
    return toClient(response);
  } catch (error) {
    console.error("Lecture des maintenances indisponible", error.message);
    return new Response(null, { status: 503, headers: CLIENT });
  }
}
