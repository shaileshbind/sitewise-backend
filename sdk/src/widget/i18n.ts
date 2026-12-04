/** The widget's own labels. Answers come in the language the question was asked in; these frame them. */

export type Labels = {
  open: string
  close: string
  send: string
  question: string
  searching: string
  writing: string
  sources: string
  copy: string
  copied: string
  helpful: string
  notHelpful: string
  thanks: string
  error: string
  busy: string
  unavailable: string
  powered: string
  newChat: string
  restarted: string
}

const en: Labels = {
  open: 'Ask a question',
  close: 'Close',
  send: 'Ask',
  question: 'Your question',
  searching: 'Searching the site…',
  writing: 'Writing the answer…',
  sources: 'Sources',
  copy: 'Copy',
  copied: 'Copied',
  helpful: 'Helpful',
  notHelpful: 'Not helpful',
  thanks: 'Thanks for the feedback.',
  error: 'Something went wrong. Try again.',
  busy: 'Too many questions right now. Try again in a minute.',
  unavailable: 'Search is not available right now.',
  powered: 'Powered by Sitewise',
  newChat: 'New conversation',
  restarted: 'The earlier conversation had expired, so this question starts a new one.',
}

const LABELS: Record<string, Labels> = {
  en,
  fr: {
    open: 'Poser une question',
    close: 'Fermer',
    send: 'Demander',
    question: 'Votre question',
    searching: 'Recherche sur le site…',
    writing: 'Rédaction de la réponse…',
    sources: 'Sources',
    copy: 'Copier',
    copied: 'Copié',
    helpful: 'Utile',
    notHelpful: 'Pas utile',
    thanks: 'Merci pour votre avis.',
    error: "Une erreur s'est produite. Réessayez.",
    busy: 'Trop de questions en ce moment. Réessayez dans une minute.',
    unavailable: "La recherche n'est pas disponible pour le moment.",
    powered: 'Propulsé par Sitewise',
    newChat: 'Nouvelle conversation',
    restarted: 'La conversation précédente avait expiré : cette question en commence une nouvelle.',
  },
  de: {
    open: 'Frage stellen',
    close: 'Schließen',
    send: 'Fragen',
    question: 'Ihre Frage',
    searching: 'Website wird durchsucht…',
    writing: 'Antwort wird geschrieben…',
    sources: 'Quellen',
    copy: 'Kopieren',
    copied: 'Kopiert',
    helpful: 'Hilfreich',
    notHelpful: 'Nicht hilfreich',
    thanks: 'Danke für Ihr Feedback.',
    error: 'Etwas ist schiefgelaufen. Bitte erneut versuchen.',
    busy: 'Gerade zu viele Fragen. Bitte in einer Minute erneut versuchen.',
    unavailable: 'Die Suche ist gerade nicht verfügbar.',
    powered: 'Bereitgestellt von Sitewise',
    newChat: 'Neues Gespräch',
    restarted: 'Das vorherige Gespräch war abgelaufen, daher beginnt diese Frage ein neues.',
  },
  es: {
    open: 'Hacer una pregunta',
    close: 'Cerrar',
    send: 'Preguntar',
    question: 'Tu pregunta',
    searching: 'Buscando en el sitio…',
    writing: 'Escribiendo la respuesta…',
    sources: 'Fuentes',
    copy: 'Copiar',
    copied: 'Copiado',
    helpful: 'Útil',
    notHelpful: 'No es útil',
    thanks: 'Gracias por tu opinión.',
    error: 'Algo salió mal. Inténtalo de nuevo.',
    busy: 'Demasiadas preguntas ahora mismo. Inténtalo en un minuto.',
    unavailable: 'La búsqueda no está disponible ahora mismo.',
    powered: 'Con tecnología de Sitewise',
    newChat: 'Nueva conversación',
    restarted: 'La conversación anterior había caducado, así que esta pregunta empieza una nueva.',
  },
}

export function labelsFor(language: string): Labels {
  const code = language.toLowerCase().split('-')[0] ?? 'en'
  // Own keys only: "constructor" or "__proto__" must not reach Object.prototype.
  return Object.prototype.hasOwnProperty.call(LABELS, code) ? LABELS[code]! : en
}
