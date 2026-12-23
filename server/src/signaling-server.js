const { randomUUID, randomBytes } = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const {
  MESSAGE_TYPES, ERROR_CODES, SESSION_STATUS, RELAYED_TYPES, COMMAND_PERMISSIONS, MANAGER_TYPES, ADMIN_TYPES, parseMessage,
} = require('./protocol');
const { SessionRegistry, SessionError, NO_MUTES } = require('./session');
const { RateLimiter, AuthGuard } = require('./security');
const { verifyPassword } = require('./password');
const { NicknameRegistry } = require('./nickname-registry');
const { CodeRegistry } = require('./code-registry');
const { SessionStore } = require('./session-store');
const { hashToken } = require('./reservation-file');
const { createAdmin } = require('./admin');
const { LogBuffer } = require('./log-buffer');
const { VERSION, MIN_CLIENT_VERSION } = require('./version');

// Code de fermeture WebSocket d'un départ volontaire (le client quitte, ce n'est pas une coupure)
const NORMAL_CLOSURE = 1000;
// Connexion refusée (mot de passe, blocage, pseudo) : la raison est dans le message envoyé juste avant
const REJECTED_CLOSE_CODE = 1008;

const LIMITS = Object.freeze({
  // Au-delà : message ignoré (une offre SDP audio fait quelques Ko)
  maxMessageBytes: 16 * 1024,
  // Au-delà : connexion coupée par ws (protection mémoire)
  maxPayloadBytes: 128 * 1024,
  messagesPerSecond: 10,
  // Contre un flot de connexions : chaque vérification du mot de passe (scrypt) coûte cher, volontairement.
  // Large pour une soirée en réseau local derrière une seule adresse (une session compte 24 membres au plus)
  maxConnectionsPerIp: 50,
  // Vérifications du mot de passe en cours en même temps : par adresse, et pour tout le serveur
  maxPendingAuthPerIp: 10,
  maxPendingAuth: 100,
  authTimeoutMs: 5000,
  // Délai maximal pour livrer un message auth_error avant de détruire le socket
  authErrorFlushMs: 1000,
  heartbeatIntervalMs: 15000,
  // Durée pendant laquelle un client coupé garde sa place (micro-coupure réseau)
  resumeGraceMs: 20000,
  // Messages gardés pour un client coupé, renvoyés à sa reprise
  maxPendingMessages: 200,
  maxSessions: 200,
  maxMembersPerSession: 24,
  maxChannelsPerSession: 20,
  // check-sessions : codes différents vérifiés par adresse et par heure. Assez pour une soirée en réseau local (les joueurs
  // y ont les mêmes favoris), bien trop peu pour chercher des codes au hasard (il y en a 1,7 million)
  checkedCodesPerIp: 100,
  checkedCodesWindowMs: 60 * 60 * 1000,
});

/**
 * Serveur de signalisation par sessions. Il ne transporte jamais l'audio, seulement :
 * - l'état des sessions (canaux, membres, gérant, règles de diffusion), envoyé à chaque changement ;
 * - le routage de chaque membre (qui l'entend sur chaque cible, avec qui se connecter) ;
 * - les messages WebRTC (offer / answer / ice-candidate), relayés uniquement entre pairs
 *   que la matrice de routage autorise.
 *
 * Chaque connexion a un jeton de reprise : si le WebSocket coupe, le client garde sa place
 * pendant `resumeGraceMs` et la reprend en se reconnectant avec ce jeton.
 *
 * Anti-usurpation : un pseudo appartient au jeton d'identité du PC qui l'a utilisé le premier.
 * Il est vérifié à la connexion (s'il est fourni) puis à chaque création ou entrée dans une session,
 * où il est réellement utilisé : sinon on pourrait se connecter sous son pseudo et rejoindre sous un autre.
 *
 * `server` : serveur HTTP(S) existant (wss:// avec un serveur HTTPS) ; à défaut, écoute
 * en ws:// sur `port` (tests). `passwordHash` : empreinte scrypt du mot de passe du serveur.
 * `nicknames` : registre des pseudos réservés (en mémoire par défaut ; users.json en production).
 * `codes` : registre des codes de session réservés (en mémoire par défaut ; session-codes.json en production).
 * `sessions` : sessions gardées, retrouvées en revenant sous leur code (en mémoire par défaut ; sessions.json en production).
 * `trustProxy` : derrière un reverse proxy, l'adresse du client vient de X-Forwarded-For. Sinon tous les joueurs auraient
 * celle du proxy, et 5 erreurs d'un seul les bloqueraient tous. À n'activer que si le port n'est joignable que par le proxy.
 */
