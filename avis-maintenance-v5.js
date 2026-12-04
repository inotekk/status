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
  day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
  timeZone: "Europe/Paris",
});

const priority = { active: 0, planned: 1, done: 2 };

/** Privilégie une interruption, puis le prochain début, puis la dernière reprise. */
function compare(a, b) {
  return priority[a.phase] - priority[b.phase] || a.order - b.order || b.id - a.id;
}

/** Sélectionne un seul avis et calcule les échéances sans attendre le prochain sondage. */
export function noticeAt(windows, now, observed = {}, dismissed = {}) {
  const latestClosed = windows.reduce((latest, item) => {
    if (item.closed === null) return latest;
    if (!latest || item.closed > latest.closed || (item.closed === latest.closed && item.id > latest.id)) return item;
    return latest;
  }, null);
  let notice = null;
  let next = Infinity;
  for (const { id, start, end, closed, services: affected } of windows) {
    let candidate;
    if (closed !== null) {
      // Une reprise plus ancienne ne réapparaît jamais après la dernière clôture.
      if (id !== latestClosed.id) continue;
      const until = (observed[id] ?? closed) + TEN_MINUTES;
      if (until <= now) continue;
      candidate = { phase: "done", order: -closed, title: "Maintenance terminée",
        message: `Reprise le ${date.format(closed)} (heure de Paris).` };
      next = Math.min(next, until);
    } else if (now < start - TEN_MINUTES) {
      next = Math.min(next, start - TEN_MINUTES);
      continue;
    } else {
      const planned = now < start;
      const estimate = now < end ? "Fin estimée le" : "Estimation de fin dépassée depuis le";
      candidate = {
        phase: planned ? "planned" : "active",
        order: planned ? start : -start,
        title: planned ? "Maintenance prévue" : "Maintenance en cours",
        message: planned
          ? `Le service pourra ne pas répondre du ${date.format(start)} au ${date.format(end)} (fin estimée, heure de Paris).`
          : `Le service peut rester sans réponse. ${estimate} ${date.format(end)} (heure de Paris).`,
      };
      if (planned) next = Math.min(next, start);
      if (end > now) next = Math.min(next, end);
    }
    candidate.id = id;
    candidate.scope = [...new Set(affected.map(slug => services.get(slug) ?? "Services VIGIAO"))].join(", ") || "Services VIGIAO";
    if (!notice || compare(candidate, notice) < 0) notice = candidate;
  }
  // Fermer l’avis courant ne fait pas remonter un avis de priorité inférieure.
  if (notice && dismissed[notice.id]?.includes(notice.phase)) notice = null;
  return { notice, next };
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
    :host { display:block; position:sticky; top:0; z-index:40; flex:none; max-block-size:36svh; overflow:hidden; }
    :host([data-avis-visible]) { overflow-y:auto; }
    :host([data-vigiao-maintenance="fixed"]) { position:fixed; inset:0 0 auto; }
    :host(:focus-visible) { outline:3px solid #12375b; outline-offset:-3px; }
    .notice { background:#fff4d7; color:#382b12; border-bottom:1px solid #aa8747;
      font:normal 0.9375rem/1.45 system-ui,sans-serif; }
    .done { background:#e5f6ef; color:#103e36; border-color:#61998a; }
    .content { display:flex; align-items:center; gap:0.75rem; justify-content:space-between;
      max-inline-size:80rem; margin-inline:auto; padding:2px clamp(8px,2.4vw,24px) 2px clamp(12px,3vw,32px); }
    p { margin:0; padding-block:5px; overflow-wrap:anywhere; }
    strong { font-weight:700; }
    .announcement { position:absolute; inset-block-start:0; inset-inline-start:0; inline-size:1px; block-size:1px; padding:0;
      overflow:hidden; clip-path:inset(50%); white-space:nowrap; }
    a { color:inherit; font-weight:600; text-underline-offset:0.18em; }
    button { position:relative; flex:none; inline-size:44px; block-size:44px;
      border:1px solid transparent; border-radius:6px; background:transparent; color:inherit; cursor:pointer; }
    button::before, button::after { content:""; position:absolute; inset:50% auto auto 50%; inline-size:15px;
      border-block-start:2px solid currentColor; transform:translate(-50%,-50%) rotate(45deg); }
    button::after { transform:translate(-50%,-50%) rotate(-45deg); }
    button:hover { border-color:currentColor; }
    a:focus-visible, button:focus-visible { outline:2px solid currentColor; outline-offset:-2px; }
    @media (max-width: 40rem) { .content { align-items:flex-start; } }
  `;
  const panel = document.createElement("div");
  panel.className = "notice";
  panel.hidden = true;
  const content = document.createElement("div");
  content.className = "content";
  const copy = document.createElement("p");
  const message = document.createElement("span");
  message.setAttribute("aria-hidden", "true");
  const title = document.createElement("strong");
  const details = document.createTextNode("");
  message.append(title, details);
  const link = document.createElement("a");
  link.href = "https://status.vigiao.fr/";
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = "Page de statut";
  link.setAttribute("aria-label", "Page de statut (s’ouvre dans un nouvel onglet)");
  copy.append(message, " ", link);
  const region = document.createElement("div");
  region.className = "announcement";
  region.setAttribute("role", "status");
  region.setAttribute("aria-atomic", "true");
  const button = document.createElement("button");
  button.type = "button";
  button.setAttribute("aria-label", "Fermer l’avis de maintenance");
  button.title = "Fermer l’avis de maintenance";
  content.append(copy, button);
  panel.append(content);
  shadow.append(style, region, panel);
  host.setAttribute("role", "region");
  host.setAttribute("aria-label", "Avis de maintenance");
  const resize = new ResizeObserver(() => {
    // Vide, le conteneur ne défile pas : seul un avis affiché peut le rendre défilant (et donc focalisable).
    host.toggleAttribute("data-avis-visible", !panel.hidden);
    if (!panel.hidden && host.scrollHeight > host.clientHeight + 1) host.tabIndex = 0;
    else host.removeAttribute("tabindex");
    document.documentElement.style.setProperty("--vigiao-maintenance-height", host.offsetHeight + "px");
  });
  resize.observe(host);
  resize.observe(panel);

  let windows = null;
  const storageKey = "vigiao.maintenances.v1";
  const dismissalKey = "vigiao.maintenances.dismissed";
  let observed = readSession(storageKey);
  let dismissed = readSession(dismissalKey);
  let current = null;
  let signature = "";
  let boundaryTimer, pollTimer, fetching = false, unavailable = false;

  /** Intercepte la croix avant l’hydratation des applications qui gèrent les clics au niveau du document. */
  window.addEventListener("click", event => {
    if (!current || !event.composedPath().includes(button)) return;
    const { id, phase } = current;
    dismissed = { ...dismissed, [id]: [...(dismissed[id] ?? []), phase] };
    writeSession(dismissalKey, dismissed);
    render();
  }, { capture: true });

  /** Actualise le texte sans recréer les contrôles ni répéter les annonces identiques. */
  function render() {
    clearTimeout(boundaryTimer);
    if (document.hidden || windows === null) return;
    const now = Date.now();
    const updated = observeWindows(windows, now, observed);
    if (JSON.stringify(updated) !== JSON.stringify(observed)) {
      observed = updated;
      writeSession(storageKey, observed);
    }
    const { notice, next } = noticeAt(windows, now, observed, dismissed);
    current = notice;
    const key = JSON.stringify([notice, notice?.phase !== "done" && unavailable]);
    if (key !== signature) {
      signature = key;
      panel.hidden = !notice;
      if (notice) {
        panel.classList.toggle("done", notice.phase === "done");
        title.textContent = notice.title + " · " + notice.scope + ". ";
        const stale = unavailable && notice.phase !== "done" ? " Actualisation indisponible." : "";
        details.textContent = notice.message + stale;
        region.textContent = title.textContent + details.textContent;
      } else {
        region.textContent = "";
      }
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
      const ids = new Set(windows.map(window => String(window.id)));
      dismissed = Object.fromEntries(Object.entries(dismissed).filter(([id, phases]) => ids.has(id) && Array.isArray(phases)));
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

/** Récupère les préférences de l’onglet lorsqu’il autorise leur lecture. */
function readSession(key) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key));
    if (saved && typeof saved === "object" && !Array.isArray(saved)) return saved;
  } catch { /* Le suivi reste en mémoire. */ }
  return {};
}

/** Conserve les préférences au rechargement lorsque le stockage est autorisé. */
function writeSession(key, value) {
  try { sessionStorage.setItem(key, JSON.stringify(value)); } catch { /* Le suivi reste en mémoire. */ }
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
