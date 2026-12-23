// Protocole JSON échangé avec les clients.
// Le client (src/renderer/js/net/protocol.js) en garde une copie : les garder synchronisés.
const { parseVersion } = require('./version');

const MESSAGE_TYPES = Object.freeze({
  // Client -> serveur
  AUTH: 'auth',                     // { password, resumeToken?, identityToken, nextIdentityToken?, nickname?, clientVersion? }  obligatoirement le premier message
  // Devient gérant ; template : canaux et règles à recréer ; code : celui de la session relancée, s'il est disponible ;
  // resume : retrouver la session telle qu'elle était si le serveur l'a gardée (template ne sert alors qu'à défaut)
  CREATE_SESSION: 'create-session', // { nickname, template?, code?, resume? }
  // Arrive dans le canal par défaut de la session s'il y en a un, sinon dans celui d'où il était parti, sinon hors canal vocal.
  // previousChannelId : retour automatique après une coupure, le canal où il était (null : aucun). Il y retrouve sa place (voir Session.addMember)
  JOIN_SESSION: 'join-session',     // { code, nickname, previousChannelId? }
  LEAVE_SESSION: 'leave-session',   // {}
  JOIN_CHANNEL: 'join-channel',     // { channelId | null }        se déplace soi-même (null = quitter le vocal)
  // Prise de parole : demande vers une ou plusieurs cibles (voir TARGETS), accordée ou refusée d'un bloc
  TX_REQUEST: 'tx_request',         // { requestId, targets }
  TX_RELEASE: 'tx_release',         // { requestId }               fin de transmission
  PING: 'ping',                     // {}  le serveur répond 'pong'
  SET_AVATAR: 'set-avatar',         // { image | null }  image de profil (data URL PNG, JPEG ou WebP, 12 Ko au plus), montrée aux membres de sa session
  // Ce que ce membre a mis en sourdine pour lui-même : des membres, des canaux (liste complète à chaque fois). Le serveur ne le
  // montre à personne : il s'en sert seulement pour répondre à une demande de parole (voir tx_denied et tx_granted)
  SET_MUTES: 'set-mutes',           // { members: [id], channels: [id] }
  // Libère son pseudo (avant de désinstaller Atlas, par exemple) : seulement s'il est réservé à son propre jeton, et hors session
  RELEASE_NICKNAME: 'release-nickname', // { nickname }  réponse : nickname-released
  // Au lancement, l'application demande lesquelles de ses sessions favorites et de sa dernière session rejointe existent encore.
  // Réponse : sessions-checked. Hors session aussi ; nombre de codes différents limité par adresse (voir LIMITS.checkedCodesPerIp)
  CHECK_SESSIONS: 'check-sessions', // { codes: [code] }  MAX_CHECKED_CODES codes au plus
  // Gérant -> serveur
  CREATE_CHANNEL: 'create-channel', // { name }
  RENAME_CHANNEL: 'rename-channel', // { channelId, name }
  // Change l'ordre des canaux (glisser-déposer) : le canal se place juste avant beforeId, ou en dernier si beforeId est null
  MOVE_CHANNEL: 'move-channel',     // { channelId, beforeId | null }
  DELETE_CHANNEL: 'delete-channel', // { channelId }  ses membres se retrouvent hors canal
  MOVE_MEMBER: 'move-member',       // { memberId, channelId | null }
  // Une case de la matrice par requête : chaque clic s'applique à l'état réel, sans en écraser un autre
  // « Qui parle à qui » : une case = « le canal sourceId parle (RAD Ext) au canal channelId » (côté serveur : channelId l'entend)
  SET_HEARING: 'set-hearing',       // { channelId, sourceId, enabled }  sourceId parle (ou non) à channelId
  SET_BROADCAST: 'set-broadcast',   // { channelId, enabled }            le canal peut diffuser à tous
  // Bouton « Tout cocher / Tout décocher » : toutes les cases d'un coup (une case par requête dépasserait la limite de messages)
  SET_ALL_HEARING: 'set-all-hearing', // { enabled }  chaque canal parle (ou non) à tous les autres
  // RAD prioritaire (réglage allowPriorityRad) : le canal coupe la parole de qui occupe déjà un canal qu'il vise, même en Half-Duplex
  SET_PRIORITY: 'set-priority',     // { channelId, enabled }
  KICK_MEMBER: 'kick-member',       // { memberId }
  SET_LOCKED: 'set-locked',         // { locked }    plus personne ne peut rejoindre
  // Gérant seul (les commandes ci-dessus dépendent des options du rôle : voir COMMAND_PERMISSIONS)
  SET_MANAGER: 'set-manager',       // { memberId }  passe la main
  SET_ROLE: 'set-role',             // { memberId, role }  voir ROLES, ou l'identifiant d'un rôle personnalisé
  SAVE_ROLE: 'save-role',           // { id?, name, permissions }  sans id : crée le rôle personnalisé
  // Rôle donné aux arrivants (voir ROLES, ou l'identifiant d'un rôle personnalisé ; jamais « gérant »)
  SET_DEFAULT_ROLE: 'set-default-role', // { role }
  // Canal où arrive chaque personne qui rejoint la session (null : aucun)
  SET_DEFAULT_CHANNEL: 'set-default-channel', // { channelId | null }
  DELETE_ROLE: 'delete-role',       // { id }  ceux qui l'ont redeviennent joueurs
  REGENERATE_CODE: 'regenerate-code', // {}  nouveau code ; l'ancien ne permet plus de rejoindre
  // Champs absents inchangés ; réglages : voir DEFAULT_SESSION_SETTINGS
  SET_SESSION_SETTINGS: 'set-session-settings', // { name?, freeMovement?, allowExt?, allowToggleMode?, allowJoinWithoutManager?, managerHearsAll?, halfDuplexMode?, allowPriorityRad?, hideOtherChannels? }
  // Client -> serveur -> pair autorisé par la matrice de routage
  OFFER: 'offer',                   // { to, payload }  relayé en { from, payload }
  ANSWER: 'answer',
  ICE_CANDIDATE: 'ice-candidate',   // payload : liste de candidats (envoyés par lots)
  // Administration du serveur (voir admin.js) : la clé ADMIN_SECRET_KEY ouvre le panneau, sur une connexion déjà authentifiée.
  // Toutes les autres commandes admin sont refusées tant que cette connexion n'a pas donné la bonne clé.
  ADMIN_AUTH: 'admin-auth',                 // { key }  réponse : admin-ready (journal des 200 dernières lignes) ou admin-denied
  ADMIN_LOGOUT: 'admin-logout',             // {}  panneau fermé : plus de journal en direct
  ADMIN_STATUS: 'admin-status',             // {}  réponse : admin-status (serveur, Upstash, sessions, connectés)
  ADMIN_STORAGE: 'admin-storage',           // {}  réponse : admin-storage (clés Upstash, sessions gardées)
  ADMIN_DELETE_KEY: 'admin-delete-key',     // { key }  clé Upstash (jamais l'une des trois que ce serveur tient à jour)
  ADMIN_DELETE_SAVED: 'admin-delete-saved', // { code }  session gardée (sessions.json), et la réservation de son code
  ADMIN_PURGE: 'admin-purge',               // { days, dryRun }  sessions gardées et codes inutilisés depuis `days` jours, clés orphelines
  ADMIN_KICK: 'admin-kick',                 // { clientId, minutes }  déconnecté, et refusé pendant `minutes`
  ADMIN_CLOSE_SESSION: 'admin-close-session', // { code }  tous ses membres renvoyés à l'accueil (la session gardée reste)
  ADMIN_ANNOUNCE: 'admin-announce',         // { message | null }  bandeau chez tous les joueurs (null : retiré)
  ADMIN_RESTART: 'admin-restart',           // {}  enregistre tout puis quitte : Render ou Docker relancent le serveur
  ADMIN_UPDATE_CHECK: 'admin-update-check', // {}  cherche tout de suite la dernière version publiée (réponse : admin-done)
  ADMIN_DEPLOY: 'admin-deploy',             // {}  Render seulement (RENDER_DEPLOY_HOOK_URL) : construit et déploie la dernière version
  ADMIN_NICKNAMES: 'admin-nicknames',       // {}  réponse : admin-nicknames (pseudos réservés, appareils des joueurs connectés)
  ADMIN_NICKNAME_ADD: 'admin-nickname-add', // { nickname, owner }  réserve un pseudo (owner : voir parseOwner)
  ADMIN_NICKNAME_EDIT: 'admin-nickname-edit', // { nickname, newNickname, owner }  renomme et/ou change de propriétaire
  ADMIN_NICKNAME_REMOVE: 'admin-nickname-remove', // { nickname }  libère le pseudo
  // Serveur -> client
  // serverVersion : version de ce serveur ; minClientVersion : application la plus ancienne qu'il accepte sans avertissement
  READY: 'ready',                   // { clientId, resumeToken, resumed, serverVersion, minClientVersion }
  // Authentification refusée, juste avant la fermeture forcée du socket : le client arrête de
  // se reconnecter et redemande le mot de passe (code 'invalid-password' ou 'too-many-attempts').
  // Expulsé par l'administrateur : 'too-many-attempts' (une ancienne application garde ainsi le mot de passe), reason 'kicked', until (ms)
  AUTH_ERROR: 'auth_error',         // { code, message, reason?, until? }
  // Pseudo réservé par un autre joueur (voir nickname-registry.js). Dans 'auth', le socket est ensuite
  // fermé ; en réponse à create-session ou join-session, la connexion reste ouverte (request : ce type)
  NAME_ERROR: 'name_error',         // { code, message, nickname, request? }
  // État complet (managerId null : gérant parti). Les canaux masqués (réglage hideOtherChannels) donnent à chaque joueur son propre état :
  // restricted: true, son seul canal, et les membres de ce canal ; le gérant et son encadrement y figurent sans canal (channelId null)
  // defaultChannel : canal où l'on arrive (null : aucun) ; canaux masqués, il n'est donné qu'à ceux qui y sont
  SESSION: 'session',              // { code, name, locked, settings, managerId, absentManager, customRoles, defaultRole, defaultChannel, channels, members, restricted? }
  ROUTING: 'routing',               // { targets, audience: { cible: [id] }, peers: [{ id, send, receive }] }
  SESSION_ENDED: 'session-ended',   // { reason: 'left' | 'kicked' | 'closed-by-admin' }
  // mutedBy: true : quelqu'un qui l'entendrait l'a mis en sourdine (lui seul) ; les autres l'entendent
  TX_GRANTED: 'tx_granted',         // { requestId, targets, mutedBy? }  le micro peut s'ouvrir
  // by : le membre qui occupe la cible (null : cible non autorisée) ; reason 'channel-muted' : un membre d'un canal visé a mis en sourdine le canal de l'émetteur
  TX_DENIED: 'tx_denied',           // { requestId, targets, by, reason? }
  // Émission annulée par le serveur : déplacé dans un autre canal, cible retirée, devenu auditeur…
  // reason: 'priority' quand une RAD prioritaire a coupé la parole (by : le membre qui l'a prise)
  TX_REVOKED: 'tx_revoked',         // { requestId, reason?, by? }
  SPEAKING: 'speaking',             // { from, target, active }  indicateur « en train de parler », envoyé à l'audience
  PONG: 'pong',
  AVATAR: 'avatar',                 // { memberId, image | null }  image de profil d'un membre de la session (null : ses initiales)
  // result : 'released' (libéré), 'free' (n'était pas réservé), 'other' (réservé à un autre PC), 'in-session', 'error'
  NICKNAME_RELEASED: 'nickname-released', // { nickname, result }
  // État de chaque code demandé (voir SESSION_STATUS) ; un code absent n'a pas été vérifié (limite atteinte) : l'application le garde
  SESSIONS_CHECKED: 'sessions-checked', // { results: { code: statut } }
  // Message de l'administrateur du serveur, affiché en bandeau à tous (message null : retiré). Envoyé aussi à chaque connexion
  SERVER_ANNOUNCEMENT: 'server-announcement', // { message | null, at }
  // Réponses aux commandes admin (les types de demande ci-dessus servent aussi de type de réponse : admin-status, admin-storage, admin-purge)
  ADMIN_READY: 'admin-ready',       // { logs: [{ seq, at, level, message }], logSize }
  ADMIN_DENIED: 'admin-denied',     // { code, message }
  ADMIN_LOG: 'admin-log',           // { entry }  nouvelle ligne du journal, en direct
  ADMIN_DONE: 'admin-done',         // { request, message }  action faite
  ERROR: 'error',                   // { code, message, request }
});

