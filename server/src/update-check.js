const { VERSION, parseVersion, compareVersions } = require('./version');

// Dernière version du serveur : celle du dépôt public que Render et Docker construisent (l'application et le serveur
// portent le même numéro). raw.githubusercontent.com n'a pas la limite d'appels de l'API GitHub, partagée sur Render.
const DEFAULT_API = 'https://raw.githubusercontent.com/yanks-user/Atlas-Server-Render/main/server/package.json';
const DEFAULT_PAGE = 'https://github.com/yanks-user/Atlas-Server-Render/commits/main';
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8000;
const DEPLOY_TIMEOUT_MS = 10000;

/** La dernière version publiée : { version, url }. Lève une erreur si GitHub ne répond pas ou répond autre chose. */
async function fetchLatestVersion({ api = DEFAULT_API, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(api, {
    headers: { Accept: 'application/json', 'User-Agent': `atlas-server/${VERSION}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`réponse ${response.status}`);
  const manifest = await response.json();
  if (!parseVersion(manifest?.version)) throw new Error('version illisible dans la réponse');
  return { version: String(manifest.version).replace(/^v/, ''), url: DEFAULT_PAGE };
}

/**
 * Au démarrage puis chaque jour : compare la version de ce serveur à la dernière publiée et l'écrit dans le journal.
 * Rien n'est jamais mis à jour tout seul : un redémarrage coupe les joueurs (et, sur Render gratuit sans Upstash, efface
 * les données). Le panneau d'administration montre le résultat (state) et peut relancer la vérification (run).
 * UPDATE_CHECK=off l'interdit ; UPDATE_API change l'adresse interrogée (essais).
 * @returns {{ run: () => Promise<void>, stop: () => void, state: () => object }}
 */
function startUpdateCheck({ logger, env = process.env, fetchImpl, intervalMs = CHECK_INTERVAL_MS }) {
  const setting = env.UPDATE_CHECK;
  if (setting !== undefined && setting !== '' && setting !== 'on' && setting !== 'off') {
    logger.warn(`UPDATE_CHECK doit valoir on ou off (reçu : ${setting}) : recherche de mises à jour laissée active.`);
  }
  if (setting === 'off') {
    logger.info('Recherche de mises à jour désactivée (UPDATE_CHECK=off).');
    const off = Object.freeze({ enabled: false, latest: null, checkedAt: null, error: null });
    return { run: async () => {}, stop: () => {}, state: () => off };
  }

  const api = env.UPDATE_API || DEFAULT_API;
  let state = { enabled: true, latest: null, checkedAt: null, error: null };
  // Le panneau peut demander une vérification pendant celle du jour : une seule à la fois
  let running = null;

  const check = async () => {
    try {
      const latest = await fetchLatestVersion({ api, fetchImpl });
      state = { enabled: true, latest: latest.version, checkedAt: Date.now(), error: null };
      if (compareVersions(latest.version, VERSION) > 0) {
        logger.warn(`[!] Nouvelle version d'Atlas : ${latest.version} (ce serveur est en ${VERSION}). Détails : ${latest.url}`);
        logger.warn('    Render : bouton « Mettre à jour » du panneau d\'administration, ou Manual Deploy, « Deploy latest commit ». Docker : « docker compose build --no-cache » puis « docker compose up -d » (dépôt cloné : « git pull » puis « docker compose up -d --build »). UPDATE_CHECK=off retire ce message.');
      } else {
        logger.info(`Version ${VERSION} : à jour (dernière version publiée : ${latest.version}).`);
      }
    } catch (err) {
      // Pas de réseau, GitHub saturé : sans gravité, le serveur fonctionne. La dernière version connue reste affichée
      state = { ...state, checkedAt: Date.now(), error: err.message };
      logger.info(`Recherche de mises à jour impossible pour le moment (${err.message}).`);
    }
  };
  const run = () => {
    running ??= check().finally(() => { running = null; });
    return running;
  };

  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return { run, stop: () => clearInterval(timer), state: () => ({ ...state }) };
}

/**
 * Demande à Render de construire puis déployer la dernière version du dépôt (« Deploy Hook » du service, voir config.js).
 * L'adresse contient une clé : elle n'apparaît jamais dans un message ni dans le journal.
 */
async function triggerDeploy(hookUrl, { fetchImpl = fetch } = {}) {
  let response;
  try {
    response = await fetchImpl(hookUrl, {
      method: 'POST',
      headers: { 'User-Agent': `atlas-server/${VERSION}` },
      signal: AbortSignal.timeout(DEPLOY_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(err?.name === 'TimeoutError' ? 'Render ne répond pas' : 'Render injoignable');
  }
  if (!response.ok) throw new Error(`Render a refusé la demande (réponse ${response.status})`);
}

module.exports = { startUpdateCheck, fetchLatestVersion, triggerDeploy };
