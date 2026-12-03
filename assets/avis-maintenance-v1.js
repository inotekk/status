const FEED = "https://api.status.vigiao.fr/v1/maintenances";
const TEN_MINUTES = 600_000;
const POLL = 30_000;
const services = new Map([
  ["application-vigiao", "Réponse aux appels d’offres"],
  ["veille-marches-publics", "Veille marchés publics"],
  ["site-vigiao-fr", "Site vigiao.fr"],
  ["espace-client", "Ma veille"],
  ["provisionnement-acces-clients", "Activation des accès clients"],
]);
const date = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit",
  timeZone: "Europe/Paris",
});

/** Produit les avis visibles et la prochaine échéance locale, même entre deux lectures réseau. */
export function noticesAt(windows, now, observed = {}) {
  const notices = [];
  let next = Infinity;
  for (const { id, start, end, closed, services: affected } of windows) {
    const scope = [...new Set(affected.map(slug => services.get(slug) ?? "Services VIGIAO"))].join(", ") || "Services VIGIAO";
    let title, message, phase;
    if (closed !== null) {
      const until = (observed[id] ?? closed) + TEN_MINUTES;
      if (until <= now) continue;
      phase = "done";
      title = "Maintenance terminée";
      message = `L’intervention a pris fin le ${date.format(closed)} (heure de Paris). Vous pouvez réessayer.`;
      next = Math.min(next, until);
    } else if (now < start - TEN_MINUTES) {
      next = Math.min(next, start - TEN_MINUTES);
      continue;
    } else {
      const planned = now < start;
      phase = planned ? "planned" : "active";
      title = planned ? "Maintenance prévue" : "Maintenance en cours";
      const impact = planned
        ? `Début le ${date.format(start)}. Le service pourra être momentanément indisponible.`
        : "Le service peut momentanément rester sans réponse.";
      const estimate = now < end ? "Fin estimée le" : "Dernière estimation de fin dépassée le";
      message = `${impact} ${estimate} ${date.format(end)} (heure de Paris).`;
      if (planned) next = Math.min(next, start);
      if (end > now) next = Math.min(next, end);
    }
    notices.push({ id, phase, scope, title, message, start });
  }
  const rank = { active: 0, planned: 1, done: 2 };
  notices.sort((a, b) => rank[a.phase] - rank[b.phase] || a.start - b.start || a.id - b.id);
  return { notices, next };
}

/** Mémorise les interventions vues ouvertes et la première lecture visible de leur clôture. */
export function observeWindows(windows, now, previous) {
  const observed = {};
  for (const { id, start, closed } of windows) {
    if (closed === null && start - TEN_MINUTES <= now) observed[id] = null;
    if (closed !== null && Object.hasOwn(previous, id)) {
      observed[id] = Number.isFinite(previous[id]) ? previous[id] : now;
    }
  }
  return observed;
}

/** Monte un bandeau indépendant de l'authentification, des API métier et du framework hôte. */
function mount(host) {
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = `
    :host { display:block; position:sticky; top:0; z-index:40; flex:none; max-block-size:36svh; overflow-y:auto; }
    :host([data-vigiao-maintenance="fixed"]) { position:fixed; inset:0 0 auto; }
    :host(:focus-visible) { outline:3px solid #12375b; outline-offset:-3px; }
    .notice { box-sizing:border-box; padding:8px clamp(12px,3vw,40px); margin:0;
      background:#fff4d7; color:#382b12; border-bottom:1px solid #aa8747;
      font:normal 0.9375rem/1.45 system-ui,sans-serif; overflow-wrap:anywhere; text-wrap:pretty; }
    .done { background:#e5f6ef; color:#103e36; border-color:#61998a; }
    strong { font-weight:700; }
  `;
  const region = document.createElement("div");
  region.setAttribute("role", "status");
  region.setAttribute("aria-atomic", "true");
  shadow.append(style, region);
  host.setAttribute("role", "region");
  host.setAttribute("aria-label", "Avis de maintenance");
  const resize = new ResizeObserver(() => {
    if (host.scrollHeight > host.clientHeight + 1) host.tabIndex = 0;
    else host.removeAttribute("tabindex");
    document.documentElement.style.setProperty("--vigiao-maintenance-height", host.offsetHeight + "px");
  });
  resize.observe(host);
  resize.observe(region);

  let windows = null;
  let observed = {};
  const storageKey = "vigiao.maintenances.v1";
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey));
    if (saved && typeof saved === "object" && !Array.isArray(saved)) observed = saved;
  } catch { /* Le suivi reste en mémoire si le navigateur interdit le stockage. */ }
  let signature = "";
  let boundaryTimer, pollTimer, fetching = false, unavailable = false;

  /** Conserve les mêmes nœuds entre sondages pour ne pas répéter l'annonce vocale. */
  function render() {
    clearTimeout(boundaryTimer);
    if (document.hidden || windows === null) return;
    const now = Date.now();
    const updated = observeWindows(windows, now, observed);
    if (JSON.stringify(updated) !== JSON.stringify(observed)) {
      observed = updated;
      try { sessionStorage.setItem(storageKey, JSON.stringify(observed)); } catch { /* Session en mémoire. */ }
    }
    const { notices, next } = noticesAt(windows, now, observed);
    const key = JSON.stringify([notices, unavailable]);
    if (key !== signature) {
      signature = key;
      region.replaceChildren(...notices.map(notice => {
        const row = document.createElement("p");
        row.className = "notice " + notice.phase;
        const title = document.createElement("strong");
        title.textContent = notice.title + " · " + notice.scope + ". ";
        row.append(title, notice.message);
        if (unavailable && notice.phase !== "done") row.append(" Actualisation du statut momentanément indisponible.");
        return row;
      }));
    }
    // setTimeout accepte un délai signé sur 32 bits.
    if (next < Infinity) boundaryTimer = setTimeout(render, Math.min(next - now, 2_147_483_647));
  }

  /** Garde le dernier état confirmé en cas d'erreur et ne lance qu'une lecture à la fois. */
  async function refresh() {
    clearTimeout(pollTimer);
    if (document.hidden || fetching) return;
    fetching = true;
    try {
      const response = await fetch(FEED, { credentials: "omit", referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error("Statut indisponible");
      const data = await response.json();
      if (!Array.isArray(data.windows) || !data.windows.every(validWindow)) throw new Error("Réponse incomplète");
      windows = data.windows;
      unavailable = false;
    } catch {
      // Une panne de la source ne confirme jamais une reprise.
      unavailable = true;
    } finally {
      fetching = false;
      render();
      if (!document.hidden) pollTimer = setTimeout(refresh, POLL);
    }
  }

  /** Recalcule immédiatement l'état après le réveil d'un onglet ou du navigateur. */
  function resume() {
    render();
    void refresh();
  }
  document.addEventListener("visibilitychange", resume);
  window.addEventListener("online", resume);
  window.addEventListener("pageshow", resume);
  void refresh();
}

/** Rejette intégralement un instantané incomplet avant de remplacer les données courantes. */
function validWindow(item) {
  return item && Number.isSafeInteger(item.id) && Number.isFinite(item.start) && Number.isFinite(item.end)
    && item.end > item.start && (item.closed === null || Number.isFinite(item.closed))
    && Array.isArray(item.services) && item.services.every(service => typeof service === "string");
}

/** Attend le point de montage si le module asynchrone précède le corps du document. */
function start() {
  const host = document.querySelector("[data-vigiao-maintenance]");
  if (host && !host.shadowRoot) mount(host);
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
}