// Réponse à check-sessions, dans l'ordre où join-session les distingue. RETIRED et UNKNOWN : rejoindre ce code échouerait toujours
const SESSION_STATUS = Object.freeze({
  OPEN: 'open',         // en cours
  SAVED: 'saved',       // gardée : rouverte dès que quelqu'un la rejoint
  RESERVED: 'reserved', // code toujours à son gérant, mais la session n'est pas ouverte
  RETIRED: 'retired',   // code remplacé par son gérant
  UNKNOWN: 'unknown',   // aucune session avec ce code (jamais créée, ou effacée par l'administrateur)
});
const MAX_CHECKED_CODES = 40;

// Cibles de la RAD
const TARGETS = Object.freeze({
  INT: 'int',       // son canal uniquement
  EXT: 'ext',       // uniquement les canaux à qui le sien parle (« qui parle à qui »), s'il y en a
  GLOBAL: 'global', // toute la session (gérant, ou canal autorisé à diffuser)
});

// Un seul canal, choisi dans la liste ('channel:<id>') : voir Session.computeRouting pour qui y a droit
const CHANNEL_TARGET_PREFIX = 'channel:';
const channelTarget = (channelId) => `${CHANNEL_TARGET_PREFIX}${channelId}`;

// Rôle d'un membre ; le gérant (managerId) a tous les droits, quel que soit son rôle.
// S'y ajoutent les rôles personnalisés de la session, créés par son gérant
const ROLES = Object.freeze({
  MEMBER: 'member',     // joueur : Int, et selon les droits de la session, Ext et changement de canal
  DEPUTY: 'deputy',     // adjoint : canaux, règles, placement des joueurs, RAD Générale, parler à un canal
  LISTENER: 'listener', // auditeur : écoute seulement, ne peut pas parler
});

