// En premier : config.js lit process.env dès son chargement. Les variables déjà définies
// dans l'environnement restent prioritaires sur celles de config.env.
const path = require('path');
const env = require('dotenv').config({ path: path.join(__dirname, '..', 'config.env'), quiet: true });

// Les 200 dernières lignes du journal, pour le panneau d'administration de l'application (voir admin.js) : recopiées dès le
// début, sans rien changer à ce qu'affichent Render, Docker ou la fenêtre du serveur
const { LogBuffer } = require('./log-buffer');
const logBuffer = new LogBuffer(200);
logBuffer.captureConsole();

const fs = require('fs');
const http = require('http');
const https = require('https');
const { loadServerConfig } = require('./config');
const { createSignalingServer } = require('./signaling-server');
const { NicknameRegistry } = require('./nickname-registry');
const { CodeRegistry } = require('./code-registry');
const { SessionStore } = require('./session-store');
const { VERSION } = require('./version');
const { startUpdateCheck, triggerDeploy } = require('./update-check');
const { UpstashStorage } = require('./remote-storage');

const logger = {
  info: (message) => console.log(`${new Date().toISOString()} ${message}`),
  warn: (message) => console.warn(`${new Date().toISOString()} ${message}`),
};

// Toute requête HTTP ordinaire est refusée : seul le WebSocket est servi
function rejectPlainRequest(_request, response) {
  response.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' });
  response.end('WebSocket uniquement.\n');
}

async function main() {
  // Fichier absent : normal, le mot de passe vient alors de server-config.json
  if (env.error && env.error.code !== 'ENOENT') logger.warn(`config.env ignoré : ${env.error.message}`);

  let config;
  let nicknames;
  let codes;
  let sessions;
  let storage = null;
  try {
    config = await loadServerConfig();
    // Stockage durable facultatif (Upstash) : ce qu'il garde remplace les fichiers AVANT leur chargement
    if (config.remoteStorage) {
      storage = new UpstashStorage({
        ...config.remoteStorage,
        files: { users: config.usersPath, 'session-codes': config.sessionCodesPath, sessions: config.sessionsPath },
        logger,
      });
      await storage.pull();
    }
    nicknames = new NicknameRegistry({ filePath: config.usersPath, logger });
    nicknames.load();
    codes = new CodeRegistry({ filePath: config.sessionCodesPath, logger });
    codes.load();
    sessions = new SessionStore({ filePath: config.sessionsPath, logger });
    sessions.load();
  } catch (err) {
    logger.warn(`Configuration invalide : ${err.message}`);
    process.exit(1);
  }

  logger.info(`Serveur Atlas version ${VERSION}`);
  for (const notice of config.notices) logger.info(notice);
  logger.info(`Pseudos réservés : ${nicknames.size} (${config.usersPath})`);
  logger.info(`Codes de session réservés : ${codes.size} (${config.sessionCodesPath})`);
  logger.info(`Sessions gardées : ${sessions.size} (${config.sessionsPath})`);
  if (storage) {
    storage.start();
    logger.info(`Stockage durable Upstash : actif (${storage.host}, clés « ${storage.prefix}… »). Pseudos, codes et sessions gardées survivent aux redémarrages.`);
  } else if (config.onRender) {
    // Render détecté, sans Upstash : ce que les hébergeurs doivent savoir (le plan gratuit efface le disque)
    logger.info('Plan gratuit de Render : le disque est effacé à chaque redémarrage, redéploiement ou mise en veille, donc les pseudos réservés et les sessions gardées sont perdus (limite de Render, pas d\'Atlas). Option gratuite : Upstash (UPSTASH_REDIS_REST_URL et UPSTASH_REDIS_REST_TOKEN, voir le guide).');
  }

  const httpServer = config.tls
    ? https.createServer({ cert: config.tls.cert, key: config.tls.key, minVersion: 'TLSv1.2' }, rejectPlainRequest)
    : http.createServer(rejectPlainRequest);

  const server = createSignalingServer({
    server: httpServer, passwordHash: config.passwordHash, logger, limits: config.limits, nicknames, codes, sessions, trustProxy: config.trustProxy,
    adminKeyHash: config.adminKeyHash,
    storage,
    logBuffer,
    hosting: {
      provider: config.onRender ? 'Render' : (fs.existsSync('/.dockerenv') ? 'Docker' : 'Node.js'),
      commit: process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? null,
    },
    // Mise à jour vue du panneau : dernière version publiée, et sur Render le déploiement par son « Deploy Hook »
    updates: {
      state: () => updateCheck?.state() ?? { enabled: true, latest: null, checkedAt: null, error: null },
      check: async () => {
        if (!updateCheck) return null;
        await updateCheck.run();
        return updateCheck.state();
      },
      deploy: config.deployHookUrl ? () => triggerDeploy(config.deployHookUrl) : null,
    },
    // Redémarrage demandé depuis le panneau d'administration : même arrêt propre que SIGTERM. Render et Docker
    // (restart: unless-stopped) relancent le serveur ; lancé à la main (demarrer-serveur.cmd), il reste arrêté
    onRestart: () => shutdown('Redémarrage demandé par l\'administrateur…'),
  });

  let updateCheck = null;

  httpServer.on('error', (err) => {
    logger.warn(`Démarrage impossible : ${err.message}`);
    process.exit(1);
  });

  httpServer.listen(config.port, config.host, () => {
    const scheme = config.tls ? 'wss' : 'ws';
    logger.info(`Serveur de sessions en écoute sur ${scheme}://${config.host}:${config.port}`);
    if (config.tls) {
      logger.info(`Empreinte du certificat (à saisir dans Paramètres) : ${config.tls.fingerprint}`);
    } else if (config.onRender) {
      // Normal sur Render : son proxy chiffre (wss://) puis transmet au service à l'intérieur de son réseau
      logger.info('Chiffrement assuré par Render : les joueurs se connectent en wss://, Render transmet ensuite au serveur (TLS du serveur désactivé, c\'est normal).');
    } else if (config.trustProxy) {
      logger.info('TLS désactivé : le chiffrement est laissé au reverse proxy (TRUST_PROXY=true). Donnez aux joueurs son adresse en wss://.');
    } else {
      logger.warn('TLS désactivé : le mot de passe circule en clair. À réserver à un réseau de confiance ou à un reverse proxy qui chiffre.');
    }
    if (config.trustProxy) logger.info('Adresse des clients lue dans X-Forwarded-For (TRUST_PROXY=true) : ce port ne doit être joignable que par le reverse proxy.');
    // Après le démarrage : un réseau lent ne retarde jamais l'ouverture du serveur
    updateCheck = startUpdateCheck({ logger });
  });

  let stopping = false;
  async function shutdown(reason = 'Arrêt du serveur…') {
    if (stopping) return;
    stopping = true;
    logger.info(reason);
    updateCheck?.stop();
    await server.close();
    // Ce qui n'est pas encore parti chez Upstash part maintenant (5 secondes au plus : Render coupe le service peu après SIGTERM)
    if (storage && !(await storage.flush())) logger.warn('[!] Upstash : des changements récents n\'ont pas pu être envoyés avant l\'arrêt.');
    storage?.stop();
    process.exit(0);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
