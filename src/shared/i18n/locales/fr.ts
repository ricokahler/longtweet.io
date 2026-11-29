import type { Catalog } from '../index';

// French. Draft translation, needs review by a native speaker.

export const fr: Catalog = {
  'nav.skip': 'Aller au contenu',
  'nav.home': 'Accueil',
  'nav.compose': 'Nouvelle publication',
  'nav.posts': 'Mes publications',
  'nav.signIn': 'Se connecter',
  'nav.signOut': 'Se déconnecter',
  'nav.main': 'Principale',
  'footer.about': 'À propos',
  'footer.privacy': 'Confidentialité',
  'footer.terms': 'Conditions',
  'footer.source': 'Code source',
  'footer.language': 'Langue',
  'footer.tagline': 'Gratuit, sans publicité, sans pisteurs, open source.',
  'common.loading': 'Chargement…',
  'common.untitled': 'Sans titre',
  'common.backHome': "Retour à l'accueil",

  'home.title': 'Écrivez long. Partagez le lien.',
  'home.lead':
    '{siteName} est un endroit gratuit pour publier des textes trop longs pour X ou Bluesky. Écrivez ici, publiez, puis partagez le lien où vous voulez.',
  'home.pointFree': 'Gratuit, sans publicité, sans pisteurs et sans cookies.',
  'home.pointFast':
    'Chaque publication est une seule petite page qui se charge vite, même avec une connexion lente.',
  'home.pointUnlisted':
    'Les publications ne sont pas répertoriées. Seules les personnes qui ont le lien peuvent les lire.',
  'home.pointOpen': 'Open source sous licence MIT. Vous pouvez héberger votre propre instance.',
  'home.ctaSignIn': 'Se connecter pour écrire',
  'home.ctaCompose': 'Écrire une publication',
  'home.signedInAs': 'Connecté en tant que @{handle}.',

  'signIn.title': 'Se connecter',
  'signIn.withX': 'Se connecter avec X',
  'signIn.xNote':
    "Vous confirmerez sur X. Nous lisons seulement votre nom d'utilisateur X et ne publions jamais à votre place.",
  'signIn.or': 'ou',
  'signIn.localTitle': 'Utiliser un compte {siteName}',
  'signIn.tabSignIn': 'Se connecter',
  'signIn.tabSignUp': 'Créer un compte',
  'signIn.handle': "Nom d'utilisateur",
  'signIn.handleHint': '3 à 30 caractères : lettres minuscules, chiffres et tirets bas.',
  'signIn.password': 'Mot de passe',
  'signIn.passwordHint': 'Au moins 8 caractères.',
  'signIn.submitSignIn': 'Se connecter',
  'signIn.submitSignUp': 'Créer un compte',
  'signIn.working': 'Un instant…',
  'signIn.signupsClosed': "La création de comptes est fermée sur ce site pour l'instant.",
  'signIn.noMethods': "La connexion n'est pas disponible sur ce site pour l'instant.",

  'callback.working': 'Connexion avec X en cours…',
  'callback.denied': 'La connexion avec X a été annulée.',
  'callback.failed': "Nous n'avons pas pu terminer la connexion avec X. Veuillez réessayer.",
  'callback.retry': 'Retour à la connexion',

  'compose.title': 'Nouvelle publication',
  'compose.writingAs': 'Vous écrivez en tant que @{handle}',
  'compose.titleLabel': 'Titre',
  'compose.titlePlaceholder': 'Titre (facultatif)',
  'compose.bodyLabel': 'Votre publication',
  'compose.bodyPlaceholder': 'Écrivez ici. Le Markdown fonctionne.',
  'compose.tabs': "Mode de l'éditeur",
  'compose.tabWrite': 'Écrire',
  'compose.tabPreview': 'Aperçu',
  'compose.previewEmpty': "Rien à afficher pour l'instant.",
  'compose.hint':
    'Laissez une ligne vide entre les paragraphes. Utilisez # pour les titres, **gras**, _italique_, > pour les citations et [texte](https://example.com) pour les liens.',
  'compose.language': 'Langue de cette publication',
  'compose.charCount': {
    one: '{count} caractère',
    many: '{count} de caractères',
    other: '{count} caractères',
  },
  'compose.charMax': 'maximum {max}',
  'compose.tooLong':
    "Les publications peuvent compter jusqu'à {max} caractères, soit environ 100 pages.",
  'compose.titleTooLong': "Les titres peuvent compter jusqu'à {max} caractères.",
  'compose.draftSaved': 'Brouillon enregistré sur cet appareil',
  'compose.draftNotSaved': 'Brouillon pas encore enregistré',
  'compose.publish': 'Publier',
  'compose.publishing': 'Publication…',
  'compose.confirm':
    'Publier maintenant ? Toute personne qui a le lien pourra la lire. Vous pourrez la supprimer plus tard.',
  'compose.unlistedNote':
    'Votre publication ne sera pas répertoriée : seules les personnes qui ont le lien pourront la trouver.',

  'posts.title': 'Mes publications',
  'posts.onlyYou': 'Vous seul pouvez voir cette liste.',
  'posts.count': {
    one: '{count} publication',
    many: '{count} de publications',
    other: '{count} publications',
  },
  'posts.empty': "Vous n'avez encore rien publié.",
  'posts.writeFirst': 'Écrire votre première publication',
  'posts.publishedOn': 'Publiée le {date}',
  'posts.open': 'Ouvrir',
  'posts.delete': 'Supprimer',
  'posts.deleteConfirm': 'Supprimer « {title} » ? Cette action est définitive.',
  'posts.deleting': 'Suppression…',
  'posts.deleted': 'Publication supprimée.',
  'posts.download': 'Télécharger toutes les publications (.zip)',
  'posts.downloading': 'Préparation du téléchargement…',
  'posts.downloadingPart': 'Préparation de la partie {part} sur {parts}…',
  'posts.accountTitle': 'Votre compte',
  'posts.deleteAccount': 'Supprimer mon compte',
  'posts.deleteAccountConfirm': {
    one: 'Supprimer votre compte et votre {count} publication ? Cette action est définitive.',
    many: 'Supprimer votre compte et vos {count} de publications ? Cette action est définitive.',
    other: 'Supprimer votre compte et vos {count} publications ? Cette action est définitive.',
  },
  'posts.accountDeleted': 'Votre compte et vos publications ont été supprimés.',

  'export.empty': "Vous n'avez encore aucune publication.",
  'posts.deletingAccount': 'Suppression de votre compte. Cela peut prendre jusqu’à une minute…',
  'post.untitled': 'Publication de @{handle}',
  'post.yours': 'Cette publication est la vôtre. Vous seul voyez ces boutons.',
  'post.delete': 'Supprimer',
  'post.shareX': 'Partager sur X',
  'post.shareBluesky': 'Partager sur Bluesky',
  'post.writtenOn': 'Écrit sur {siteName}',

  'notFound.title': 'Page introuvable',
  'notFound.body': 'Cette publication a peut-être été supprimée, ou le lien est incomplet.',

  'about.title': 'À propos de {siteName}',
  'about.whatTitle': "Qu'est-ce que c'est ?",
  'about.what':
    "{siteName} est un service gratuit et open source pour publier des textes longs et partager le lien. Il est né en 2020 pour écrire plus que ce qu'autorise une publication sur X, sans publicité ni pisteurs.",
  'about.howTitle': 'Comment ça marche ?',
  'about.how':
    "Quand vous publiez, votre texte devient une petite page web statique, une seule fois. Les lecteurs la reçoivent directement d'un réseau de diffusion de contenu : elle se charge vite et ne coûte presque rien à servir. Aucun code ne s'exécute quand quelqu'un lit votre publication.",
  'about.principlesTitle': 'Principes',
  'about.principleNoAds': "Pas de publicité, pas de pisteurs, pas d'analytique, pas de cookies.",
  'about.principleUnlisted':
    'Les publications ne sont pas répertoriées : ni fil, ni recherche, ni profils publics.',
  'about.principleSmall': 'Chaque page tient en une seule requête, généralement moins de 10 ko.',
  'about.principleOpen': 'Le code est open source, sous licence MIT.',
  'about.affiliation': "{siteName} n'est affilié ni à X ni à Bluesky.",

  'privacy.title': 'Confidentialité',
  'privacy.updated': 'Dernière mise à jour : novembre 2026',
  'privacy.intro': 'En bref : nous collectons le moins possible et nous ne vendons jamais rien.',
  'privacy.noCookies': "Nous n'utilisons pas de cookies.",
  'privacy.noTrackers':
    "Nous n'utilisons ni pisteurs, ni outils d'analyse, ni publicité, ni aucun autre service tiers sur nos pages.",
  'privacy.unlisted':
    'Toute personne qui a le lien peut lire une publication, mais nous ne les répertorions pas, ne les indexons pas et ne les recommandons pas, et nous demandons aux moteurs de recherche de ne pas les indexer.',
  'privacy.storedTitle': 'Ce que nous conservons',
  'privacy.storedPosts':
    'Vos publications : le titre, le texte écrit, la langue et la date. Nous gardons le texte original pour pouvoir reconstruire les pages et pour que vous puissiez tout télécharger.',
  'privacy.storedLocal':
    "Si vous créez un compte {siteName} : votre nom d'utilisateur et une empreinte salée de votre mot de passe. Nous ne conservons jamais le mot de passe lui-même.",
  'privacy.storedX':
    "Si vous vous connectez avec X : votre identifiant et votre nom d'utilisateur X. Nous les lisons une fois à la connexion et ne gardons aucun jeton d'accès X : nous ne pouvons donc rien lire ni publier sur X à votre place.",
  'privacy.storedSession':
    "Une session de connexion, conservée dans le stockage de votre navigateur (ce n'est pas un cookie) et sur nos serveurs, qui expire après 30 jours ou à la déconnexion.",
  'privacy.logs':
    'Nos serveurs conservent des journaux techniques pendant 30 jours au plus (type de requête, statut, durée) pour faire fonctionner le service. Ils ne contiennent ni le contenu de vos publications ni votre mot de passe.',
  'privacy.controlTitle': 'Vous gardez la main',
  'privacy.control':
    'Vous pouvez supprimer une publication à tout moment, télécharger toutes vos publications dans un fichier zip et supprimer votre compte avec tout son contenu depuis la page Mes publications.',
  'privacy.backups':
    "Une publication supprimée disparaît du site en quelques minutes, le temps que les caches se vident. Les sauvegardes conservent les publications et comptes supprimés jusqu'à 35 jours, puis ils sont effacés.",
  'privacy.contact': 'Des questions ? Ouvrez une issue sur la page du projet.',

  'terms.title': 'Conditions',
  'terms.age': 'Vous devez avoir au moins 13 ans pour utiliser {siteName}.',
  'terms.content':
    'Vous êtes responsable de ce que vous publiez, y compris du respect des lois qui vous concernent.',
  'terms.remove':
    'Nous pouvons retirer des contenus ou des comptes qui enfreignent ces conditions ou la loi.',
  'terms.x': 'Si vous vous connectez avec X, vous devez aussi respecter les règles de X.',
  'terms.asIs':
    'Le service est fourni tel quel, sans aucune garantie et sans engagement de disponibilité.',
  'terms.changes':
    'Ces conditions peuvent évoluer. La version en vigueur se trouve toujours sur cette page.',
  'terms.license': 'Le logiciel est open source, sous licence MIT.',

  'errors.bad_request': "Quelque chose n'allait pas dans la requête. Veuillez réessayer.",
  'errors.unauthorized': 'Veuillez vous reconnecter.',
  'errors.not_found': 'Introuvable. Le contenu a peut-être été supprimé.',
  'errors.invalid_handle':
    "Les noms d'utilisateur comptent de 3 à 30 caractères : lettres minuscules, chiffres et tirets bas.",
  'errors.invalid_password': 'Le mot de passe doit compter au moins 8 caractères.',
  'errors.handle_taken': "Ce nom d'utilisateur est déjà pris. Veuillez en choisir un autre.",
  'errors.invalid_credentials': "Le nom d'utilisateur et le mot de passe ne correspondent pas.",
  'errors.signups_closed': "La création de comptes est fermée sur ce site pour l'instant.",
  'errors.rate_limited':
    'Trop de tentatives. Veuillez patienter quelques minutes avant de réessayer.',
  'errors.title_too_long': 'Le titre est trop long.',
  'errors.markdown_empty': 'Écrivez quelque chose avant de publier.',
  'errors.markdown_too_long': 'La publication est trop longue.',
  'errors.invalid_lang': 'Veuillez choisir une langue pour la publication.',
  'errors.x_disabled': "La connexion avec X n'est pas disponible sur ce site.",
  'errors.x_failed': "Nous n'avons pas pu terminer la connexion avec X. Veuillez réessayer.",
  'errors.payload_too_large': 'La publication est trop volumineuse pour être envoyée.',
  'errors.internal': 'Un problème est survenu de notre côté. Veuillez réessayer.',
  'errors.account_deleting': 'Ce compte est en cours de suppression.',
  'errors.forbidden': "Cette requête n'est pas autorisée.",
  'errors.busy': 'Cela a pris trop de temps. Veuillez réessayer dans un instant.',
  'errors.network': 'Impossible de joindre le serveur. Vérifiez votre connexion et réessayez.',
};