// Ce qu'une personne peut faire, option par option : un rôle personnalisé en permet autant qu'il veut
const PERMISSIONS = Object.freeze({
  TALK_INT: 'talkInt',                // parler à son canal
  TALK_EXT: 'talkExt',                // parler aux canaux qui écoutent le sien
  TALK_GLOBAL: 'talkGlobal',          // parler à toute la session
  TALK_ANY_CHANNEL: 'talkAnyChannel', // parler à n'importe quel canal seul
  HEAR_ALL: 'hearAll',                // entendre toutes les communications, sans tenir compte de « qui parle à qui »
  MOVE_SELF: 'moveSelf',              // changer de canal soi-même
  MOVE_MEMBERS: 'moveMembers',        // déplacer les autres
  MANAGE_CHANNELS: 'manageChannels',  // créer, renommer et supprimer des canaux
  MANAGE_ROUTING: 'manageRouting',    // régler « qui parle à qui » et la RAD prioritaire
  KICK_MEMBERS: 'kickMembers',        // exclure de la session
  LOCK_SESSION: 'lockSession',        // verrouiller la session
});

const DEPUTY_PERMISSIONS = new Set([
  PERMISSIONS.TALK_INT, PERMISSIONS.TALK_EXT, PERMISSIONS.TALK_GLOBAL, PERMISSIONS.TALK_ANY_CHANNEL,
  PERMISSIONS.MOVE_SELF, PERMISSIONS.MOVE_MEMBERS, PERMISSIONS.MANAGE_CHANNELS, PERMISSIONS.MANAGE_ROUTING,
]);

const MAX_CUSTOM_ROLES = 20;
const ROLE_NAME_LENGTH = Object.freeze({ min: 1, max: 24 });
// Un rôle personnalisé ne peut pas se faire passer pour un rôle de base
const RESERVED_ROLE_NAMES = new Set(['gérant', 'adjoint', 'joueur', 'auditeur']);

// Réglages de la session, par le gérant (paramètres de la session)
const DEFAULT_SESSION_SETTINGS = Object.freeze({
  freeMovement: true,      // les joueurs changent de canal eux-mêmes (sinon le gérant ou un adjoint les place)
  allowExt: true,          // les joueurs peuvent parler en RAD Ext (sinon Int seulement)
  allowToggleMode: false,  // chacun peut choisir « appuyer pour démarrer / arrêter » (sinon, tous maintiennent la touche) : seulement en Full-Duplex
  allowJoinWithoutManager: true, // on peut entrer dans la session, ou la rouvrir, même si le gérant n'est pas là
  managerHearsAll: false,  // le gérant entend toutes les communications (sinon, « qui parle à qui » vaut aussi pour lui)
  // Half-Duplex par défaut : un seul émetteur à la fois vers un canal, les autres sont refusés. Le Full-Duplex (plusieurs voix en même
  // temps) reste possible, mais il demande plus de ressources au serveur : il faut traiter plusieurs voix en simultané.
  // (Les bips radio ne sont plus un réglage de session : chaque joueur les choisit pour lui seul, voir « Personnalisation » dans l'application.)
  halfDuplexMode: true,
  // Les canaux marqués prioritaires (channel.priority) coupent la parole de qui occupe un canal qu'ils visent, même en Half-Duplex
  allowPriorityRad: false,
  // Canaux masqués : chaque joueur ne voit que son canal et ceux qui y sont, et ne parle qu'à lui (secret des équipes).
  // Le gérant et les rôles qui encadrent les autres gardent la vue d'ensemble (voir Session.seesAllChannels)
  hideOtherChannels: false,
});

