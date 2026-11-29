import type { Catalog } from '../index';

// Spanish. Draft translation, needs review by a native speaker.

export const es: Catalog = {
  'nav.skip': 'Saltar al contenido',
  'nav.home': 'Inicio',
  'nav.compose': 'Nueva publicación',
  'nav.posts': 'Mis publicaciones',
  'nav.signIn': 'Iniciar sesión',
  'nav.signOut': 'Cerrar sesión',
  'nav.main': 'Principal',
  'footer.about': 'Acerca de',
  'footer.privacy': 'Privacidad',
  'footer.terms': 'Términos',
  'footer.source': 'Código fuente',
  'footer.language': 'Idioma',
  'footer.tagline': 'Gratis, sin anuncios, sin rastreadores, de código abierto.',
  'common.loading': 'Cargando…',
  'common.untitled': 'Sin título',
  'common.backHome': 'Volver al inicio',

  'home.title': 'Escribe largo. Comparte el enlace.',
  'home.lead':
    '{siteName} es un lugar gratuito para publicar textos demasiado largos para X o Bluesky. Escribe aquí, publica y comparte el enlace donde quieras.',
  'home.pointFree': 'Gratis, sin anuncios, sin rastreadores y sin cookies.',
  'home.pointFast':
    'Cada publicación es una sola página pequeña que carga rápido, incluso con una conexión lenta.',
  'home.pointUnlisted':
    'Las publicaciones no aparecen en ninguna lista. Solo quien tenga el enlace puede leerlas.',
  'home.pointOpen': 'De código abierto con licencia MIT. Puedes tener tu propia instancia.',
  'home.ctaSignIn': 'Inicia sesión para escribir',
  'home.ctaCompose': 'Escribir una publicación',
  'home.signedInAs': 'Sesión iniciada como @{handle}.',

  'signIn.title': 'Iniciar sesión',
  'signIn.withX': 'Iniciar sesión con X',
  'signIn.xNote':
    'Confirmarás en X. Solo leemos tu usuario de X y nunca publicamos nada en tu nombre.',
  'signIn.or': 'o',
  'signIn.localTitle': 'Usa una cuenta de {siteName}',
  'signIn.tabSignIn': 'Iniciar sesión',
  'signIn.tabSignUp': 'Crear cuenta',
  'signIn.handle': 'Usuario',
  'signIn.handleHint': 'De 3 a 30 caracteres: letras minúsculas, números y guiones bajos.',
  'signIn.password': 'Contraseña',
  'signIn.passwordHint': 'Al menos 8 caracteres.',
  'signIn.submitSignIn': 'Iniciar sesión',
  'signIn.submitSignUp': 'Crear cuenta',
  'signIn.working': 'Un momento…',
  'signIn.signupsClosed': 'Ahora mismo no se pueden crear cuentas nuevas en este sitio.',
  'signIn.noMethods': 'Ahora mismo no se puede iniciar sesión en este sitio.',

  'callback.working': 'Terminando de iniciar sesión con X…',
  'callback.denied': 'Se canceló el inicio de sesión con X.',
  'callback.failed': 'No pudimos terminar el inicio de sesión con X. Inténtalo de nuevo.',
  'callback.retry': 'Volver a iniciar sesión',

  'compose.title': 'Nueva publicación',
  'compose.writingAs': 'Escribes como @{handle}',
  'compose.titleLabel': 'Título',
  'compose.titlePlaceholder': 'Título (opcional)',
  'compose.bodyLabel': 'Tu publicación',
  'compose.bodyPlaceholder': 'Escribe aquí. Puedes usar Markdown.',
  'compose.tabs': 'Modo del editor',
  'compose.tabWrite': 'Escribir',
  'compose.tabPreview': 'Vista previa',
  'compose.previewEmpty': 'Todavía no hay nada que mostrar.',
  'compose.hint':
    'Deja una línea en blanco entre párrafos. Usa # para títulos, **negrita**, _cursiva_, > para citas y [texto](https://example.com) para enlaces.',
  'compose.language': 'Idioma de esta publicación',
  'compose.charCount': {
    one: '{count} carácter',
    many: '{count} de caracteres',
    other: '{count} caracteres',
  },
  'compose.charMax': 'máximo {max}',
  'compose.tooLong': 'Las publicaciones pueden tener hasta {max} caracteres, unas 100 páginas.',
  'compose.titleTooLong': 'Los títulos pueden tener hasta {max} caracteres.',
  'compose.draftSaved': 'Borrador guardado en este dispositivo',
  'compose.draftNotSaved': 'Borrador sin guardar todavía',
  'compose.publish': 'Publicar',
  'compose.publishing': 'Publicando…',
  'compose.confirm':
    '¿Publicar ahora? Cualquier persona con el enlace podrá leerla. Puedes borrarla más tarde.',
  'compose.unlistedNote':
    'Tu publicación no aparecerá en ninguna lista: solo quien tenga el enlace podrá encontrarla.',

  'posts.title': 'Mis publicaciones',
  'posts.onlyYou': 'Solo tú puedes ver esta lista.',
  'posts.count': {
    one: '{count} publicación',
    many: '{count} de publicaciones',
    other: '{count} publicaciones',
  },
  'posts.empty': 'Todavía no has publicado nada.',
  'posts.writeFirst': 'Escribe tu primera publicación',
  'posts.publishedOn': 'Publicada el {date}',
  'posts.open': 'Abrir',
  'posts.delete': 'Borrar',
  'posts.deleteConfirm': '¿Borrar «{title}»? No se puede deshacer.',
  'posts.deleting': 'Borrando…',
  'posts.deleted': 'Publicación borrada.',
  'posts.download': 'Descargar todas las publicaciones (.zip)',
  'posts.downloading': 'Preparando la descarga…',
  'posts.downloadingPart': 'Preparando la parte {part} de {parts}…',
  'posts.accountTitle': 'Tu cuenta',
  'posts.deleteAccount': 'Borrar mi cuenta',
  'posts.deleteAccountConfirm': {
    one: '¿Borrar tu cuenta y tu única publicación? No se puede deshacer.',
    many: '¿Borrar tu cuenta y tus {count} de publicaciones? No se puede deshacer.',
    other: '¿Borrar tu cuenta y tus {count} publicaciones? No se puede deshacer.',
  },
  'posts.accountDeleted': 'Se borraron tu cuenta y tus publicaciones.',

  'export.empty': 'Todavía no tienes publicaciones.',
  'posts.deletingAccount': 'Borrando tu cuenta. Puede tardar hasta un minuto…',
  'post.untitled': 'Publicación de @{handle}',
  'post.yours': 'Esta publicación es tuya. Solo tú ves estos botones.',
  'post.delete': 'Borrar',
  'post.shareX': 'Compartir en X',
  'post.shareBluesky': 'Compartir en Bluesky',
  'post.writtenOn': 'Escrito en {siteName}',

  'notFound.title': 'Página no encontrada',
  'notFound.body': 'Puede que la publicación se haya borrado o que el enlace esté incompleto.',

  'about.title': 'Acerca de {siteName}',
  'about.whatTitle': '¿Qué es?',
  'about.what':
    '{siteName} es un servicio gratuito y de código abierto para publicar textos largos y compartir el enlace. Nació en 2020 para escribir más de lo que permite una publicación en X, sin anuncios ni rastreadores.',
  'about.howTitle': '¿Cómo funciona?',
  'about.how':
    'Al publicar, tu texto se convierte una sola vez en una pequeña página web estática. Los lectores la reciben directamente de una red de distribución de contenido, así que carga rápido y servirla casi no cuesta nada. No se ejecuta ningún código cuando alguien lee tu publicación.',
  'about.principlesTitle': 'Principios',
  'about.principleNoAds': 'Sin anuncios, sin rastreadores, sin analíticas, sin cookies.',
  'about.principleUnlisted':
    'Las publicaciones no se listan: no hay feed, ni buscador, ni perfiles públicos.',
  'about.principleSmall': 'Cada página es una sola petición, normalmente de menos de 10 kB.',
  'about.principleOpen': 'El código es abierto, con licencia MIT.',
  'about.affiliation': '{siteName} no está afiliado a X ni a Bluesky.',

  'privacy.title': 'Privacidad',
  'privacy.updated': 'Última actualización: noviembre de 2026',
  'privacy.intro': 'En resumen: recogemos lo mínimo posible y nunca vendemos nada.',
  'privacy.noCookies': 'No usamos cookies.',
  'privacy.noTrackers':
    'No usamos rastreadores, analíticas, anuncios ni ningún otro servicio de terceros en nuestras páginas.',
  'privacy.unlisted':
    'Cualquier persona con el enlace puede leer una publicación, pero no las listamos, indexamos ni recomendamos, y pedimos a los buscadores que no las indexen.',
  'privacy.storedTitle': 'Qué guardamos',
  'privacy.storedPosts':
    'Tus publicaciones: el título, el texto que escribiste, el idioma y la fecha. Guardamos el texto original para poder regenerar las páginas y para que puedas descargarlo todo.',
  'privacy.storedLocal':
    'Si creas una cuenta de {siteName}: tu usuario y un hash con sal de tu contraseña. Nunca guardamos la contraseña en sí.',
  'privacy.storedX':
    'Si inicias sesión con X: tu identificador y tu usuario de X. Los leemos una vez al iniciar sesión y no guardamos ningún token de acceso de X, así que no podemos leer ni publicar nada en X por ti.',
  'privacy.storedSession':
    'Una sesión, guardada en el almacenamiento de tu navegador (no es una cookie) y en nuestros servidores, que caduca a los 30 días o cuando cierras sesión.',
  'privacy.logs':
    'Nuestros servidores guardan registros técnicos durante un máximo de 30 días (tipo de petición, estado, tiempo) para mantener el servicio. No incluyen el contenido de tus publicaciones ni tu contraseña.',
  'privacy.controlTitle': 'Tú decides',
  'privacy.control':
    'Puedes borrar cualquier publicación cuando quieras, descargar todas tus publicaciones en un archivo zip y borrar tu cuenta con todo su contenido desde la página Mis publicaciones.',
  'privacy.backups':
    'Al borrar una publicación, desaparece del sitio en unos minutos, mientras se vacían las cachés. Las copias de seguridad conservan las publicaciones y cuentas borradas hasta 35 días y después se eliminan.',
  'privacy.contact': '¿Dudas? Abre un issue en la página del proyecto.',

  'terms.title': 'Términos',
  'terms.age': 'Debes tener al menos 13 años para usar {siteName}.',
  'terms.content':
    'Eres responsable de lo que publicas, incluido cumplir las leyes que te correspondan.',
  'terms.remove': 'Podemos retirar contenido o cuentas que incumplan estos términos o la ley.',
  'terms.x': 'Si inicias sesión con X, también debes seguir las reglas de X.',
  'terms.asIs':
    'El servicio se ofrece tal cual, sin ninguna garantía y sin garantías de disponibilidad.',
  'terms.changes': 'Estos términos pueden cambiar. La versión vigente siempre está en esta página.',
  'terms.license': 'El software es de código abierto, con licencia MIT.',

  'errors.bad_request': 'Algo no salió bien en la petición. Inténtalo de nuevo.',
  'errors.unauthorized': 'Vuelve a iniciar sesión, por favor.',
  'errors.not_found': 'No se encontró. Puede que se haya borrado.',
  'errors.invalid_handle':
    'Los usuarios tienen de 3 a 30 caracteres: letras minúsculas, números y guiones bajos.',
  'errors.invalid_password': 'La contraseña debe tener al menos 8 caracteres.',
  'errors.handle_taken': 'Ese usuario ya existe. Elige otro, por favor.',
  'errors.invalid_credentials': 'El usuario y la contraseña no coinciden.',
  'errors.signups_closed': 'Ahora mismo no se pueden crear cuentas nuevas en este sitio.',
  'errors.rate_limited': 'Demasiados intentos. Espera unos minutos y vuelve a intentarlo.',
  'errors.title_too_long': 'El título es demasiado largo.',
  'errors.markdown_empty': 'Escribe algo antes de publicar.',
  'errors.markdown_too_long': 'La publicación es demasiado larga.',
  'errors.invalid_lang': 'Elige un idioma para la publicación.',
  'errors.x_disabled': 'El inicio de sesión con X no está disponible en este sitio.',
  'errors.x_failed': 'No pudimos terminar el inicio de sesión con X. Inténtalo de nuevo.',
  'errors.payload_too_large': 'La publicación es demasiado grande para enviarla.',
  'errors.internal': 'Algo falló por nuestra parte. Inténtalo de nuevo.',
  'errors.account_deleting': 'Esta cuenta se está borrando.',
  'errors.forbidden': 'Esta petición no está permitida.',
  'errors.busy': 'Ha tardado demasiado. Inténtalo de nuevo en un momento.',
  'errors.network': 'No pudimos conectar con el servidor. Revisa tu conexión e inténtalo de nuevo.',
};