function createSignalingServer({
  server, port, host, passwordHash, logger = console, limits = {}, nicknames = new NicknameRegistry(), codes = new CodeRegistry(), sessions = new SessionStore(), trustProxy = false,
  // Panneau d'administration (voir admin.js) : empreinte de ADMIN_SECRET_KEY (null : fermé), stockage Upstash, journal en mémoire,
  // hébergeur, et redémarrage (index.js : tout enregistrer, puis quitter pour que Render ou Docker relancent le serveur)
  adminKeyHash = null, storage = null, logBuffer = new LogBuffer(), hosting = {}, updates = null, onRestart = () => process.exit(0),
}) {
  const config = { ...LIMITS, ...limits };
  const authGuard = new AuthGuard();
  const registry = new SessionRegistry({
    maxSessions: config.maxSessions,
    sessionLimits: { maxMembers: config.maxMembersPerSession, maxChannels: config.maxChannelsPerSession },
    isCodeReserved: (code) => codes.isReserved(code) || sessions.has(code),
  });
  /** @type {Map<string, object>} jeton de reprise -> client */
  const clientsByToken = new Map();
  /** @type {Map<string, object>} identifiant -> client */
  const clientsById = new Map();
  /** @type {Map<string, number>} joueurs expulsés par l'administrateur : « id:<empreinte> » ou « ip:<adresse> » -> fin du blocage (ms) */
  const kickedUntil = new Map();
  /** @type {Map<string, { firstAt: number, codes: Set<string> }>} codes vérifiés par check-sessions, par adresse (voir handleCheckSessions) */
  const checkedCodes = new Map();
  /** Bandeau de l'administrateur, montré à tous et à chaque connexion : { message, at } ou null */
  let announcement = null;

  const admin = createAdmin({
    adminKeyHash, logBuffer, storage, logger, hosting, updates,
    server: {
      clientsById, registry, sessions, codes, nicknames, send, label,
      kick: kickClient,
      closeSession: closeSessionByAdmin,
      announce: setAnnouncement,
      announcement: () => announcement,
      restart: onRestart,
    },
  });

  const wss = server
    ? new WebSocketServer({ server, maxPayload: config.maxPayloadBytes })
    : new WebSocketServer({ port, host, maxPayload: config.maxPayloadBytes });

  /* ---------- Envoi ---------- */

  /** `buffered` : garder le message si le client est en coupure (sinon il est perdu). */
  function send(client, message, { buffered = false } = {}) {
    sendRaw(client, JSON.stringify(message), { buffered });
  }

  function sendRaw(client, serialized, { buffered = false } = {}) {
    if (client.socket?.readyState === WebSocket.OPEN) {
      client.socket.send(serialized);
      return true;
    }
    if (buffered && client.graceTimer) {
      if (client.pending.length >= config.maxPendingMessages) client.pending.shift();
      client.pending.push(serialized);
    }
    return false;
  }

  function sendError(client, request, code, message) {
    send(client, { type: MESSAGE_TYPES.ERROR, code, message, request });
  }

  function nameError(nickname, request = undefined) {
    return {
      type: MESSAGE_TYPES.NAME_ERROR,
      code: ERROR_CODES.NICKNAME_RESERVED,
      message: 'Ce pseudo est déjà réservé par un autre joueur.',
      nickname,
      request,
    };
  }

  function label(client) {
    return client.nickname ? `${client.nickname} (${client.id.slice(0, 8)})` : client.id.slice(0, 8);
  }

  /* ---------- Diffusion de l'état ---------- */

  /**
   * Envoie à chaque membre l'état de la session et son routage s'ils ont changé, puis met à jour
   * l'audience de ceux qui parlent et annule les émissions que ce changement ne permet plus.
   */
  function publish(session) {
    sessions.save(session.code, session.persistentState());
    const revoked = session.reconcileTransmissions();
    // Même état pour tous, sauf pour ceux à qui les canaux sont masqués : chacun reçoit alors le sien (voir Session.snapshot)
    let sharedState = null;
    const stateFor = (memberId) => {
      if (session.isChannelBound(memberId)) return JSON.stringify({ type: MESSAGE_TYPES.SESSION, ...session.snapshot(memberId) });
      sharedState ??= JSON.stringify({ type: MESSAGE_TYPES.SESSION, ...session.snapshot() });
      return sharedState;
    };
    const routing = session.computeRouting();

    for (const [memberId, own] of routing) {
      const client = clientsById.get(memberId);
      if (!client) continue;
      client.routing = { ...own, peerIds: new Set(own.peers.map((p) => p.id)) };

      // Un client en coupure recevra l'état complet à sa reprise (rien n'est mis en attente)
      const state = stateFor(memberId);
      if (state !== client.lastState && sendRaw(client, state)) client.lastState = state;
      const routingMessage = JSON.stringify({ type: MESSAGE_TYPES.ROUTING, ...own });
      if (routingMessage !== client.lastRouting && sendRaw(client, routingMessage)) client.lastRouting = routingMessage;
    }
    for (const memberId of routing.keys()) {
      const client = clientsById.get(memberId);
      if (client) refreshSpeaking(client);
    }
    // Après le routage : le client doit savoir ce qui reste permis pour redemander la parole
    for (const { memberId, requestId } of revoked) {
      const client = clientsById.get(memberId);
      if (client) send(client, { type: MESSAGE_TYPES.TX_REVOKED, requestId });
    }
  }

  /* ---------- Indicateur « en train de parler » ---------- */

  /** Qui est prévenu : ceux qui entendent la cible, et personne d'autre, pas même le gérant. */
  function speakingListeners(client, target) {
    return new Set(client.routing?.audience[target]);
  }

  function notifySpeaking(client, target, listenerIds, active) {
    const message = JSON.stringify({ type: MESSAGE_TYPES.SPEAKING, from: client.id, target, active });
    for (const id of listenerIds) {
      const listener = clientsById.get(id);
      if (listener) sendRaw(listener, message);
    }
  }

  /**
   * Met l'indicateur en accord avec les émissions en cours : prévenir quand une émission commence
   * ou finit, et les arrivants ou les partants quand une audience change pendant qu'on parle.
   */
  function refreshSpeaking(client) {
    const transmitted = new Set(client.session.transmissions.targetsOf(client.id));
    for (const target of transmitted) {
      if (client.speaking.has(target)) continue;
      const listeners = speakingListeners(client, target);
      client.speaking.set(target, listeners);
      notifySpeaking(client, target, listeners, true);
    }
    for (const [target, previous] of client.speaking) {
      const current = transmitted.has(target) ? speakingListeners(client, target) : new Set();
      notifySpeaking(client, target, [...current].filter((id) => !previous.has(id)), true);
      notifySpeaking(client, target, [...previous].filter((id) => !current.has(id)), false);
      if (transmitted.has(target)) client.speaking.set(target, current);
      else client.speaking.delete(target);
    }
  }

  /** Ses émissions s'arrêtent (départ, coupure) : la cible est libre pour les autres. */
  function stopSpeaking(client) {
    client.session?.transmissions.releaseAll(client.id);
    for (const [target, listeners] of client.speaking) notifySpeaking(client, target, listeners, false);
    client.speaking.clear();
  }

  /* ---------- Prise de parole ---------- */

  /**
   * Le serveur arbitre ; le client n'ouvre son micro qu'à la réponse tx_granted.
   * RAD prioritaire : l'émission qui occupait le canal visé est coupée (tx_revoked, reason 'priority') avant
   * que la parole soit accordée, sans attendre que la personne lâche sa touche.
   */
  function handleTxRequest(client, { requestId, targets }) {
    const { granted, occupant, preempted, reason, mutedBy } = client.session
      ? client.session.requestTransmission(client.id, requestId, targets, mutesOf)
      : { granted: false, occupant: null, preempted: [] };
    if (!granted) {
      send(client, { type: MESSAGE_TYPES.TX_DENIED, requestId, targets, by: occupant, ...(reason ? { reason } : {}) });
      return;
    }
    for (const cut of preempted) {
      const cutClient = clientsById.get(cut.memberId);
      if (!cutClient) continue;
      send(cutClient, { type: MESSAGE_TYPES.TX_REVOKED, requestId: cut.requestId, reason: 'priority', by: client.id });
      // Son indicateur « en train de parler » s'éteint chez ceux qui l'entendaient
      refreshSpeaking(cutClient);
      logger.info(`[>] ${label(client)} prend la parole en RAD prioritaire et coupe ${label(cutClient)} (${client.session.code})`);
    }
    send(client, { type: MESSAGE_TYPES.TX_GRANTED, requestId, targets, ...(mutedBy ? { mutedBy: true } : {}) });
    refreshSpeaking(client);
  }

  /** Sourdines annoncées par ce membre (voir handleSetMutes) ; aucune s'il n'en a pas annoncé. */
  function mutesOf(memberId) {
    return clientsById.get(memberId)?.mutes ?? NO_MUTES;
  }

  /**
   * « Libérer mon pseudo » : seulement le sien (réservé à son jeton) et hors session, où il sert encore. Le joueur qui
   * l'utilise ensuite le réserve à son tour ; l'application oublie le pseudo, pour ne pas le reprendre à la reconnexion.
   */
  function handleReleaseNickname(client, { nickname }) {
    let result;
    if (client.session) result = 'in-session';
    else if (!client.identityToken) result = 'other';
    else {
      try {
        result = nicknames.releaseOwn(nickname, client.identityToken);
      } catch (err) {
        logger.warn(`[!] pseudo « ${nickname} » non libéré : ${err.message}`);
        result = 'error';
      }
    }
    if (result === 'released') {
      logger.info(`[-] pseudo « ${nickname} » libéré par son joueur`);
      if (client.nickname?.toLocaleLowerCase('fr') === nickname.toLocaleLowerCase('fr')) client.nickname = null;
    }
    send(client, { type: MESSAGE_TYPES.NICKNAME_RELEASED, nickname, result });
  }

  /** Ce que donnerait join-session avec ce code (voir handleJoinSession), sans rien ouvrir. */
  function sessionStatus(code) {
    if (registry.get(code)) return SESSION_STATUS.OPEN;
    if (codes.isRetired(code)) return SESSION_STATUS.RETIRED;
    if (sessions.has(code)) return SESSION_STATUS.SAVED;
    if (codes.isReserved(code)) return SESSION_STATUS.RESERVED;
    return SESSION_STATUS.UNKNOWN;
  }

  /**
   * Quelles sessions existent encore (favoris et dernière session rejointe, au lancement de l'application). Sans limite, ce serait
   * un moyen d'essayer des codes au hasard : chaque adresse ne vérifie que checkedCodesPerIp codes différents par période, redemander
   * les mêmes ne coûte rien. Les codes au-delà (et tous, pour une adresse bloquée) ne sont pas vérifiés : l'application les garde.
   */
  function handleCheckSessions(client, { codes: requested }) {
    const results = {};
    if (!authGuard.isBanned(client.ip)) {
      const now = Date.now();
      let budget = checkedCodes.get(client.ip);
      if (!budget || now - budget.firstAt > config.checkedCodesWindowMs) {
        budget = { firstAt: now, codes: new Set() };
        checkedCodes.set(client.ip, budget);
      }
      for (const code of requested) {
        if (!budget.codes.has(code) && budget.codes.size >= config.checkedCodesPerIp) continue;
        budget.codes.add(code);
        results[code] = sessionStatus(code);
      }
    }
    const skipped = requested.length - Object.keys(results).length;
    if (skipped > 0) logger.warn(`[!] ${label(client)} : ${skipped} code(s) de session non vérifié(s) (limite par adresse atteinte)`);
    send(client, { type: MESSAGE_TYPES.SESSIONS_CHECKED, results });
  }

  /** Gardées tant que la connexion dure, session ou pas : l'application les renvoie à chaque reconnexion et à chaque changement. */
  function handleSetMutes(client, { members, channels }) {
    client.mutes = { members: new Set(members), channels: new Set(channels) };
  }

  function handleTxRelease(client, { requestId }) {
    if (!client.session) return;
    client.session.transmissions.release(client.id, requestId);
    refreshSpeaking(client);
  }

  /* ---------- Sessions ---------- */

  /**
   * Le client peut-il utiliser ce pseudo ? S'il est réservé par un autre joueur, name_error part
   * et la fonction retourne false ; la connexion reste ouverte pour essayer un autre pseudo.
   */
  function checkNickname(client, request, nickname) {
    if (!client.identityToken) {
      throw new SessionError(ERROR_CODES.IDENTITY_REQUIRED, 'Mettez à jour Atlas : ce serveur protège les pseudos et demande une version plus récente de l\'application.');
    }
    if (nicknames.isReservedByOther(nickname, client.identityToken)) {
      logger.warn(`[!] pseudo « ${nickname} » refusé pour ${label(client)} : réservé par un autre joueur`);
      send(client, nameError(nickname, request));
      return false;
    }
    if (!nicknames.hasRoomFor(nickname)) {
      throw new SessionError(ERROR_CODES.SERVER_FULL, 'Le serveur a atteint son nombre maximal de pseudos enregistrés.');
    }
    return true;
  }

  function enterSession(client, session, nickname, { previousChannelId } = {}) {
    session.addMember(client.id, nickname, client.identityToken, { previousChannelId });
    // Réservé à sa première utilisation réussie, jamais sur une tentative (mauvais code, session pleine…)
    if (nicknames.claim(nickname, client.identityToken)) logger.info(`[+] pseudo « ${nickname} » réservé`);
    client.session = session;
    client.nickname = nickname;
    client.lastState = null;
    client.lastRouting = null;
    publish(session);
    sendAvatarsTo(client);
    if (client.avatar) shareAvatar(client);
  }

  /** Retire le client de sa session ; `reason` lui est envoyée ('left', 'kicked'). */
  function exitSession(client, reason = null) {
    const { session } = client;
    if (!session) return;
    stopSpeaking(client);
    // Exclu (par le gérant ou par l'administrateur du serveur) : il ne revient pas d'office dans son canal
    session.removeMember(client.id, { rememberChannel: reason !== 'kicked' && reason !== 'kicked-by-admin' });
    Object.assign(client, { session: null, routing: null, lastState: null, lastRouting: null });
    if (reason) send(client, { type: MESSAGE_TYPES.SESSION_ENDED, reason, code: session.code }, { buffered: true });

    if (session.isEmpty) {
      // Le canal du dernier parti est gardé avec la session : il le retrouvera à son retour
      sessions.save(session.code, session.persistentState());
      registry.delete(session.code);
      logger.info(`[-] session ${session.code} fermée (plus aucun membre)`);
    } else {
      publish(session);
    }
  }

  /**
   * Nouvelle session, ou relance d'une session sous son code. Déjà en cours (son gérant était parti) :
   * il y retrouve sa place, canaux et règles intacts. Code en cours chez un autre gérant, réservé par
   * lui (fichier de session reçu d'un autre) ou remplacé (Régénérer) : la session reçoit un nouveau code.
   *
   * Session gardée de ce gérant : « Reprendre » (resume) la retrouve telle qu'elle était ; une sauvegarde
   * nommée en remplace le nom, les réglages, les canaux et les règles, les rôles et le verrou restent.
   */
  function handleCreateSession(client, { nickname, template, code, resume }) {
    if (!checkNickname(client, MESSAGE_TYPES.CREATE_SESSION, nickname)) return;

    const running = code ? registry.get(code) : null;
    if (running?.isManagerIdentity(client.identityToken)) {
      if (client.session === running) return;
      exitSession(client, 'left');
      enterSession(client, running, nickname);
      logger.info(`[+] ${label(client)} reprend sa session ${running.code}`);
      return;
    }

    const codeAvailable = code && !running && !codes.isRetired(code) && !codes.isReservedByOther(code, client.identityToken);
    const saved = codeAvailable ? sessions.ownedBy(code, client.identityToken) : null;
    const session = saved ? registry.restore(code, saved) : registry.create(codeAvailable ? code : null);
    if (template && !(saved && resume)) {
      try {
        if (saved) session.replaceArchitecture(template);
        else session.applyTemplate(template);
      } catch (err) {
        // Modèle refusé : la session n'est pas créée et le client reste où il était
        registry.delete(session.code);
        throw err;
      }
    }
    exitSession(client, 'left');
    enterSession(client, session, nickname);
    codes.claim(session.code, client.identityToken);
    const origin = template ? ` à partir d'un modèle (${session.channels.size} canaux)` : '';
    logger.info(`[+] session ${session.code} créée par ${label(client)}${origin}`);
  }

  function handleJoinSession(client, { code, nickname, previousChannelId }) {
    if (authGuard.isBanned(client.ip)) {
      throw new SessionError(ERROR_CODES.TOO_MANY_ATTEMPTS, 'Trop de codes erronés : réessayez dans une minute.');
    }
    if (!checkNickname(client, MESSAGE_TYPES.JOIN_SESSION, nickname)) return;
    let session = registry.get(code);
    let reopened = false;
    if (!session) {
      // Un code connu n'est pas un essai au hasard : un joueur peut réessayer en attendant la relance
      if (codes.isRetired(code)) throw new SessionError(ERROR_CODES.SESSION_INVALID, 'Cette session n\'est plus valide.');
      const saved = sessions.get(code);
      if (saved) {
        session = registry.restore(code, saved);
        reopened = true;
      } else if (codes.isReserved(code)) {
        throw new SessionError(ERROR_CODES.SESSION_NOT_OPEN, 'Cette session n\'est pas ouverte pour le moment : son gérant doit la relancer.');
      } else {
        // Un code se devine par essais successifs : les échecs comptent pour le blocage d'IP
        authGuard.recordFailure(client.ip);
        throw new SessionError(ERROR_CODES.SESSION_NOT_FOUND, `Aucune session avec le code ${code}.`);
      }
    }
    if (client.session === session) return;
    try {
      exitSession(client, 'left');
      enterSession(client, session, nickname, { previousChannelId });
    } catch (err) {
      // Personne n'a pu y entrer (verrouillée, gérant absent…) : elle reste simplement gardée
      if (reopened) registry.delete(code);
      throw err;
    }
    logger.info(`[+] ${label(client)} rejoint la session ${code}${reopened ? ' (rouverte)' : ''}`);
  }

  /** Actions réservées au gérant (MANAGER_TYPES), ou à ceux dont le rôle a l'option voulue (COMMAND_PERMISSIONS). */
  function handleManagerCommand(client, message) {
    const { session } = client;
    if (MANAGER_TYPES.has(message.type) && !session.isManager(client.id)) {
      throw new SessionError(ERROR_CODES.NOT_MANAGER, 'Action réservée au gérant de la session.');
    }
    const permission = COMMAND_PERMISSIONS.get(message.type);
    if (permission && !session.can(client.id, permission)) {
      throw new SessionError(ERROR_CODES.NOT_MANAGER, 'Votre rôle ne vous permet pas de faire cela.');
    }

    switch (message.type) {
      case MESSAGE_TYPES.CREATE_CHANNEL: session.createChannel(message.name); break;
      case MESSAGE_TYPES.RENAME_CHANNEL: session.renameChannel(message.channelId, message.name); break;
      case MESSAGE_TYPES.DELETE_CHANNEL: session.deleteChannel(message.channelId); break;
      case MESSAGE_TYPES.MOVE_CHANNEL: session.moveChannel(message.channelId, message.beforeId); break;
      case MESSAGE_TYPES.MOVE_MEMBER: session.moveMember(message.memberId, message.channelId); break;
      case MESSAGE_TYPES.SET_HEARING: session.setHearing(message.channelId, message.sourceId, message.enabled); break;
      case MESSAGE_TYPES.SET_BROADCAST: session.setBroadcast(message.channelId, message.enabled); break;
      case MESSAGE_TYPES.SET_ALL_HEARING: session.setAllHearing(message.enabled); break;
      case MESSAGE_TYPES.SET_PRIORITY: session.setPriority(message.channelId, message.enabled); break;
      case MESSAGE_TYPES.SET_MANAGER:
        session.setManager(message.memberId);
        // Le code suit la session : il appartient désormais au nouveau gérant
        codes.claim(session.code, session.members.get(message.memberId).identityToken);
        break;
      case MESSAGE_TYPES.REGENERATE_CODE: {
        const previousCode = session.code;
        registry.regenerateCode(session);
        // L'ancien code reste réservé, hors d'usage : il ne servira à aucune autre session, et qui
        // l'essaie apprend que cette session n'est plus valide
        codes.retire(previousCode);
        codes.claim(session.code, client.identityToken);
        sessions.remove(previousCode);
        logger.info(`[~] session ${previousCode} : nouveau code ${session.code}`);
        break;
      }
      case MESSAGE_TYPES.SET_LOCKED: session.setLocked(message.locked); break;
      case MESSAGE_TYPES.SET_ROLE: session.setRole(message.memberId, message.role); break;
      case MESSAGE_TYPES.SAVE_ROLE: session.saveCustomRole(message); break;
      case MESSAGE_TYPES.DELETE_ROLE: session.deleteCustomRole(message.id); break;
      case MESSAGE_TYPES.SET_DEFAULT_ROLE: session.setDefaultRole(message.role); break;
      case MESSAGE_TYPES.SET_DEFAULT_CHANNEL: session.setDefaultChannel(message.channelId); break;
      case MESSAGE_TYPES.SET_SESSION_SETTINGS: session.updateSettings(message); break;
      case MESSAGE_TYPES.KICK_MEMBER: {
        const target = clientsById.get(message.memberId);
        if (message.memberId === client.id || !target || target.session !== session) {
          throw new SessionError(ERROR_CODES.MEMBER_NOT_FOUND, 'Membre introuvable dans la session.');
        }
        if (session.isManager(message.memberId)) throw new SessionError(ERROR_CODES.NOT_ALLOWED, 'Le gérant ne peut pas être exclu.');
        logger.info(`[x] ${label(target)} exclu de ${session.code} par ${label(client)}`);
        exitSession(target, 'kicked');
        return;
      }
      default: return;
    }
    publish(session);
  }

  /* ---------- Images de profil ---------- */

  /**
   * Image de profil d'un membre : gardée avec sa connexion (rien n'est écrit sur le disque), envoyée aux autres membres de sa session
   * quand elle change et quand il y entre ; celui qui entre reçoit celles des membres déjà là.
   */
  function handleSetAvatar(client, { image }) {
    if (client.avatar === image) return;
    client.avatar = image;
    shareAvatar(client);
  }

  function shareAvatar(client) {
    if (!client.session) return;
    const serialized = JSON.stringify({ type: MESSAGE_TYPES.AVATAR, memberId: client.id, image: client.avatar });
    for (const memberId of client.session.members.keys()) {
      const other = memberId === client.id ? null : clientsById.get(memberId);
      if (other) sendRaw(other, serialized, { buffered: true });
    }
  }

  function sendAvatarsTo(client) {
    for (const memberId of client.session.members.keys()) {
      const other = memberId === client.id ? null : clientsById.get(memberId);
      if (other?.avatar) send(client, { type: MESSAGE_TYPES.AVATAR, memberId, image: other.avatar }, { buffered: true });
    }
  }

  function handleRelay(client, { type, to, payload }) {
    // Seuls les pairs que la matrice de routage relie peuvent négocier une connexion
    if (!client.routing?.peerIds.has(to)) {
      logger.warn(`[!] ${type} de ${label(client)} vers ${to.slice(0, 8)} refusé (non autorisé)`);
      return;
    }
    const target = clientsById.get(to);
    if (target) send(target, { type, from: client.id, payload }, { buffered: true });
  }

  function handleMessage(client, raw) {
    // Anti-spam : messages trop gros ou trop fréquents ignorés
    if (raw.length > config.maxMessageBytes) {
      logger.warn(`[!] ${label(client)} : message de ${raw.length} octets ignoré`);
      return;
    }
    if (!client.limiter.tryConsume()) {
      client.droppedMessages += 1;
      return;
    }

    const { message, error, type: rejectedType } = parseMessage(raw.toString());
    if (error) {
      sendError(client, rejectedType, ERROR_CODES.INVALID, error);
      return;
    }

    try {
      dispatch(client, message);
    } catch (err) {
      if (!(err instanceof SessionError)) throw err;
      sendError(client, message.type, err.code, err.message);
    }
  }

  function dispatch(client, message) {
    // Panneau d'administration : admin.js vérifie la clé avant toute autre commande
    if (ADMIN_TYPES.has(message.type)) {
      admin.handle(client, message).catch((err) => {
        if (err instanceof SessionError) sendError(client, message.type, err.code, err.message);
        else logger.warn(`[!] admin : ${err.message}`);
      });
      return;
    }
    switch (message.type) {
      case MESSAGE_TYPES.PING: send(client, { type: MESSAGE_TYPES.PONG }); return;
      case MESSAGE_TYPES.AUTH: return; // déjà authentifié
      case MESSAGE_TYPES.CREATE_SESSION: handleCreateSession(client, message); return;
      case MESSAGE_TYPES.JOIN_SESSION: handleJoinSession(client, message); return;
      // Peuvent croiser la fin d'une session (exclu, par exemple) : jamais d'erreur à afficher
      case MESSAGE_TYPES.TX_REQUEST: handleTxRequest(client, message); return;
      case MESSAGE_TYPES.TX_RELEASE: handleTxRelease(client, message); return;
      // Hors session aussi : l'application l'envoie dès la connexion, avant de rejoindre
      case MESSAGE_TYPES.SET_AVATAR: handleSetAvatar(client, message); return;
      case MESSAGE_TYPES.SET_MUTES: handleSetMutes(client, message); return;
      case MESSAGE_TYPES.RELEASE_NICKNAME: handleReleaseNickname(client, message); return;
      case MESSAGE_TYPES.CHECK_SESSIONS: handleCheckSessions(client, message); return;
      default:
    }

    if (!client.session) {
      // Négociation audio qui croise un départ : elle n'a plus d'objet, rien à signaler au joueur
      if (RELAYED_TYPES.has(message.type)) return;
      throw new SessionError(ERROR_CODES.NOT_IN_SESSION, "Vous n'êtes dans aucune session.");
    }
    if (message.type === MESSAGE_TYPES.LEAVE_SESSION) {
      logger.info(`[-] ${label(client)} quitte la session ${client.session.code}`);
      exitSession(client, 'left');
    } else if (message.type === MESSAGE_TYPES.JOIN_CHANNEL) {
      // Chacun rejoint un canal existant (ou quitte le vocal) sans le gérant, sauf s'il l'a interdit
      if (!client.session.canMoveSelf(client.id)) {
        const hidden = client.session.isChannelBound(client.id);
        throw new SessionError(ERROR_CODES.NOT_ALLOWED, `Vous ne pouvez pas changer de canal vous-même : ${hidden ? 'les canaux sont masqués, ' : ''}le gérant vous place.`);
      }
      client.session.moveMember(client.id, message.channelId);
      publish(client.session);
    } else if (MANAGER_TYPES.has(message.type) || COMMAND_PERMISSIONS.has(message.type)) {
      handleManagerCommand(client, message);
    } else if (RELAYED_TYPES.has(message.type)) {
      handleRelay(client, message);
    }
  }

  /* ---------- Connexions ---------- */

  /** « ready » : l'application y lit la version du serveur, pour prévenir si l'un des deux est en retard sur l'autre. */
  /** identityMigrated : l'ancien jeton commun a été transféré au jeton propre à ce serveur, l'application ne l'enverra plus. */
  function readyMessage(client, resumed, identityMigrated = false) {
    return {
      type: MESSAGE_TYPES.READY, clientId: client.id, resumeToken: client.token, resumed, serverVersion: VERSION, minClientVersion: MIN_CLIENT_VERSION,
      ...(identityMigrated ? { identityMigrated: true } : {}),
    };
  }

  /**
   * Passage à un jeton propre à ce serveur (application 1.19.1 et suivantes). Jusqu'à la 1.19.0, l'application envoyait le même
   * jeton à tous les serveurs : celui qui en gérait un pouvait s'en servir pour se faire passer pour ses joueurs ailleurs.
   * L'application envoie l'ancien jeton seulement aux serveurs qui le connaissent déjà, avec le nouveau : tout ce qui lui était
   * réservé ici (pseudos, codes de session, gérant et rôles des sessions) passe au nouveau. L'ancien ne correspond ensuite plus
   * à rien sur ce serveur.
   */
  function migrateIdentity(fromToken, toToken) {
    const pseudos = nicknames.transferOwner(fromToken, toToken);
    const reservedCodes = codes.transferOwner(fromToken, toToken);
    sessions.transferOwner(hashToken(fromToken), hashToken(toToken));
    for (const session of registry.all()) session.transferIdentity(fromToken, toToken);
    for (const client of clientsById.values()) {
      if (client.identityToken === fromToken) client.identityToken = toToken;
    }
    if (pseudos || reservedCodes) logger.info(`[~] identité propre à ce serveur : ${pseudos} pseudo(s) et ${reservedCodes} code(s) transférés`);
  }

  function createClient(socket, ip, identityToken, version = null) {
    const client = {
      id: randomUUID(),
      token: randomBytes(24).toString('base64url'),
      identityToken,
      // Version de l'application (null : application ancienne, qui ne l'annonce pas)
      version,
      ip,
      socket,
      nickname: null,
      session: null,
      routing: null,
      // Image de profil (data URL), null : ses initiales
      avatar: null,
      // Ce qu'il a mis en sourdine pour lui-même (voir handleSetMutes)
      mutes: NO_MUTES,
      lastState: null,
      lastRouting: null,
      graceTimer: null,
      pending: [],
      speaking: new Map(), // cible -> identifiants prévenus
      limiter: new RateLimiter(config.messagesPerSecond),
      droppedMessages: 0,
      connectedAt: Date.now(),
      // Clé d'administration donnée sur cette connexion (voir admin.js)
      admin: false,
    };
    clientsByToken.set(client.token, client);
    clientsById.set(client.id, client);
    return client;
  }

  function endClient(client) {
    clearTimeout(client.graceTimer);
    client.graceTimer = null;
    if (client.session) logger.info(`[-] ${label(client)} parti de la session ${client.session.code}`);
    exitSession(client);
    admin.forget(client);
    clientsByToken.delete(client.token);
    clientsById.delete(client.id);
  }

  /* ---------- Administration (voir admin.js) ---------- */

  // Le jeton d'identité suffit : bloquer aussi l'adresse toucherait tout un foyer, ou un réseau d'entreprise. L'adresse ne sert que sans jeton
  const kickKey = (identityToken, ip) => (identityToken ? `id:${hashToken(identityToken)}` : `ip:${ip}`);

  /** Fin du blocage de ce joueur s'il a été expulsé (null : il ne l'est pas). */
  function kickedFor(identityToken, ip) {
    const until = kickedUntil.get(kickKey(identityToken, ip));
    return until && until > Date.now() ? until : null;
  }

  /**
   * Refus d'un joueur expulsé : code 'too-many-attempts' pour qu'une application ancienne garde son mot de passe (un autre code
   * le lui ferait effacer) ; reason 'kicked' et until : l'application à jour explique et dit quand il pourra revenir.
   */
  function kickedMessage(until) {
    const minutes = Math.max(1, Math.ceil((until - Date.now()) / 60000));
    return {
      type: MESSAGE_TYPES.AUTH_ERROR, code: ERROR_CODES.TOO_MANY_ATTEMPTS, reason: 'kicked', until,
      message: `Vous avez été expulsé du serveur par son administrateur. Vous pourrez revenir dans ${minutes} minute${minutes > 1 ? 's' : ''}.`,
    };
  }

  /** Expulsion : quitte sa session, perd sa connexion (sans reprise possible) et ne peut pas revenir avant `minutes`. */
  function kickClient(client, minutes) {
    const until = Date.now() + minutes * 60 * 1000;
    kickedUntil.set(kickKey(client.identityToken, client.ip), until);
    stopSpeaking(client);
    exitSession(client, 'kicked-by-admin');
    const { socket } = client;
    client.socket = null;
    endClient(client);
    if (socket) rejectConnection(socket, kickedMessage(until));
  }

  /** Tous les membres renvoyés à l'accueil ; la session gardée reste (son gérant peut la relancer). Retourne leur nombre. */
  function closeSessionByAdmin(session) {
    const members = [...session.members.keys()].map((id) => clientsById.get(id)).filter(Boolean);
    for (const member of members) exitSession(member, 'closed-by-admin');
    // Membres déjà partis du serveur mais encore comptés : la session se ferme quand même
    if (registry.get(session.code) === session) {
      sessions.save(session.code, session.persistentState());
      registry.delete(session.code);
    }
    return members.length;
  }

  function announcementMessage() {
    return { type: MESSAGE_TYPES.SERVER_ANNOUNCEMENT, message: announcement?.message ?? null, at: announcement?.at ?? Date.now() };
  }

  /** Nouveau bandeau (null : retiré), envoyé tout de suite à tous les connectés. */
  function setAnnouncement(message) {
    announcement = message ? { message, at: Date.now() } : null;
    const serialized = JSON.stringify(announcementMessage());
    for (const client of clientsById.values()) sendRaw(client, serialized);
  }

  /** Reprise après coupure : même identifiant, même session, même canal, sans annonce de départ. */
  function resumeClient(client, socket, identityMigrated = false) {
    clearTimeout(client.graceTimer);
    client.graceTimer = null;
    client.socket?.terminate();
    client.socket = socket;
    client.lastState = null;
    client.lastRouting = null;
    send(client, readyMessage(client, true, identityMigrated));
    if (announcement) send(client, announcementMessage());
    for (const message of client.pending.splice(0)) sendRaw(client, message);
    if (client.session) {
      client.session.setConnected(client.id, true);
      publish(client.session);
    }
    logger.info(`[~] ${label(client)} reprend sa connexion`);
  }

  /**
   * Refus explicite de la connexion : le message part, puis le socket est détruit de force.
   * Le client sait ainsi qu'il doit cesser de se reconnecter (et corriger son mot de passe ou son pseudo).
   */
  function rejectConnection(socket, message) {
    // Détruit au plus tard après ce délai, même si l'envoi n'aboutit pas (client lent ou malveillant)
    const fallback = setTimeout(() => socket.terminate(), config.authErrorFlushMs);
    socket.once('close', () => clearTimeout(fallback));
    // Trame invalide d'un client refusé : sans écouteur, l'erreur ferait tomber le serveur
    socket.on('error', () => socket.terminate());
    // Fermeture normale : couper net effacerait ce message chez le client si sa demande est encore en route
    socket.send(JSON.stringify(message), () => socket.close(REJECTED_CLOSE_CODE));
  }

  function rejectAuth(socket, code, message) {
    rejectConnection(socket, { type: MESSAGE_TYPES.AUTH_ERROR, code, message });
  }

  /**
   * Premier message : mot de passe du serveur (et jeton pour reprendre une connexion coupée), jeton
   * d'identité et pseudo. Résout avec le client, ou null (le socket est alors détruit, après un
   * message auth_error ou name_error). Le pseudo n'est pas réservé ici, seulement vérifié : le client
   * se reconnecte pendant la saisie d'un nouveau pseudo, chaque essai ne doit pas le réserver.
   */
  async function authenticate(socket, ip, raw) {
    // Bloquée pendant que d'autres connexions de la même adresse essayaient : pas de calcul scrypt de plus
    if (authGuard.isBanned(ip)) {
      rejectAuth(socket, ERROR_CODES.TOO_MANY_ATTEMPTS, 'Trop de tentatives erronées : réessayez dans une minute.');
      return null;
    }
    const { message } = raw.length <= config.maxMessageBytes ? parseMessage(raw.toString()) : {};
    const valid = message?.type === MESSAGE_TYPES.AUTH && await verifyPassword(message.password, passwordHash);
    // Le client a pu se déconnecter pendant la vérification
    if (socket.readyState !== WebSocket.OPEN) return null;
    if (!valid) {
      authGuard.recordFailure(ip);
      rejectAuth(socket, ERROR_CODES.INVALID_PASSWORD, 'Mot de passe invalide');
      return null;
    }
    authGuard.recordSuccess(ip);

    // Ancien jeton commun et nouveau jeton propre à ce serveur : le second remplace le premier
    const migrated = Boolean(message.identityToken && message.nextIdentityToken);
    if (migrated && message.identityToken !== message.nextIdentityToken) migrateIdentity(message.identityToken, message.nextIdentityToken);
    const identityToken = migrated ? message.nextIdentityToken : message.identityToken;

    const kicked = kickedFor(identityToken, ip);
    if (kicked) {
      rejectConnection(socket, kickedMessage(kicked));
      return null;
    }

    const previous = message.resumeToken && clientsByToken.get(message.resumeToken);
    if (previous) {
      resumeClient(previous, socket, migrated);
      return previous;
    }

    if (message.nickname && nicknames.isReservedByOther(message.nickname, identityToken)) {
      logger.warn(`[!] connexion refusée (${ip}) : pseudo « ${message.nickname} » réservé par un autre joueur`);
      rejectConnection(socket, nameError(message.nickname));
      return null;
    }

    const client = createClient(socket, ip, identityToken, message.clientVersion);
    send(client, readyMessage(client, false, migrated));
    if (announcement) send(client, announcementMessage());
    return client;
  }

  /** La dernière adresse de X-Forwarded-For est celle qu'a vue le proxy ; les précédentes viennent du client, qui peut les inventer. */
  function clientAddress(request) {
    const forwarded = trustProxy ? request.headers['x-forwarded-for']?.split(',').at(-1)?.trim() : null;
    return forwarded || request.socket.remoteAddress;
  }

  // Connexions ouvertes et vérifications du mot de passe en cours, par adresse (voir LIMITS)
  const connectionsByIp = new Map();
  const pendingAuthByIp = new Map();
  let pendingAuth = 0;
  const adjust = (map, ip, delta) => {
    const next = (map.get(ip) ?? 0) + delta;
    if (next > 0) map.set(ip, next);
    else map.delete(ip);
  };

  wss.on('connection', (socket, request) => {
    const ip = clientAddress(request);
    // Le panneau d'administration ne voit jamais l'adresse d'un joueur : elle est masquée dans son journal (voir log-buffer.js)
    logBuffer.maskAddress(ip);
    if (authGuard.isBanned(ip)) {
      // Le mot de passe n'est même pas vérifié : le client ne doit pas l'effacer pour autant
      rejectAuth(socket, ERROR_CODES.TOO_MANY_ATTEMPTS, 'Trop de tentatives erronées : réessayez dans une minute.');
      return;
    }
    // Trop de connexions depuis cette adresse : refusée avant tout calcul
    if ((connectionsByIp.get(ip) ?? 0) >= config.maxConnectionsPerIp) {
      logger.warn(`[!] connexion refusée (${ip}) : plus de ${config.maxConnectionsPerIp} connexions ouvertes depuis cette adresse`);
      rejectAuth(socket, ERROR_CODES.TOO_MANY_ATTEMPTS, 'Trop de connexions depuis cette adresse : réessayez dans une minute.');
      return;
    }
    adjust(connectionsByIp, ip, 1);
    socket.once('close', () => adjust(connectionsByIp, ip, -1));

    let client = null;
    let authStarted = false;
    socket.isAlive = true;
    const authTimer = setTimeout(() => socket.terminate(), config.authTimeoutMs);

    socket.on('pong', () => {
      socket.isAlive = true;
    });

    socket.on('message', async (raw) => {
      if (client) {
        handleMessage(client, raw);
        return;
      }
      // Messages reçus pendant la vérification du mot de passe : ignorés
      if (authStarted) return;
      authStarted = true;
      clearTimeout(authTimer);
      // Trop de vérifications du mot de passe en cours (cette adresse, ou tout le serveur) : coupée sans calcul scrypt
      if (pendingAuth >= config.maxPendingAuth || (pendingAuthByIp.get(ip) ?? 0) >= config.maxPendingAuthPerIp) {
        socket.terminate();
        return;
      }
      pendingAuth += 1;
      adjust(pendingAuthByIp, ip, 1);
      try {
        client = await authenticate(socket, ip, raw);
      } finally {
        pendingAuth -= 1;
        adjust(pendingAuthByIp, ip, -1);
      }
    });

    socket.on('close', (code) => {
      clearTimeout(authTimer);
      // Le client peut avoir été repris entre-temps par une nouvelle connexion
      if (!client || client.socket !== socket) return;
      client.socket = null;
      // La clé d'administration ne vaut que pour cette connexion : une reprise devra la redonner
      admin.forget(client);
      if (code === NORMAL_CLOSURE) {
        // Départ volontaire : la place est libérée tout de suite
        endClient(client);
        return;
      }
      client.graceTimer = setTimeout(() => endClient(client), config.resumeGraceMs);
      // La cible se libère pour les autres ; le client redemandera la parole à sa reprise
      stopSpeaking(client);
      if (client.session) {
        client.session.setConnected(client.id, false);
        publish(client.session);
      }
    });

    socket.on('error', (err) => logger.warn(`[!] ${client ? label(client) : ip} : ${err.message}`));
  });

  // Coupe les connexions mortes (client planté, réseau perdu) : le client passe en attente de reprise
  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (!socket.isAlive) {
        socket.terminate();
        continue;
      }
      socket.isAlive = false;
      socket.ping();
    }
    for (const client of clientsById.values()) {
      if (client.droppedMessages > 0) {
        logger.warn(`[!] ${label(client)} : ${client.droppedMessages} message(s) ignoré(s) (plus de ${config.messagesPerSecond}/s)`);
        client.droppedMessages = 0;
      }
    }
    authGuard.prune();
    admin.prune();
    const now = Date.now();
    for (const [key, until] of kickedUntil) if (until <= now) kickedUntil.delete(key);
    for (const [ip, budget] of checkedCodes) if (now - budget.firstAt > config.checkedCodesWindowMs) checkedCodes.delete(ip);
  }, config.heartbeatIntervalMs);

  wss.on('close', () => clearInterval(heartbeat));
  server?.on('close', () => clearInterval(heartbeat));

  return {
    wss,
    get sessionCount() {
      return registry.size;
    },
    close: () => new Promise((resolve) => {
      sessions.flush();
      for (const client of clientsById.values()) clearTimeout(client.graceTimer);
      for (const socket of wss.clients) socket.terminate();
      wss.close(() => (server ? server.close(() => resolve()) : resolve()));
    }),
  };
}

module.exports = { createSignalingServer, LIMITS };