const ERROR_CODES = Object.freeze({
  INVALID: 'invalid',
  NOT_IN_SESSION: 'not-in-session',
  NOT_MANAGER: 'not-manager',
  SESSION_NOT_FOUND: 'session-not-found',
  SESSION_INVALID: 'session-invalid',   // code remplacé par le gérant : il ne servira plus jamais
  SESSION_NOT_OPEN: 'session-not-open', // code valide, mais son gérant n'a pas encore relancé la session
  SESSION_LOCKED: 'session-locked',
  MANAGER_ABSENT: 'manager-absent',     // le gérant n'est pas là, et la session n'accepte personne en son absence
  SESSION_FULL: 'session-full',
  NICKNAME_TAKEN: 'nickname-taken',
  CHANNEL_NOT_FOUND: 'channel-not-found',
  CHANNEL_EXISTS: 'channel-exists',
  CHANNEL_LIMIT: 'channel-limit',
  MEMBER_NOT_FOUND: 'member-not-found',
  ROLE_NOT_FOUND: 'role-not-found',
  ROLE_EXISTS: 'role-exists',
  ROLE_LIMIT: 'role-limit',
  NOT_ALLOWED: 'not-allowed',
  NICKNAME_RESERVED: 'nickname-reserved',
  IDENTITY_REQUIRED: 'identity-required',
  SERVER_FULL: 'server-full',
  TOO_MANY_ATTEMPTS: 'too-many-attempts',
  INVALID_PASSWORD: 'invalid-password',
  // Administration (voir admin.js)
  ADMIN_DISABLED: 'admin-disabled',         // ADMIN_SECRET_KEY absente du serveur
  INVALID_ADMIN_KEY: 'invalid-admin-key',
  ADMIN_REQUIRED: 'admin-required',         // commande admin sans avoir donné la clé sur cette connexion
  CLIENT_NOT_FOUND: 'client-not-found',
  STORAGE_UNAVAILABLE: 'storage-unavailable',
  KEY_PROTECTED: 'key-protected',           // clé Upstash que ce serveur tient à jour : se gère par son contenu
  DEPLOY_UNAVAILABLE: 'deploy-unavailable', // pas de RENDER_DEPLOY_HOOK_URL, ou mise à jour déjà demandée il y a peu
  DEPLOY_FAILED: 'deploy-failed',           // Render n'a pas accepté la demande
  NICKNAME_NOT_FOUND: 'nickname-not-found', // pseudo (ou appareil) qui n'est plus réservé
  SAVE_FAILED: 'save-failed',               // fichier de données non écrit : rien n'a changé
});

// Événements WebRTC relayés d'un pair à un autre, uniquement entre pairs autorisés
const RELAYED_TYPES = new Set([
  MESSAGE_TYPES.OFFER,
  MESSAGE_TYPES.ANSWER,
  MESSAGE_TYPES.ICE_CANDIDATE,
]);

// L'option que demande chaque commande
const COMMAND_PERMISSIONS = new Map([
  [MESSAGE_TYPES.CREATE_CHANNEL, PERMISSIONS.MANAGE_CHANNELS],
  [MESSAGE_TYPES.RENAME_CHANNEL, PERMISSIONS.MANAGE_CHANNELS],
  [MESSAGE_TYPES.DELETE_CHANNEL, PERMISSIONS.MANAGE_CHANNELS],
  [MESSAGE_TYPES.MOVE_CHANNEL, PERMISSIONS.MANAGE_CHANNELS],
  [MESSAGE_TYPES.MOVE_MEMBER, PERMISSIONS.MOVE_MEMBERS],
  [MESSAGE_TYPES.SET_HEARING, PERMISSIONS.MANAGE_ROUTING],
  [MESSAGE_TYPES.SET_BROADCAST, PERMISSIONS.MANAGE_ROUTING],
  [MESSAGE_TYPES.SET_ALL_HEARING, PERMISSIONS.MANAGE_ROUTING],
  [MESSAGE_TYPES.SET_PRIORITY, PERMISSIONS.MANAGE_ROUTING],
  [MESSAGE_TYPES.KICK_MEMBER, PERMISSIONS.KICK_MEMBERS],
  [MESSAGE_TYPES.SET_LOCKED, PERMISSIONS.LOCK_SESSION],
]);

// Commandes du panneau d'administration : refusées sans la clé (sauf admin-auth, qui la donne)
const ADMIN_TYPES = new Set([
  MESSAGE_TYPES.ADMIN_AUTH,
  MESSAGE_TYPES.ADMIN_LOGOUT,
  MESSAGE_TYPES.ADMIN_STATUS,
  MESSAGE_TYPES.ADMIN_STORAGE,
  MESSAGE_TYPES.ADMIN_DELETE_KEY,
  MESSAGE_TYPES.ADMIN_DELETE_SAVED,
  MESSAGE_TYPES.ADMIN_PURGE,
  MESSAGE_TYPES.ADMIN_KICK,
  MESSAGE_TYPES.ADMIN_CLOSE_SESSION,
  MESSAGE_TYPES.ADMIN_ANNOUNCE,
  MESSAGE_TYPES.ADMIN_RESTART,
  MESSAGE_TYPES.ADMIN_UPDATE_CHECK,
  MESSAGE_TYPES.ADMIN_DEPLOY,
  MESSAGE_TYPES.ADMIN_NICKNAMES,
  MESSAGE_TYPES.ADMIN_NICKNAME_ADD,
  MESSAGE_TYPES.ADMIN_NICKNAME_EDIT,
  MESSAGE_TYPES.ADMIN_NICKNAME_REMOVE,
]);
const ADMIN_KEY_MAX_LENGTH = 256;
const ADMIN_KICK_MINUTES = new Set([5, 60, 1440]);
const ADMIN_PURGE_DAYS = Object.freeze({ min: 1, max: 365 });
const ANNOUNCEMENT_LENGTH = Object.freeze({ min: 1, max: 300 });
const STORAGE_KEY_MAX_LENGTH = 512;
// Appareil d'un pseudo réservé : début de l'empreinte de son jeton, comme « node scripts/users.js list »
const DEVICE_PATTERN = /^[0-9a-f]{12}$/;

