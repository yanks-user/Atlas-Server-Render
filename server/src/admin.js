const { createHash, timingSafeEqual } = require('crypto');
const { MESSAGE_TYPES, ERROR_CODES } = require('./protocol');
const { AuthGuard } = require('./security');
const { SessionError } = require('./session');
const { VERSION, compareVersions } = require('./version');
const { hashToken } = require('./reservation-file');
const { BLOCKED_TOKEN_HASH, NicknameError, nicknameKey } = require('./nickname-registry');

const DAY_MS = 24 * 60 * 60 * 1000;
// Mauvaises clés : 5 essais en 10 minutes, puis 15 minutes de blocage pour cette adresse (le jeu, lui, reste ouvert)
const ADMIN_GUARD = Object.freeze({ maxFailures: 5, windowMs: 10 * 60 * 1000, banMs: 15 * 60 * 1000 });
const RESTART_DELAY_MS = 500;
// Une mise à jour demandée à Render dure quelques minutes : pas de seconde demande pendant ce temps
const DEPLOY_COOLDOWN_MS = 3 * 60 * 1000;

// Appareil d'un pseudo réservé : début de l'empreinte du jeton de son PC (comme « node scripts/users.js list »).
// Ne permet pas de se faire passer pour lui : le jeton lui-même ne quitte jamais l'application du joueur.
const DEVICE_LENGTH = 12;

const sha256 = (text) => createHash('sha256').update(text).digest();
const deviceOf = (tokenHash) => (tokenHash === BLOCKED_TOKEN_HASH ? null : tokenHash.slice(0, DEVICE_LENGTH));

/**
 * Panneau d'administration du serveur, ouvert depuis l'application (Paramètres > Serveur > Administration du serveur).
 *
 * Sécurité :
 * - fermé tant que ADMIN_SECRET_KEY n'est pas définie (16 caractères minimum, voir config.js) ;
 * - la clé se donne sur une connexion déjà acceptée avec le mot de passe du serveur, et ne vaut que pour cette connexion :
 *   toute autre commande admin, et le journal en direct, sont refusés à une connexion qui ne l'a pas donnée ;
 * - comparaison à temps constant des empreintes ; 5 mauvaises clés en 10 minutes bloquent l'adresse 15 minutes ;
 * - chaque ouverture, refus et action est écrit dans le journal du serveur, avec l'adresse.
 *
 * @param {object} deps
 * @param {string|null} deps.adminKeyHash empreinte SHA-256 (hexadécimal) de ADMIN_SECRET_KEY, null : panneau fermé
 * @param {import('./log-buffer').LogBuffer} deps.logBuffer
 * @param {import('./remote-storage').UpstashStorage|null} deps.storage
 * @param {object} deps.hosting { provider, commit } (voir index.js)
 * @param {object} deps.updates { state(), check(), deploy | null } : dernière version publiée, déploiement Render (voir index.js)
 * @param {object} deps.server { clientsById, registry, sessions, codes, nicknames, send, label, kick, closeSession, announce, announcement, restart }
 */
