import type { Catalog } from '../index';

// French. Draft translation, needs review by a native speaker.

export const fr: Catalog = {
  'nav.skip': 'Aller au contenu',
  'nav.account': 'Compte',
  'nav.signIn': 'Se connecter',
  'nav.write': 'Écrire',
  'nav.myPosts': 'Mes publications :',
  'nav.language': 'Langue',
  'nav.site': 'Site',
  'footer.myPosts': 'Mes publications',
  'footer.about': 'À propos',
  'footer.privacy': 'Confidentialité',
  'footer.terms': 'Conditions',
  'footer.source': 'Code source',
  'footer.colophon':
    '{siteName} est gratuit et open source, sans publicité, sans cookies et sans pisteurs. Créé par {author}.',
  'common.loading': 'Chargement…',
  'common.close': 'Fermer',
  'common.tryAgain': 'Réessayer',

  'home.docTitle': 'Écrivez long, partagez le lien',
  'home.title': 'Écrivez long. Partagez le lien.',
  'home.lede':
    '{siteName} transforme une longue réflexion en une page légère et rapide, avec un lien court à partager sur X, Bluesky ou ailleurs. C’est gratuit, sans publicité, sans cookies et sans pisteurs.',
  'home.start': 'Commencer à écrire',
  'home.sample': 'Lire un exemple',
  'home.since': 'Gratuit depuis 2020. Sans publicité, sans cookies, sans pisteurs.',
  'home.specimenTitle': 'Certaines choses demandent plus de 280 caractères',
  'home.specimenText1':
    'Des excuses. Un remerciement. Une longue réponse à une question courte. Certaines choses ne tiennent pas dans une publication, et un fil les découpe en morceaux.',
  'home.specimenText2':
    'Alors écrivez-le une fois, en entier, sur une page qui ne contient que vos mots. Pas de barre latérale, pas de fenêtres surgissantes, pas de bandeau sur les cookies. Puis partagez le lien et passez à autre chose.',
  'home.specimenCaption':
    'Une publication est une page calme. Une requête, quelques kilo-octets, rien d’autre.',
  'home.getTitle': 'Ce que vous obtenez',
  'home.freeTitle': 'Gratuit, et ça le restera',
  'home.freeText':
    'Pas d’abonnement, pas d’options payantes, pas de publicité. Le site coûte très peu à faire tourner, il n’y a donc rien à vous vendre.',
  'home.privateTitle': 'Sans cookies, sans pisteurs',
  'home.privateText':
    'Pas d’outils d’analyse ni de bandeau de cookies. Une page de publication fait une seule requête, et c’est tout.',
  'home.unlistedTitle': 'Non répertorié, toujours',
  'home.unlistedText':
    'Ici, ni fil, ni profils, ni recherche. Seules les personnes qui ont le lien peuvent lire une publication.',
  'home.fastTitle': 'Léger et rapide',
  'home.fastText':
    'Chaque publication est une page statique de moins de 10 ko. Elle s’ouvre tout de suite, même avec une connexion lente.',
  'home.keepTitle': 'À vous, pour de bon',
  'home.keepText':
    'Téléchargez toutes vos publications en Markdown quand vous voulez. Supprimez-en une à tout moment.',
  'home.openTitle': 'Open source',
  'home.openText':
    'Sous licence MIT. Lisez le code, proposez une correction ou hébergez votre propre copie.',
  'home.howTitle': 'Comment ça marche',
  'home.step1Title': 'Connectez-vous',
  'home.step1TextX': 'Avec votre compte X. {siteName} ne publie jamais à votre place.',
  'home.step1TextLocal':
    'Créez un compte sur ce site. Il suffit d’un nom d’utilisateur et d’un mot de passe.',
  'home.step2Title': 'Écrivez',
  'home.step2Text':
    'Texte brut ou Markdown, avec un aperçu. Votre brouillon s’enregistre pendant que vous écrivez.',
  'home.step3Title': 'Publiez et partagez',
  'home.step3Text':
    'Vous obtenez un lien court comme {link}. Partagez-le sur X, Bluesky ou où vous voulez.',
  'home.ownTitle': 'Hébergez le vôtre',
  'home.ownText':
    '{siteName} est open source et conçu pour être facile à héberger vous-même, avec des comptes locaux pour se passer de X.',
  'home.ownLink': 'Lire le guide d’hébergement',

  'signIn.title': 'Se connecter',
  'signIn.intro':
    'Connectez-vous pour écrire une publication ou gérer celles que vous avez publiées.',
  'signIn.withX': 'Continuer avec X',
  'signIn.xNote':
    '{siteName} ne publie jamais à votre place. Vous décidez quoi partager, et quand.',
  'signIn.or': 'ou',
  'signIn.localTitle': 'Utiliser un compte local',
  'signIn.createTitle': 'Créer un compte local',
  'signIn.username': 'Nom d’utilisateur',
  'signIn.usernameHint': 'De 3 à 30 caractères : lettres minuscules, chiffres et tirets bas.',
  'signIn.password': 'Mot de passe',
  'signIn.newPassword': 'Choisissez un mot de passe',
  'signIn.passwordHint': 'Au moins 8 caractères. Une courte phrase fait très bien l’affaire.',
  'signIn.submit': 'Se connecter',
  'signIn.create': 'Créer le compte',
  'signIn.signingIn': 'Connexion…',
  'signIn.creating': 'Création du compte…',
  'signIn.newHere': 'Nouveau ici ? {link}',
  'signIn.createLink': 'Créer un compte local',
  'signIn.haveAccount': 'Vous avez déjà un compte ? {link}',
  'signIn.signInLink': 'Se connecter',
  'signIn.localNote':
    'Les comptes locaux n’existent que sur cette copie de {siteName}. Ils servent aux sites auto-hébergés et aux tests.',
  'signIn.signupsClosed': 'La création de comptes est fermée sur ce site pour l’instant.',
  'signIn.noMethods': 'La connexion n’est pas disponible sur ce site pour l’instant.',
  'signIn.failedTitle': 'Nous n’avons pas pu vous connecter',

  'callback.working': 'Fin de la connexion avec X…',
  'callback.failedTitle': 'La connexion avec X n’a pas abouti',
  'callback.denied': 'Vous avez annulé sur X, rien n’a changé.',
  'callback.failed':
    'Nous n’avons pas pu terminer la connexion avec X. Vérifiez votre connexion et réessayez.',
  'callback.retry': 'Retour à la connexion',

  'compose.title': 'Nouvelle publication',
  'compose.tabs': 'Vue de l’éditeur',
  'compose.tabWrite': 'Écrire',
  'compose.tabPreview': 'Aperçu',
  'compose.titleLabel': 'Titre (facultatif)',
  'compose.bodyLabel': 'Publication',
  'compose.bodyPlaceholder': 'Écrivez votre publication…',
  'compose.previewEmpty':
    'Rien à afficher pour l’instant. Écrivez d’abord quelque chose dans l’onglet Écrire.',
  'compose.charCount': {
    one: '{count} caractère',
    many: '{count} de caractères',
    other: '{count} caractères',
  },
  'compose.charOver': '{count} sur {max} caractères',
  'compose.saving': 'Enregistrement…',
  'compose.draftSaved': 'Brouillon enregistré sur cet appareil',
  'compose.draftFailed': 'Brouillon non enregistré. Copiez votre texte en lieu sûr.',
  'compose.help': 'Aide à la mise en forme',
  'compose.helpType': 'Ce que vous tapez',
  'compose.helpGet': 'Ce que vous obtenez',
  'compose.helpBlankLine': 'Une ligne vide',
  'compose.helpParagraph': 'commence un nouveau paragraphe',
  'compose.helpEmphasis': '{bold} et {italic}',
  'compose.helpBold': 'gras',
  'compose.helpItalic': 'italique',
  'compose.helpHeadingWord': 'Intertitre',
  'compose.helpHeading': 'un intertitre',
  'compose.helpQuoteWord': 'Citation',
  'compose.helpQuote': 'une citation',
  'compose.helpItemWord': 'Élément',
  'compose.helpItem': 'un élément de liste',
  'compose.helpLinkWord': 'texte',
  'compose.helpLink': 'un lien',
  'compose.helpCodeWord': 'code',
  'compose.helpCode': 'du code dans le texte',
  'compose.helpBreak': 'un changement de section',
  'compose.language': 'Langue de la publication',
  'compose.publish': 'Publier',
  'compose.publishing': 'Publication…',
  'compose.note':
    'Publier vous donne un lien non répertorié. Rien n’est envoyé sur X tant que vous ne le partagez pas vous-même.',
  'compose.confirmTitle': 'Publier maintenant ?',
  'compose.confirmText':
    'Toute personne qui a le lien pourra la lire. Elle n’apparaîtra dans aucun fil ni aucune recherche ici, et vous pourrez la supprimer à tout moment.',
  'compose.confirmKeep': 'Continuer à écrire',
  'compose.failedTitle': 'Nous n’avons pas pu publier votre texte',
  'compose.draftSafe': 'Votre brouillon est en sécurité sur cet appareil.',

  'posts.title': 'Mes publications',
  'posts.signedInX': 'Connecté en tant que @{handle} sur X.',
  'posts.signedInLocal': 'Connecté en tant que {handle}.',
  'posts.unlisted':
    'Aucune publication ici n’est répertoriée : seules les personnes qui ont le lien peuvent la lire.',
  'posts.listLabel': 'Vos publications, de la plus récente à la plus ancienne',
  'posts.draftTitle': 'Vous avez un brouillon',
  'posts.draftText': '« {title} ». Enregistré {when} sur cet appareil.',
  'posts.draftJustNow': '« {title} ». Enregistré à l’instant sur cet appareil.',
  'posts.keepWriting': 'Continuer à écrire',
  'posts.discardDraft': 'Abandonner le brouillon',
  'posts.emptyTitle': 'Rien pour l’instant',
  'posts.emptyText': 'Quand vous publiez quelque chose, il apparaît ici avec son lien.',
  'posts.writeFirst': 'Écrire votre première publication',
  'posts.loadFailedTitle': 'Nous n’avons pas pu charger vos publications',
  'posts.accountTitle': 'Votre compte',
  'posts.downloadText':
    'Vos publications vous appartiennent. Téléchargez-les toutes dans un .zip de fichiers Markdown, un fichier par publication.',
  'posts.download': 'Télécharger mes publications',
  'posts.downloading': 'Préparation du téléchargement…',
  'posts.downloadingPart': 'Préparation de la partie {part}…',
  'posts.signOut': 'Se déconnecter',
  'posts.signedOut': 'Déconnecté',
  'posts.deleteAccount': 'Supprimer mon compte',
  'posts.deleteAccountTitle': 'Supprimer votre compte ?',
  'posts.deleteAccountText':
    'Toutes vos publications sont supprimées et leurs liens ne fonctionnent plus pour personne. Cette action est définitive. Ce que vous avez partagé sur X ou Bluesky y reste.',
  'posts.deleteAccountKeep': 'Garder mon compte',
  'posts.deleteAccountConfirm': 'Supprimer le compte',
  'posts.deleting': 'Suppression…',
  'posts.deletingAccount': 'Suppression de votre compte. Cela peut prendre jusqu’à une minute…',
  'posts.deleteContinues':
    'Le compte que vous avez choisi de supprimer est toujours en cours de suppression.',
  'posts.accountDeleted': 'Compte supprimé',

  'deleted.title': 'Votre publication est supprimée',
  'deleted.text':
    'Le lien ne fonctionne plus. Si vous l’avez partagé sur X ou Bluesky, ces messages y sont toujours : vous voudrez peut-être les retirer aussi.',
  'deleted.write': 'Écrire une nouvelle publication',
  'deleted.back': 'Retour à mes publications',

  'post.write': 'Écrire',
  'post.byX': 'Par {handle} sur X · {date}',
  'post.byLocal': 'Par {handle} · {date}',
  'post.untitledX': 'Publication de @{handle}',
  'post.untitledLocal': 'Publication de {handle}',
  'post.shareX': 'Partager sur X',
  'post.shareBluesky': 'Partager sur Bluesky',
  'post.published':
    'Publié avec {siteName}. Gratuit, sans publicité, sans cookies et sans pisteurs.',

  'post.yoursTitle': 'Ceci est votre publication',
  'post.yoursText':
    'Vous seul voyez cet encadré. La publication n’est pas répertoriée : seules les personnes qui ont le lien peuvent la lire.',
  'post.copyLink': 'Copier le lien',
  'post.linkCopied': 'Lien copié',
  'post.delete': 'Supprimer',
  'post.deleteTitle': 'Supprimer cette publication ?',
  'post.deleteText':
    'Le lien ne fonctionnera plus pour personne. Cette action est définitive. Ce que vous avez partagé sur X ou Bluesky y reste.',
  'post.deleteKeep': 'Garder la publication',
  'post.deleteConfirm': 'Supprimer la publication',
  'post.deleting': 'Suppression…',

  'notFound.title': 'Nous n’avons pas trouvé cette page',
  'notFound.body':
    'L’auteur a peut-être supprimé cette publication, ou le lien contient une faute de frappe. Les publications ne sont pas répertoriées, il n’y a donc pas de liste où chercher.',
  'notFound.home': 'Aller à l’accueil',

  'error.title': 'Cette page ne s’est pas chargée',
  'error.text':
    'Ce que vous écriviez est toujours enregistré sur cet appareil. Rechargez la page pour réessayer.',
  'error.reload': 'Recharger',

  'export.empty': "Vous n'avez encore aucune publication.",

  'about.title': 'À propos de {siteName}',
  'about.intro':
    '{siteName} est un endroit gratuit pour publier un long texte et partager le lien. Sans publicité, sans cookies, sans pisteurs. Aucune publication n’est répertoriée : ici, ni fil, ni profils, ni recherche, donc seules les personnes qui ont le lien peuvent la lire. {siteName} est open source et n’est pas affilié à X.',
  'about.howTitle': 'Comment ça marche ?',
  'about.how':
    "Quand vous publiez, votre texte devient une petite page web statique, une seule fois. Les lecteurs la reçoivent directement d'un réseau de diffusion de contenu : elle se charge vite et ne coûte presque rien à servir. Aucun code ne s'exécute quand quelqu'un lit votre publication.",
  'about.principlesTitle': 'Principes',
  'about.principleNoAds': "Pas de publicité, pas de pisteurs, pas d'analytique, pas de cookies.",
  'about.principleUnlisted':
    'Les publications ne sont pas répertoriées : ni fil, ni recherche, ni profils publics.',
  'about.principleSmall': 'Chaque page tient en une seule requête, généralement moins de 10 ko.',
  'about.principleOpen': 'Le code est open source, sous licence MIT.',
  'about.historyTitle': 'D’où ça vient',
  'about.history':
    '{siteName} est né en 2020 pour écrire plus que ce qu’autorise une publication sur X, sans publicité ni pisteurs. Il n’est affilié ni à X ni à Bluesky.',

  'privacy.title': 'Confidentialité',
  'privacy.updated': 'Dernière mise à jour : novembre 2026',
  'privacy.intro': 'En bref : nous collectons le moins possible et nous ne vendons jamais rien.',
  'privacy.noCookies':
    'La lecture et la publication se font sans cookies. L’administration privée du site utilise un cookie de session sécurisé.',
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
  'privacy.storedDevice':
    'Sur votre appareil uniquement : votre brouillon non publié et la langue d’interface choisie. Ils restent dans le stockage de votre navigateur et n’arrivent jamais sur nos serveurs.',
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

  'errors.bad_request': "Quelque chose n'allait pas dans la requête. Réessayez.",
  'errors.unauthorized': 'Votre session est terminée. Reconnectez-vous pour continuer.',
  'errors.not_found': 'Introuvable. Le contenu a peut-être été supprimé.',
  'errors.invalid_handle':
    "Les noms d'utilisateur comptent de 3 à 30 caractères : lettres minuscules, chiffres et tirets bas.",
  'errors.invalid_password': 'Le mot de passe doit compter au moins 8 caractères.',
  'errors.handle_taken': "Ce nom d'utilisateur est déjà pris. Choisissez-en un autre.",
  'errors.invalid_credentials':
    "Le nom d'utilisateur et le mot de passe ne correspondent pas. Réessayez.",
  'errors.signups_closed': "La création de comptes est fermée sur ce site pour l'instant.",
  'errors.rate_limited': 'Trop de tentatives. Patientez quelques minutes avant de réessayer.',
  'errors.title_too_long': 'Le titre est trop long.',
  'errors.markdown_empty': 'Écrivez quelque chose avant de publier.',
  'errors.markdown_too_long': 'La publication est trop longue.',
  'errors.invalid_lang': 'Choisissez une langue pour la publication.',
  'errors.x_disabled': "La connexion avec X n'est pas disponible sur ce site.",
  'errors.x_failed': "Nous n'avons pas pu terminer la connexion avec X. Réessayez.",
  'errors.payload_too_large': 'La publication est trop volumineuse pour être envoyée.',
  'errors.internal': 'Un problème est survenu de notre côté. Réessayez dans un instant.',
  'errors.account_deleting': 'Ce compte est en cours de suppression. Réessayez dans un instant.',
  'errors.forbidden': "Cette requête n'est pas autorisée.",
  'errors.account_switched': 'Un autre compte s’est connecté, cet onglet s’est donc arrêté.',
  'errors.maintenance': 'Le site est en cours de mise à jour. Réessayez dans quelques minutes.',
  'errors.network': 'Impossible de joindre le serveur. Vérifiez votre connexion et réessayez.',
};