// Gérant seul : rien qui permette de se donner plus de droits ne passe par un rôle
const MANAGER_TYPES = new Set([
  MESSAGE_TYPES.SET_MANAGER,
  MESSAGE_TYPES.SET_ROLE,
  MESSAGE_TYPES.SAVE_ROLE,
  MESSAGE_TYPES.DELETE_ROLE,
  MESSAGE_TYPES.SET_DEFAULT_ROLE,
  MESSAGE_TYPES.SET_DEFAULT_CHANNEL,
  MESSAGE_TYPES.REGENERATE_CODE,
  MESSAGE_TYPES.SET_SESSION_SETTINGS,
]);

const NICKNAME_LENGTH = Object.freeze({ min: 2, max: 24 });
const CHANNEL_NAME_LENGTH = Object.freeze({ min: 1, max: 32 });
const SESSION_NAME_LENGTH = Object.freeze({ min: 1, max: 48 });
const ROLE_VALUES = new Set(Object.values(ROLES));
const PERMISSION_VALUES = new Set(Object.values(PERMISSIONS));
const CODE_PATTERN = /^[A-Z0-9]{4}$/;
const ID_PATTERN = /^[\w-]{1,64}$/;
const MAX_PASSWORD_LENGTH = 256;
const MAX_TOKEN_LENGTH = 128;
const MAX_VERSION_LENGTH = 32;
// Jeton d'identité d'un PC : UUID v4 généré une fois pour toutes par l'application
const IDENTITY_TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_HEARS = 64;
// Le serveur applique ensuite sa propre limite de canaux par session
const MAX_TEMPLATE_CHANNELS = 64;
const TARGET_VALUES = new Set(Object.values(TARGETS));
// Le serveur vérifie ensuite que chaque cible fait partie du routage de l'émetteur
const MAX_TX_TARGETS = 64;
// Image de profil : petite (l'application la réduit à 96 × 96), et sous la limite d'un message (16 Ko)
const AVATAR_PATTERN = /^data:image\/(?:webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_AVATAR_LENGTH = 12 * 1024;
// Sourdines annoncées : au-delà, la liste est refusée (une session compte bien moins de membres et de canaux)
const MAX_MUTED_MEMBERS = 256;
const MAX_MUTED_CHANNELS = 128;

/** Texte affiché aux autres : espaces normalisés, sans caractères de contrôle ni invisibles. */
function cleanText(value, { min, max }) {
  if (typeof value !== 'string') return null;
  const text = value.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (text.length < min || text.length > max || /\p{C}/u.test(text)) return null;
  return text;
}

const isId = (value) => typeof value === 'string' && ID_PATTERN.test(value);
const isChannelOrNone = (value) => value === null || isId(value);
const isRequestId = (value) => Number.isSafeInteger(value) && value >= 0;
const isTarget = (value) => TARGET_VALUES.has(value)
  || (typeof value === 'string' && value.startsWith(CHANNEL_TARGET_PREFIX) && isId(value.slice(CHANNEL_TARGET_PREFIX.length)));

/** Droits de session : seuls les booléens connus sont gardés (les champs absents ne changent pas). */
function parseSettings(settings) {
  if (!settings || typeof settings !== 'object') return {};
  return Object.fromEntries(Object.keys(DEFAULT_SESSION_SETTINGS)
    .filter((key) => typeof settings[key] === 'boolean')
    .map((key) => [key, settings[key]]));
}

const roleNameKey = (name) => name.toLocaleLowerCase('fr');
const isReservedRoleName = (name) => RESERVED_ROLE_NAMES.has(roleNameKey(name));
/** Seules les options connues sont gardées : une version plus récente peut en avoir d'autres. */
const parsePermissions = (permissions) => [...new Set(permissions.filter((permission) => PERMISSION_VALUES.has(permission)))];

/** Rôles personnalisés d'un modèle : la liste nettoyée, ou null si elle est invalide. */
function parseCustomRoles(roles) {
  if (!Array.isArray(roles) || roles.length > MAX_CUSTOM_ROLES) return null;
  const ids = new Set();
  const names = new Set();
  const clean = [];
  for (const role of roles) {
    const name = cleanText(role?.name, ROLE_NAME_LENGTH);
    if (!name || isReservedRoleName(name) || names.has(roleNameKey(name))) return null;
    if (!isId(role.id) || ROLE_VALUES.has(role.id) || ids.has(role.id) || !Array.isArray(role.permissions)) return null;
    ids.add(role.id);
    names.add(roleNameKey(name));
    clean.push({ id: role.id, name, permissions: parsePermissions(role.permissions) });
  }
  return clean;
}

/** Modèle de session (nom, droits, rôles personnalisés, canaux + règles) : retourne le modèle nettoyé, ou un texte d'erreur. */
function parseTemplate(template) {
  if (!template || typeof template !== 'object' || !Array.isArray(template.channels)) return 'Modèle de session invalide.';
  if (template.channels.length > MAX_TEMPLATE_CHANNELS) return `Modèle : ${MAX_TEMPLATE_CHANNELS} canaux au maximum.`;
  const channels = [];
  for (const channel of template.channels) {
    const name = cleanText(channel?.name, CHANNEL_NAME_LENGTH);
    if (!isId(channel?.id) || !name) return 'Modèle : canal invalide.';
    if (!Array.isArray(channel.hears) || channel.hears.length > MAX_HEARS || !channel.hears.every(isId)) {
      return `Modèle : règles du canal « ${name} » invalides.`;
    }
    // priority : absent d'un modèle ou d'une session gardée avant la RAD prioritaire
    channels.push({ id: channel.id, name, hears: [...new Set(channel.hears)], broadcast: channel.broadcast === true, priority: channel.priority === true });
  }
  // Nom absent ou invalide : la session n'en a simplement pas
  const name = cleanText(template.name, SESSION_NAME_LENGTH);
  const parsed = { channels, name, settings: parseSettings(template.settings) };
  // Rôle par défaut des arrivants (absent des anciens modèles) : vérifié par la session, qui ignore un rôle inconnu
  if (typeof template.defaultRole === 'string' && isId(template.defaultRole) && template.defaultRole !== 'manager') parsed.defaultRole = template.defaultRole;
  // Canal par défaut (absent des anciens modèles ; null : aucun) : vérifié par la session, qui ignore un canal inconnu
  if (template.defaultChannel !== undefined) parsed.defaultChannel = isId(template.defaultChannel) ? template.defaultChannel : null;
  // Absents d'un ancien modèle : la session garde ceux qu'elle a
  if (template.customRoles === undefined) return parsed;
  const customRoles = parseCustomRoles(template.customRoles);
  return customRoles ? { ...parsed, customRoles } : 'Modèle : rôles personnalisés invalides.';
}

const NICKNAME_ERROR = `Pseudo invalide (${NICKNAME_LENGTH.min} à ${NICKNAME_LENGTH.max} caractères).`;
const CHANNEL_NAME_ERROR = `Nom de canal invalide (${CHANNEL_NAME_LENGTH.min} à ${CHANNEL_NAME_LENGTH.max} caractères).`;

const noFields = () => ({});

/**
 * Propriétaire d'un pseudo réservé depuis le panneau : { type: 'nobody' } (pseudo bloqué), { type: 'client', clientId }
 * (l'appareil d'un joueur connecté), { type: 'device', device } (l'appareil d'un autre pseudo réservé), et pour une
 * modification { type: 'keep' }. Null si invalide.
 */
function parseOwner(owner, { allowKeep }) {
  if (!owner || typeof owner !== 'object') return null;
  if (owner.type === 'keep') return allowKeep ? { type: 'keep' } : null;
  if (owner.type === 'nobody') return { type: 'nobody' };
  if (owner.type === 'client') return isId(owner.clientId) ? { type: 'client', clientId: owner.clientId } : null;
  if (owner.type === 'device') return typeof owner.device === 'string' && DEVICE_PATTERN.test(owner.device) ? { type: 'device', device: owner.device } : null;
  return null;
}

/** Champs attendus pour chaque type : retourne le message nettoyé, ou un texte d'erreur. */
const PARSERS = {
  [MESSAGE_TYPES.ADMIN_AUTH]: ({ key }) => (typeof key === 'string' && key.length > 0 && key.length <= ADMIN_KEY_MAX_LENGTH ? { key } : 'Clé admin manquante.'),
  [MESSAGE_TYPES.ADMIN_LOGOUT]: noFields,
  [MESSAGE_TYPES.ADMIN_STATUS]: noFields,
  [MESSAGE_TYPES.ADMIN_STORAGE]: noFields,
  [MESSAGE_TYPES.ADMIN_RESTART]: noFields,
  [MESSAGE_TYPES.ADMIN_UPDATE_CHECK]: noFields,
  [MESSAGE_TYPES.ADMIN_DEPLOY]: noFields,
  [MESSAGE_TYPES.ADMIN_NICKNAMES]: noFields,
  [MESSAGE_TYPES.ADMIN_NICKNAME_ADD]: ({ nickname, owner }) => {
    const clean = cleanText(nickname, NICKNAME_LENGTH);
    if (!clean) return NICKNAME_ERROR;
    const parsedOwner = parseOwner(owner, { allowKeep: false });
    return parsedOwner ? { nickname: clean, owner: parsedOwner } : 'Propriétaire invalide.';
  },
  [MESSAGE_TYPES.ADMIN_NICKNAME_EDIT]: ({ nickname, newNickname, owner }) => {
    const clean = cleanText(nickname, NICKNAME_LENGTH);
    const cleanNew = cleanText(newNickname, NICKNAME_LENGTH);
    if (!clean || !cleanNew) return NICKNAME_ERROR;
    const parsedOwner = parseOwner(owner, { allowKeep: true });
    return parsedOwner ? { nickname: clean, newNickname: cleanNew, owner: parsedOwner } : 'Propriétaire invalide.';
  },
  [MESSAGE_TYPES.ADMIN_NICKNAME_REMOVE]: ({ nickname }) => {
    const clean = cleanText(nickname, NICKNAME_LENGTH);
    return clean ? { nickname: clean } : NICKNAME_ERROR;
  },
  [MESSAGE_TYPES.ADMIN_DELETE_KEY]: ({ key }) => (
    typeof key === 'string' && key.length > 0 && key.length <= STORAGE_KEY_MAX_LENGTH && !/\p{C}/u.test(key) ? { key } : 'Clé Upstash invalide.'),
  [MESSAGE_TYPES.ADMIN_DELETE_SAVED]: ({ code }) => (typeof code === 'string' && CODE_PATTERN.test(code) ? { code } : 'Code de session invalide.'),
  [MESSAGE_TYPES.ADMIN_CLOSE_SESSION]: ({ code }) => (typeof code === 'string' && CODE_PATTERN.test(code) ? { code } : 'Code de session invalide.'),
  [MESSAGE_TYPES.ADMIN_PURGE]: ({ days, dryRun }) => (
    Number.isInteger(days) && days >= ADMIN_PURGE_DAYS.min && days <= ADMIN_PURGE_DAYS.max ? { days, dryRun: dryRun !== false } : 'Durée invalide.'),
  [MESSAGE_TYPES.ADMIN_KICK]: ({ clientId, minutes }) => {
    if (!isId(clientId)) return 'Joueur invalide.';
    if (!ADMIN_KICK_MINUTES.has(minutes)) return 'Durée invalide.';
    return { clientId, minutes };
  },
  [MESSAGE_TYPES.ADMIN_ANNOUNCE]: ({ message }) => {
    if (message === null || message === '') return { message: null };
    const text = cleanText(message, ANNOUNCEMENT_LENGTH);
    return text ? { message: text } : `Message de ${ANNOUNCEMENT_LENGTH.min} à ${ANNOUNCEMENT_LENGTH.max} caractères.`;
  },
  [MESSAGE_TYPES.AUTH]: ({ password, resumeToken, identityToken, nextIdentityToken, nickname, clientVersion }) => {
    if (typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH) return 'Mot de passe manquant.';
    const token = typeof resumeToken === 'string' && resumeToken.length <= MAX_TOKEN_LENGTH ? resumeToken : null;
    return {
      password,
      resumeToken: token,
      // Absente d'une ancienne application, ou illisible : sans importance pour la connexion
      clientVersion: typeof clientVersion === 'string' && parseVersion(clientVersion) ? clientVersion.trim().slice(0, MAX_VERSION_LENGTH) : null,
      // Jeton invalide ou absent (ancienne version) : refus au moment d'utiliser un pseudo
      identityToken: typeof identityToken === 'string' && IDENTITY_TOKEN_PATTERN.test(identityToken) ? identityToken.toLowerCase() : null,
      // Depuis la 1.19.1, chaque serveur reçoit un jeton propre. Présent seulement pour un serveur que l'application connaissait
      // déjà : identityToken est alors l'ancien jeton commun, dont les réservations passent à celui-ci (voir signaling-server.js)
      nextIdentityToken: typeof nextIdentityToken === 'string' && IDENTITY_TOKEN_PATTERN.test(nextIdentityToken) ? nextIdentityToken.toLowerCase() : null,
      // Pseudo facultatif : pas encore saisi au premier lancement, ou en cours de saisie
      nickname: cleanText(nickname, NICKNAME_LENGTH),
    };
  },

  [MESSAGE_TYPES.CREATE_SESSION]: ({ nickname, template, code, resume }) => {
    const clean = cleanText(nickname, NICKNAME_LENGTH);
    if (!clean) return NICKNAME_ERROR;
    // Code invalide (fichier retouché) : ignoré, la session en reçoit un nouveau
    const requested = { nickname: clean, code: typeof code === 'string' && CODE_PATTERN.test(code) ? code : null, resume: resume === true };
    if (template === undefined || template === null) return { ...requested, template: null };
    const parsed = parseTemplate(template);
    return typeof parsed === 'string' ? parsed : { ...requested, template: parsed };
  },

  [MESSAGE_TYPES.JOIN_SESSION]: ({ code, nickname, previousChannelId }) => {
    const cleanCode = typeof code === 'string' ? code.trim().toUpperCase() : '';
    if (!CODE_PATTERN.test(cleanCode)) return 'Code de session invalide (4 caractères).';
    const clean = cleanText(nickname, NICKNAME_LENGTH);
    if (!clean) return NICKNAME_ERROR;
    // Absent (arrivée normale, ancienne application) ou illisible : ignoré
    return { code: cleanCode, nickname: clean, ...(isChannelOrNone(previousChannelId) ? { previousChannelId } : {}) };
  },

  [MESSAGE_TYPES.LEAVE_SESSION]: () => ({}),
  [MESSAGE_TYPES.JOIN_CHANNEL]: ({ channelId }) => (isChannelOrNone(channelId) ? { channelId } : 'Canal invalide.'),
  [MESSAGE_TYPES.PING]: () => ({}),
  [MESSAGE_TYPES.SET_AVATAR]: ({ image }) => (image === null || (typeof image === 'string' && image.length <= MAX_AVATAR_LENGTH && AVATAR_PATTERN.test(image))
    ? { image }
    : `Image de profil invalide (PNG, JPEG ou WebP, ${MAX_AVATAR_LENGTH / 1024} Ko au plus).`),
  [MESSAGE_TYPES.SET_MUTES]: ({ members, channels }) => (Array.isArray(members) && members.length <= MAX_MUTED_MEMBERS && members.every(isId)
    && Array.isArray(channels) && channels.length <= MAX_MUTED_CHANNELS && channels.every(isId)
    ? { members: [...new Set(members)], channels: [...new Set(channels)] }
    : 'Sourdines invalides.'),
  [MESSAGE_TYPES.RELEASE_NICKNAME]: ({ nickname }) => {
    const clean = cleanText(nickname, NICKNAME_LENGTH);
    return clean ? { nickname: clean } : NICKNAME_ERROR;
  },
  [MESSAGE_TYPES.CHECK_SESSIONS]: ({ codes }) => {
    if (!Array.isArray(codes) || codes.length > MAX_CHECKED_CODES) return `Liste de codes invalide (${MAX_CHECKED_CODES} au plus).`;
    const clean = codes.map((code) => (typeof code === 'string' ? code.trim().toUpperCase() : ''));
    return clean.every((code) => CODE_PATTERN.test(code)) ? { codes: [...new Set(clean)] } : 'Code de session invalide (4 caractères).';
  },

  [MESSAGE_TYPES.TX_REQUEST]: ({ requestId, targets }) => (isRequestId(requestId) && Array.isArray(targets)
    && targets.length > 0 && targets.length <= MAX_TX_TARGETS && targets.every(isTarget)
    ? { requestId, targets: [...new Set(targets)] }
    : 'Demande de parole invalide.'),

  [MESSAGE_TYPES.TX_RELEASE]: ({ requestId }) => (isRequestId(requestId) ? { requestId } : 'Fin de transmission invalide.'),

  [MESSAGE_TYPES.CREATE_CHANNEL]: ({ name }) => {
    const clean = cleanText(name, CHANNEL_NAME_LENGTH);
    return clean ? { name: clean } : CHANNEL_NAME_ERROR;
  },

  [MESSAGE_TYPES.RENAME_CHANNEL]: ({ channelId, name }) => {
    if (!isId(channelId)) return 'Canal invalide.';
    const clean = cleanText(name, CHANNEL_NAME_LENGTH);
    return clean ? { channelId, name: clean } : CHANNEL_NAME_ERROR;
  },

  [MESSAGE_TYPES.DELETE_CHANNEL]: ({ channelId }) => (isId(channelId) ? { channelId } : 'Canal invalide.'),
  [MESSAGE_TYPES.MOVE_CHANNEL]: ({ channelId, beforeId }) => (isId(channelId) && (beforeId === null || isId(beforeId)) && beforeId !== channelId
    ? { channelId, beforeId }
    : 'Déplacement de canal invalide.'),

  [MESSAGE_TYPES.MOVE_MEMBER]: ({ memberId, channelId }) => (isId(memberId) && isChannelOrNone(channelId)
    ? { memberId, channelId }
    : 'Déplacement invalide.'),

  [MESSAGE_TYPES.SET_HEARING]: ({ channelId, sourceId, enabled }) => (isId(channelId) && isId(sourceId)
    ? { channelId, sourceId, enabled: enabled === true }
    : 'Règle d\'écoute invalide.'),

  [MESSAGE_TYPES.SET_BROADCAST]: ({ channelId, enabled }) => (isId(channelId)
    ? { channelId, enabled: enabled === true }
    : 'Canal invalide.'),

  [MESSAGE_TYPES.SET_ALL_HEARING]: ({ enabled }) => (typeof enabled === 'boolean'
    ? { enabled }
    : 'Règle d\'écoute invalide.'),

  [MESSAGE_TYPES.SET_PRIORITY]: ({ channelId, enabled }) => (isId(channelId)
    ? { channelId, enabled: enabled === true }
    : 'Canal invalide.'),

  [MESSAGE_TYPES.SET_MANAGER]: ({ memberId }) => (isId(memberId) ? { memberId } : 'Membre invalide.'),
  [MESSAGE_TYPES.KICK_MEMBER]: ({ memberId }) => (isId(memberId) ? { memberId } : 'Membre invalide.'),
  [MESSAGE_TYPES.SET_LOCKED]: ({ locked }) => ({ locked: locked === true }),
  [MESSAGE_TYPES.REGENERATE_CODE]: () => ({}),

  // La session vérifie que ce rôle existe
  [MESSAGE_TYPES.SET_ROLE]: ({ memberId, role }) => (isId(memberId) && isId(role)
    ? { memberId, role }
    : 'Rôle invalide.'),

  [MESSAGE_TYPES.SAVE_ROLE]: ({ id, name, permissions }) => {
    if (id !== undefined && id !== null && !isId(id)) return 'Rôle invalide.';
    const clean = cleanText(name, ROLE_NAME_LENGTH);
    if (!clean) return `Nom de rôle invalide (${ROLE_NAME_LENGTH.min} à ${ROLE_NAME_LENGTH.max} caractères).`;
    if (isReservedRoleName(clean)) return `« ${clean} » est déjà un rôle de base : choisissez un autre nom.`;
    if (!Array.isArray(permissions)) return 'Options du rôle invalides.';
    return { id: id ?? null, name: clean, permissions: parsePermissions(permissions) };
  },

  [MESSAGE_TYPES.DELETE_ROLE]: ({ id }) => (isId(id) ? { id } : 'Rôle invalide.'),
  [MESSAGE_TYPES.SET_DEFAULT_ROLE]: ({ role }) => (isId(role) && role !== 'manager' ? { role } : 'Rôle invalide.'),
  [MESSAGE_TYPES.SET_DEFAULT_CHANNEL]: ({ channelId }) => (isChannelOrNone(channelId) ? { channelId } : 'Canal invalide.'),

  // name : texte (vide = sans nom) ; droits : booléens. Au moins un champ.
  [MESSAGE_TYPES.SET_SESSION_SETTINGS]: ({ name, ...rights }) => {
    const update = { settings: parseSettings(rights) };
    if (name !== undefined) {
      const empty = typeof name === 'string' && name.trim() === '';
      const clean = empty ? null : cleanText(name, SESSION_NAME_LENGTH);
      if (!empty && !clean) return `Nom de session invalide (${SESSION_NAME_LENGTH.max} caractères maximum).`;
      update.name = clean;
    }
    if (update.name === undefined && Object.keys(update.settings).length === 0) return 'Aucun paramètre à modifier.';
    return update;
  },
};

for (const type of RELAYED_TYPES) {
  PARSERS[type] = ({ to, payload }) => (isId(to) && payload !== undefined && payload !== null
    ? { to, payload }
    : `Message ${type} incomplet (to et payload requis).`);
}

/** Décode un message brut. Retourne { message } ou { error, type }. */
function parseMessage(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return { error: 'Message JSON invalide.', type: null };
  }
  if (!data || typeof data !== 'object' || typeof data.type !== 'string') {
    return { error: 'Message sans type.', type: null };
  }

  const parser = Object.hasOwn(PARSERS, data.type) ? PARSERS[data.type] : null;
  if (!parser) return { error: `Type de message inconnu : ${data.type}.`, type: data.type };

  const result = parser(data);
  if (typeof result === 'string') return { error: result, type: data.type };
  return { message: { type: data.type, ...result } };
}

module.exports = {
  MESSAGE_TYPES,
  TARGETS,
  channelTarget,
  ROLES,
  PERMISSIONS,
  DEPUTY_PERMISSIONS,
  MAX_CUSTOM_ROLES,
  DEFAULT_SESSION_SETTINGS,
  ERROR_CODES,
  SESSION_STATUS,
  MAX_CHECKED_CODES,
  RELAYED_TYPES,
  COMMAND_PERMISSIONS,
  MANAGER_TYPES,
  ADMIN_TYPES,
  NICKNAME_LENGTH,
  CHANNEL_NAME_LENGTH,
  parseTemplate,
  parseMessage,
};