function createAdmin({ adminKeyHash, logBuffer, storage, logger, hosting = {}, updates = null, server }) {
  const guard = new AuthGuard(ADMIN_GUARD);
  const expected = adminKeyHash ? Buffer.from(adminKeyHash, 'hex') : null;
  /** Connexions qui ont donné la clé : elles reçoivent le journal en direct */
  const admins = new Set();
  const startedAt = Date.now() - Math.round(process.uptime() * 1000);
  let deployRequestedAt = 0;

  const { send, label } = server;
  const done = (client, request, message) => send(client, { type: MESSAGE_TYPES.ADMIN_DONE, request, message });
  const fail = (code, message) => new SessionError(code, message);
  const who = (client) => `${label(client)} (${client.ip})`;

  logBuffer.subscribe((entry) => {
    if (admins.size === 0) return;
    const serialized = { type: MESSAGE_TYPES.ADMIN_LOG, entry };
    for (const client of admins) send(client, serialized);
  });

  function authenticate(client, { key }) {
    const deny = (code, message) => send(client, { type: MESSAGE_TYPES.ADMIN_DENIED, code, message });
    if (!expected) {
      deny(ERROR_CODES.ADMIN_DISABLED, 'Administration désactivée sur ce serveur : définissez ADMIN_SECRET_KEY (16 caractères minimum), puis redémarrez-le.');
      return;
    }
    if (guard.isBanned(client.ip)) {
      deny(ERROR_CODES.TOO_MANY_ATTEMPTS, 'Trop de clés erronées : réessayez dans 15 minutes.');
      return;
    }
    if (!timingSafeEqual(sha256(key), expected)) {
      guard.recordFailure(client.ip);
      logger.warn(`[admin] clé refusée pour ${who(client)}`);
      deny(ERROR_CODES.INVALID_ADMIN_KEY, 'Clé d\'administration incorrecte.');
      return;
    }
    guard.recordSuccess(client.ip);
    const already = admins.has(client);
    client.admin = true;
    admins.add(client);
    send(client, { type: MESSAGE_TYPES.ADMIN_READY, logs: logBuffer.entries(), logSize: logBuffer.size });
    if (!already) logger.info(`[admin] panneau ouvert par ${who(client)}`);
  }

  function forget(client) {
    if (!admins.delete(client)) return;
    client.admin = false;
  }

  /* ---------- État ---------- */

  // Jamais l'adresse IP des joueurs : le panneau n'en a pas besoin (l'expulsion passe par l'identité du joueur)
  function clientInfo(client) {
    return {
      id: client.id,
      nickname: client.nickname,
      version: client.version,
      sessionCode: client.session?.code ?? null,
      connected: Boolean(client.socket),
      connectedAt: client.connectedAt,
      admin: client.admin === true,
    };
  }

  /** Dernière version publiée (vérifiée au démarrage puis chaque jour) et possibilité de mettre à jour d'ici. */
  function updateInfo() {
    const state = updates?.state() ?? { enabled: false, latest: null, checkedAt: null, error: null };
    return { ...state, current: VERSION, canDeploy: Boolean(updates?.deploy), deployRequestedAt: deployRequestedAt || null };
  }

  async function status() {
    const { clientsById, registry } = server;
    const memory = process.memoryUsage();
    const sessions = registry.all().map((session) => {
      const snapshot = session.snapshot();
      return {
        code: session.code,
        name: snapshot.name,
        locked: snapshot.locked,
        managerId: snapshot.managerId,
        channels: snapshot.channels.map(({ id, name }) => ({ id, name })),
        members: snapshot.members.map(({ id, nickname, channelId, connected, role }) => {
          const client = clientsById.get(id);
          return { id, nickname, channelId, connected, role, version: client?.version ?? null };
        }),
      };
    });
    return {
      type: MESSAGE_TYPES.ADMIN_STATUS,
      at: Date.now(),
      server: {
        version: VERSION,
        node: process.version,
        startedAt,
        uptimeSec: Math.round(process.uptime()),
        memory: { rss: memory.rss, heapUsed: memory.heapUsed, heapTotal: memory.heapTotal },
        provider: hosting.provider ?? null,
        commit: hosting.commit ?? null,
        connections: clientsById.size,
        reservedNicknames: server.nicknames.size,
        reservedCodes: server.codes.size,
        savedSessions: server.sessions.size,
      },
      storage: storage
        ? { enabled: true, host: storage.host, prefix: storage.prefix, ...storage.status(), ...(await storage.ping()) }
        : { enabled: false },
      announcement: server.announcement(),
      update: updateInfo(),
      sessions,
      clients: [...clientsById.values()].map(clientInfo),
    };
  }

  /* ---------- Données (sessions gardées, codes, Upstash) ---------- */

  async function storageReport() {
    const running = new Set(server.registry.all().map((session) => session.code));
    let keys = null;
    let truncated = false;
    let error = null;
    if (storage) {
      try {
        ({ keys, truncated } = await storage.listKeys());
      } catch (err) {
        error = err.message;
      }
    }
    return {
      type: MESSAGE_TYPES.ADMIN_STORAGE,
      storage: storage ? { enabled: true, host: storage.host, prefix: storage.prefix, keys, truncated, error } : { enabled: false },
      saved: server.sessions.list().map((entry) => ({ ...entry, running: running.has(entry.code) }))
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))),
      reservedCodes: server.codes.size,
      reservedNicknames: server.nicknames.size,
    };
  }

  async function deleteKey(client, { key }) {
    if (!storage) throw fail(ERROR_CODES.STORAGE_UNAVAILABLE, 'Upstash n\'est pas configuré sur ce serveur.');
    if (storage.liveKeys.includes(key)) {
      throw fail(ERROR_CODES.KEY_PROTECTED, 'Cette clé contient les pseudos, codes ou sessions de ce serveur : elle ne se supprime pas d\'un bloc (le serveur la réécrirait). Supprimez plutôt une session gardée, ou lancez la purge.');
    }
    let existed;
    try {
      existed = await storage.deleteKey(key);
    } catch (err) {
      throw fail(ERROR_CODES.STORAGE_UNAVAILABLE, err.message);
    }
    logger.info(`[admin] clé Upstash « ${key} » supprimée par ${who(client)}`);
    done(client, MESSAGE_TYPES.ADMIN_DELETE_KEY, existed ? `Clé « ${key} » supprimée.` : `La clé « ${key} » n'existait plus.`);
    send(client, await storageReport());
  }

  async function deleteSaved(client, { code }) {
    if (server.registry.get(code)) throw fail(ERROR_CODES.NOT_ALLOWED, `La session ${code} est en cours : fermez-la d'abord.`);
    const removed = server.sessions.removeMany([code]);
    // La réservation de son code part avec elle (un code remplacé reste écarté : il ne doit jamais resservir)
    const reservation = server.codes.list().find((entry) => entry.code === code);
    if (reservation && !reservation.retired) server.codes.removeMany([code]);
    if (!removed && !reservation) throw fail(ERROR_CODES.SESSION_NOT_FOUND, `Aucune session gardée sous le code ${code}.`);
    logger.info(`[admin] session gardée ${code} supprimée par ${who(client)}`);
    done(client, MESSAGE_TYPES.ADMIN_DELETE_SAVED, `Session gardée ${code} supprimée.`);
    send(client, await storageReport());
  }

  /**
   * Données périmées : sessions gardées et réservations de codes inutilisées depuis `days` jours (jamais celles en cours),
   * et clés orphelines du préfixe de ce serveur chez Upstash. Les pseudos réservés ne sont jamais purgés.
   */
  async function purge(client, { days, dryRun }) {
    const cutoff = Date.now() - days * DAY_MS;
    const older = (iso) => {
      const time = Date.parse(iso);
      return Number.isFinite(time) && time < cutoff;
    };
    const running = new Set(server.registry.all().map((session) => session.code));
    const saved = server.sessions.list();
    const staleSessions = saved.filter((entry) => older(entry.updatedAt) && !running.has(entry.code)).map((entry) => entry.code);
    const keptSessions = new Set(saved.map((entry) => entry.code).filter((code) => !staleSessions.includes(code)));
    const staleCodes = server.codes.list()
      .filter((entry) => older(entry.usedAt) && !running.has(entry.code) && !keptSessions.has(entry.code))
      .map((entry) => entry.code);
    let orphanKeys = [];
    let storageError = null;
    if (storage) {
      try {
        orphanKeys = (await storage.listKeys()).keys.filter((key) => key.ours && !key.live).map((key) => key.key);
      } catch (err) {
        storageError = err.message;
      }
    }

    if (!dryRun) {
      server.sessions.removeMany(staleSessions);
      server.codes.removeMany(staleCodes);
      for (const key of orphanKeys) {
        try {
          await storage.deleteKey(key);
        } catch (err) {
          storageError = err.message;
        }
      }
      logger.info(`[admin] purge (plus de ${days} jours) par ${who(client)} : ${staleSessions.length} session(s) gardée(s), ${staleCodes.length} code(s), ${orphanKeys.length} clé(s) orpheline(s)`);
    }
    send(client, { type: MESSAGE_TYPES.ADMIN_PURGE, days, dryRun, sessions: staleSessions, codes: staleCodes, keys: orphanKeys, storageError });
    if (!dryRun) send(client, await storageReport());
  }

  /* ---------- Pseudos réservés ---------- */

  /** Joueurs connectés qui ont une identité (toutes les versions récentes) : { client, tokenHash }. */
  function identifiedClients() {
    return [...server.clientsById.values()]
      .filter((client) => client.identityToken)
      .map((client) => ({ client, tokenHash: hashToken(client.identityToken) }));
  }

  /**
   * Tous les pseudos réservés, du plus ancien au plus récent, avec l'appareil propriétaire (null : bloqué) et le joueur
   * qui l'utilise en ce moment ; et les joueurs connectés, à qui le panneau peut donner un pseudo.
   */
  function nicknamesReport() {
    const connected = identifiedClients();
    const usingNow = new Map();
    for (const { client, tokenHash } of connected) {
      if (client.nickname) usingNow.set(nicknameKey(client.nickname), { client, tokenHash });
    }
    return {
      type: MESSAGE_TYPES.ADMIN_NICKNAMES,
      at: Date.now(),
      max: server.nicknames.maxEntries ?? null,
      nicknames: server.nicknames.list().map((entry) => {
        const user = usingNow.get(entry.key);
        return {
          nickname: entry.nickname,
          device: deviceOf(entry.tokenHash),
          registeredAt: entry.registeredAt,
          online: Boolean(user),
          // Pseudo donné à un autre appareil (ou bloqué) pendant que son ancien propriétaire l'utilise : il le garde jusqu'à sa déconnexion
          otherDevice: Boolean(user) && user.tokenHash !== entry.tokenHash,
          sessionCode: user?.client.session?.code ?? null,
        };
      }),
      clients: connected.map(({ client, tokenHash }) => ({
        id: client.id,
        nickname: client.nickname,
        device: deviceOf(tokenHash),
        sessionCode: client.session?.code ?? null,
        self: false,
      })),
    };
  }

  function sendNicknames(client) {
    const report = nicknamesReport();
    for (const entry of report.clients) entry.self = entry.id === client.id;
    send(client, report);
  }

  /** Empreinte du propriétaire choisi dans le panneau (voir parseOwner dans protocol.js) ; null : inchangé. */
  function ownerHash(owner) {
    if (owner.type === 'keep') return null;
    if (owner.type === 'nobody') return BLOCKED_TOKEN_HASH;
    if (owner.type === 'client') {
      const target = server.clientsById.get(owner.clientId);
      if (!target?.identityToken) throw fail(ERROR_CODES.CLIENT_NOT_FOUND, 'Ce joueur n\'est plus connecté.');
      return hashToken(target.identityToken);
    }
    const hashes = new Set([
      ...server.nicknames.list().map((entry) => entry.tokenHash),
      ...identifiedClients().map((entry) => entry.tokenHash),
    ].filter((hash) => hash !== BLOCKED_TOKEN_HASH && hash.startsWith(owner.device)));
    if (hashes.size !== 1) throw fail(ERROR_CODES.NICKNAME_NOT_FOUND, `L'appareil ${owner.device} n'a plus de pseudo réservé et n'est pas connecté.`);
    return [...hashes][0];
  }

  /** « l'appareil de Léa » (connectée), sinon « l'appareil 3fa2c1b09e4d » */
  function deviceLabel(tokenHash) {
    const user = identifiedClients().find((entry) => entry.tokenHash === tokenHash && entry.client.nickname);
    return user ? `l'appareil de ${user.client.nickname}` : `l'appareil ${deviceOf(tokenHash)}`;
  }

  /** NicknameError (registre) en refus lisible par le panneau. */
  function putNickname(change) {
    try {
      return server.nicknames.put(change);
    } catch (err) {
      if (!(err instanceof NicknameError)) throw err;
      const codes = { missing: ERROR_CODES.NICKNAME_NOT_FOUND, taken: ERROR_CODES.NICKNAME_RESERVED, full: ERROR_CODES.SERVER_FULL, write: ERROR_CODES.SAVE_FAILED };
      throw fail(codes[err.reason], err.message);
    }
  }

  function addNickname(client, { nickname, owner }) {
    const entry = putNickname({ nickname, tokenHash: ownerHash(owner) });
    logger.info(`[admin] pseudo « ${entry.nickname} » réservé (${deviceOf(entry.tokenHash) ?? 'bloqué'}) par ${who(client)}`);
    done(client, MESSAGE_TYPES.ADMIN_NICKNAME_ADD, entry.tokenHash === BLOCKED_TOKEN_HASH
      ? `Pseudo « ${entry.nickname} » bloqué : personne ne peut le prendre.`
      : `Pseudo « ${entry.nickname} » réservé pour ${deviceLabel(entry.tokenHash)}.`);
    sendNicknames(client);
  }

  function editNickname(client, { nickname, newNickname, owner }) {
    const before = server.nicknames.list().find((entry) => entry.key === nicknameKey(nickname));
    if (!before) throw fail(ERROR_CODES.NICKNAME_NOT_FOUND, `Le pseudo « ${nickname} » n'est plus réservé.`);
    const tokenHash = ownerHash(owner);
    if (newNickname === before.nickname && (tokenHash === null || tokenHash === before.tokenHash)) {
      done(client, MESSAGE_TYPES.ADMIN_NICKNAME_EDIT, 'Aucun changement.');
      return;
    }
    const entry = putNickname({ from: before.nickname, nickname: newNickname, tokenHash });
    const renamed = entry.nickname !== before.nickname;
    const moved = entry.tokenHash !== before.tokenHash;
    logger.info(`[admin] pseudo « ${before.nickname} » modifié par ${who(client)}${renamed ? ` : devient « ${entry.nickname} »` : ''}${moved ? ` (${deviceOf(before.tokenHash) ?? 'bloqué'} → ${deviceOf(entry.tokenHash) ?? 'bloqué'})` : ''}`);
    let text = renamed ? `« ${before.nickname} » devient « ${entry.nickname} »` : `Pseudo « ${entry.nickname} »`;
    if (moved) {
      text += renamed ? ',' : '';
      text += entry.tokenHash === BLOCKED_TOKEN_HASH ? ' bloqué : personne ne peut le prendre' : ` donné à ${deviceLabel(entry.tokenHash)}`;
    }
    done(client, MESSAGE_TYPES.ADMIN_NICKNAME_EDIT, `${text}.`);
    sendNicknames(client);
  }

  function removeNickname(client, { nickname }) {
    let removed;
    try {
      removed = server.nicknames.remove(nickname);
    } catch (err) {
      throw fail(ERROR_CODES.SAVE_FAILED, err.message);
    }
    if (!removed) throw fail(ERROR_CODES.NICKNAME_NOT_FOUND, `Le pseudo « ${nickname} » n'est plus réservé.`);
    logger.info(`[admin] pseudo « ${removed.nickname} » libéré par ${who(client)}`);
    done(client, MESSAGE_TYPES.ADMIN_NICKNAME_REMOVE, `Pseudo « ${removed.nickname} » libéré : le prochain joueur qui l'utilise le réserve.`);
    sendNicknames(client);
  }

  /* ---------- Modération ---------- */

  function kick(client, { clientId, minutes }) {
    const target = server.clientsById.get(clientId);
    if (!target) throw fail(ERROR_CODES.CLIENT_NOT_FOUND, 'Ce joueur n\'est plus connecté.');
    if (target === client) throw fail(ERROR_CODES.NOT_ALLOWED, 'Vous ne pouvez pas vous expulser vous-même.');
    const name = target.nickname ?? 'joueur sans pseudo';
    server.kick(target, minutes);
    logger.info(`[admin] ${label(target)} (${target.ip}) expulsé pour ${minutes} min par ${who(client)}`);
    done(client, MESSAGE_TYPES.ADMIN_KICK, `${name} expulsé du serveur.`);
  }

  function closeSession(client, { code }) {
    const session = server.registry.get(code);
    if (!session) throw fail(ERROR_CODES.SESSION_NOT_FOUND, `La session ${code} n'est plus en cours.`);
    const count = server.closeSession(session);
    logger.info(`[admin] session ${code} fermée de force par ${who(client)} (${count} membre(s) renvoyé(s) à l'accueil)`);
    done(client, MESSAGE_TYPES.ADMIN_CLOSE_SESSION, `Session ${code} fermée.`);
  }

  function announce(client, { message }) {
    server.announce(message);
    logger.info(message ? `[admin] annonce de ${who(client)} : ${message}` : `[admin] annonce retirée par ${who(client)}`);
    done(client, MESSAGE_TYPES.ADMIN_ANNOUNCE, message ? 'Annonce affichée chez tous les joueurs.' : 'Annonce retirée.');
  }

  function restart(client) {
    logger.info(`[admin] redémarrage demandé par ${who(client)}`);
    done(client, MESSAGE_TYPES.ADMIN_RESTART, 'Redémarrage du serveur…');
    setTimeout(() => server.restart(), RESTART_DELAY_MS);
  }

  async function checkUpdate(client) {
    const state = updates ? await updates.check() : null;
    if (!state?.enabled) {
      done(client, MESSAGE_TYPES.ADMIN_UPDATE_CHECK, 'Recherche de mises à jour désactivée sur ce serveur (UPDATE_CHECK=off).');
      return;
    }
    if (state.error) {
      done(client, MESSAGE_TYPES.ADMIN_UPDATE_CHECK, `Vérification impossible pour le moment (${state.error}).`);
      return;
    }
    done(client, MESSAGE_TYPES.ADMIN_UPDATE_CHECK, compareVersions(state.latest, VERSION) > 0
      ? `Version ${state.latest} disponible (ce serveur est en ${VERSION}).`
      : `Serveur à jour (version ${VERSION}).`);
  }

  async function deploy(client) {
    if (!updates?.deploy) {
      throw fail(ERROR_CODES.DEPLOY_UNAVAILABLE, 'Mise à jour depuis le panneau indisponible : ajoutez RENDER_DEPLOY_HOOK_URL dans Render (voir l\'aide).');
    }
    const since = Date.now() - deployRequestedAt;
    if (since < DEPLOY_COOLDOWN_MS) {
      const ago = since < 60000 ? 'moins d\'une minute' : `${Math.round(since / 60000)} min`;
      throw fail(ERROR_CODES.DEPLOY_UNAVAILABLE, `Mise à jour déjà demandée il y a ${ago} : Render la construit.`);
    }
    logger.info(`[admin] mise à jour demandée à Render par ${who(client)}`);
    try {
      await updates.deploy();
    } catch (err) {
      logger.warn(`[!] [admin] mise à jour refusée : ${err.message}`);
      throw fail(ERROR_CODES.DEPLOY_FAILED, `${err.message}. Vérifiez RENDER_DEPLOY_HOOK_URL dans Render.`);
    }
    deployRequestedAt = Date.now();
    logger.info('[admin] Render construit la dernière version du serveur : il remplacera celui-ci dans quelques minutes.');
    done(client, MESSAGE_TYPES.ADMIN_DEPLOY, 'Mise à jour lancée : Render construit la dernière version (quelques minutes), puis remplace le serveur. Les joueurs seront coupés quelques secondes, puis se reconnecteront seuls.');
  }

  /** Une commande admin (voir ADMIN_TYPES) : la clé d'abord, sinon refus. */
  async function handle(client, message) {
    if (message.type === MESSAGE_TYPES.ADMIN_AUTH) {
      authenticate(client, message);
      return;
    }
    if (!admins.has(client)) throw fail(ERROR_CODES.ADMIN_REQUIRED, 'Clé d\'administration requise.');
    switch (message.type) {
      case MESSAGE_TYPES.ADMIN_LOGOUT: forget(client); return;
      case MESSAGE_TYPES.ADMIN_STATUS: send(client, await status()); return;
      case MESSAGE_TYPES.ADMIN_STORAGE: send(client, await storageReport()); return;
      case MESSAGE_TYPES.ADMIN_DELETE_KEY: await deleteKey(client, message); return;
      case MESSAGE_TYPES.ADMIN_DELETE_SAVED: await deleteSaved(client, message); return;
      case MESSAGE_TYPES.ADMIN_PURGE: await purge(client, message); return;
      case MESSAGE_TYPES.ADMIN_KICK: kick(client, message); return;
      case MESSAGE_TYPES.ADMIN_CLOSE_SESSION: closeSession(client, message); return;
      case MESSAGE_TYPES.ADMIN_ANNOUNCE: announce(client, message); return;
      case MESSAGE_TYPES.ADMIN_RESTART: restart(client); return;
      case MESSAGE_TYPES.ADMIN_UPDATE_CHECK: await checkUpdate(client); return;
      case MESSAGE_TYPES.ADMIN_DEPLOY: await deploy(client); return;
      case MESSAGE_TYPES.ADMIN_NICKNAMES: sendNicknames(client); return;
      case MESSAGE_TYPES.ADMIN_NICKNAME_ADD: addNickname(client, message); return;
      case MESSAGE_TYPES.ADMIN_NICKNAME_EDIT: editNickname(client, message); return;
      case MESSAGE_TYPES.ADMIN_NICKNAME_REMOVE: removeNickname(client, message); return;
      default:
    }
  }

  return { handle, forget, prune: () => guard.prune() };
}

module.exports = { createAdmin, ADMIN_GUARD };
