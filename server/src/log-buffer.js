const util = require('util');

const DEFAULT_SIZE = 200;
// Une ligne démesurée (pile d'erreur, objet énorme) ne doit pas gonfler la mémoire ni les messages aux administrateurs
const MAX_MESSAGE_LENGTH = 4000;
// Horodatage déjà ajouté par le journal du serveur (voir index.js) : retiré du texte, gardé dans `at`
const LEADING_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z /;
const LEVELS = Object.freeze({ log: 'info', info: 'info', debug: 'info', warn: 'warn', error: 'error' });

/**
 * Les dernières lignes du journal du serveur, en mémoire (tampon circulaire) : le panneau d'administration de l'application
 * les affiche, puis reçoit chaque nouvelle ligne en direct (voir admin.js). Rien n'est écrit sur le disque.
 */
class LogBuffer {
  #entries;
  #start = 0;
  #count = 0;
  #seq = 0;
  #listeners = new Set();

  constructor(size = DEFAULT_SIZE) {
    this.#entries = new Array(size);
  }

  get size() {
    return this.#entries.length;
  }

  /** Ajoute une ligne : { seq, at (ms), level ('info' | 'warn' | 'error'), message }. */
  push(level, message, at = Date.now()) {
    let text = String(message);
    const stamp = LEADING_TIMESTAMP.exec(text);
    if (stamp) {
      const parsed = Date.parse(stamp[0].trim());
      if (!Number.isNaN(parsed)) at = parsed;
      text = text.slice(stamp[0].length);
    }
    if (text.length > MAX_MESSAGE_LENGTH) text = `${text.slice(0, MAX_MESSAGE_LENGTH)}…`;
    this.#seq += 1;
    const entry = Object.freeze({ seq: this.#seq, at, level, message: text });
    const capacity = this.#entries.length;
    this.#entries[(this.#start + this.#count) % capacity] = entry;
    if (this.#count < capacity) this.#count += 1;
    else this.#start = (this.#start + 1) % capacity;
    for (const listener of this.#listeners) {
      try {
        listener(entry);
      } catch {
        // Un abonné en panne ne doit jamais empêcher d'écrire le journal
      }
    }
    return entry;
  }

  /** Les lignes gardées, de la plus ancienne à la plus récente. */
  entries() {
    const capacity = this.#entries.length;
    return Array.from({ length: this.#count }, (_, i) => this.#entries[(this.#start + i) % capacity]);
  }

  /** Appelé pour chaque nouvelle ligne ; retourne la fonction de désabonnement. */
  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Recopie tout ce qui passe par console.log / info / warn / error / debug, sans rien changer à l'affichage normal
   * (journal de Render, de Docker, ou fenêtre du serveur). Retourne la fonction qui rétablit la console d'origine.
   */
  captureConsole(target = console) {
    const originals = {};
    for (const [method, level] of Object.entries(LEVELS)) {
      const original = target[method];
      if (typeof original !== 'function') continue;
      originals[method] = original;
      target[method] = (...args) => {
        original.apply(target, args);
        let text;
        try {
          text = util.format(...args);
        } catch {
          text = args.map(String).join(' ');
        }
        this.push(level, text);
      };
    }
    return () => Object.assign(target, originals);
  }
}

module.exports = { LogBuffer, MAX_MESSAGE_LENGTH };
