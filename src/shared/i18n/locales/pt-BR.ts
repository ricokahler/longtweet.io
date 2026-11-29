import type { Catalog } from '../index';

// Portuguese (Brazil). Draft translation, needs review by a native speaker.

export const ptBR: Catalog = {
  'nav.skip': 'Pular para o conteúdo',
  'nav.home': 'Início',
  'nav.compose': 'Nova publicação',
  'nav.posts': 'Minhas publicações',
  'nav.signIn': 'Entrar',
  'nav.signOut': 'Sair',
  'nav.main': 'Principal',
  'footer.about': 'Sobre',
  'footer.privacy': 'Privacidade',
  'footer.terms': 'Termos',
  'footer.source': 'Código-fonte',
  'footer.language': 'Idioma',
  'footer.tagline': 'Grátis, sem anúncios, sem rastreadores, código aberto.',
  'common.loading': 'Carregando…',
  'common.untitled': 'Sem título',
  'common.backHome': 'Voltar para o início',

  'home.title': 'Escreva longo. Compartilhe o link.',
  'home.lead':
    '{siteName} é um lugar gratuito para publicar textos longos demais para o X ou o Bluesky. Escreva aqui, publique e compartilhe o link onde quiser.',
  'home.pointFree': 'Grátis, sem anúncios, sem rastreadores e sem cookies.',
  'home.pointFast':
    'Cada publicação é uma única página pequena que carrega rápido, mesmo em conexões lentas.',
  'home.pointUnlisted':
    'As publicações não aparecem em nenhuma lista. Só quem tem o link consegue ler.',
  'home.pointOpen': 'Código aberto com licença MIT. Você pode rodar a sua própria instância.',
  'home.ctaSignIn': 'Entre para escrever',
  'home.ctaCompose': 'Escrever uma publicação',
  'home.signedInAs': 'Você entrou como @{handle}.',

  'signIn.title': 'Entrar',
  'signIn.withX': 'Entrar com o X',
  'signIn.xNote':
    'Você vai confirmar no X. Só lemos o seu nome de usuário do X e nunca publicamos nada por você.',
  'signIn.or': 'ou',
  'signIn.localTitle': 'Use uma conta do {siteName}',
  'signIn.tabSignIn': 'Entrar',
  'signIn.tabSignUp': 'Criar conta',
  'signIn.handle': 'Nome de usuário',
  'signIn.handleHint': 'De 3 a 30 caracteres: letras minúsculas, números e sublinhados.',
  'signIn.password': 'Senha',
  'signIn.passwordHint': 'Pelo menos 8 caracteres.',
  'signIn.submitSignIn': 'Entrar',
  'signIn.submitSignUp': 'Criar conta',
  'signIn.working': 'Só um momento…',
  'signIn.signupsClosed': 'No momento, não é possível criar contas novas neste site.',
  'signIn.noMethods': 'No momento, não é possível entrar neste site.',

  'callback.working': 'Concluindo a entrada com o X…',
  'callback.denied': 'A entrada com o X foi cancelada.',
  'callback.failed': 'Não conseguimos concluir a entrada com o X. Tente de novo.',
  'callback.retry': 'Voltar para a entrada',

  'compose.title': 'Nova publicação',
  'compose.writingAs': 'Escrevendo como @{handle}',
  'compose.titleLabel': 'Título',
  'compose.titlePlaceholder': 'Título (opcional)',
  'compose.bodyLabel': 'Sua publicação',
  'compose.bodyPlaceholder': 'Escreva aqui. Dá para usar Markdown.',
  'compose.tabs': 'Modo do editor',
  'compose.tabWrite': 'Escrever',
  'compose.tabPreview': 'Pré-visualizar',
  'compose.previewEmpty': 'Ainda não há nada para mostrar.',
  'compose.hint':
    'Deixe uma linha em branco entre os parágrafos. Use # para títulos, **negrito**, _itálico_, > para citações e [texto](https://example.com) para links.',
  'compose.language': 'Idioma desta publicação',
  'compose.charCount': {
    zero: '{count} caracteres',
    one: '{count} caractere',
    many: '{count} de caracteres',
    other: '{count} caracteres',
  },
  'compose.charMax': 'máximo de {max}',
  'compose.tooLong': 'As publicações podem ter até {max} caracteres, cerca de 100 páginas.',
  'compose.titleTooLong': 'Os títulos podem ter até {max} caracteres.',
  'compose.draftSaved': 'Rascunho salvo neste dispositivo',
  'compose.draftNotSaved': 'Rascunho ainda não salvo',
  'compose.publish': 'Publicar',
  'compose.publishing': 'Publicando…',
  'compose.confirm':
    'Publicar agora? Qualquer pessoa com o link poderá ler. Você pode apagar depois.',
  'compose.unlistedNote':
    'Sua publicação não vai aparecer em nenhuma lista: só quem tiver o link vai encontrá-la.',

  'posts.title': 'Minhas publicações',
  'posts.onlyYou': 'Só você vê esta lista.',
  'posts.count': {
    zero: 'Nenhuma publicação',
    one: '{count} publicação',
    many: '{count} de publicações',
    other: '{count} publicações',
  },
  'posts.empty': 'Você ainda não publicou nada.',
  'posts.writeFirst': 'Escreva sua primeira publicação',
  'posts.publishedOn': 'Publicada em {date}',
  'posts.open': 'Abrir',
  'posts.delete': 'Apagar',
  'posts.deleteConfirm': 'Apagar "{title}"? Não dá para desfazer.',
  'posts.deleting': 'Apagando…',
  'posts.deleted': 'Publicação apagada.',
  'posts.download': 'Baixar todas as publicações (.zip)',
  'posts.downloading': 'Preparando o download…',
  'posts.downloadingPart': 'Preparando a parte {part} de {parts}…',
  'posts.accountTitle': 'Sua conta',
  'posts.deleteAccount': 'Apagar minha conta',
  'posts.deleteAccountConfirm': {
    zero: 'Apagar sua conta? Não dá para desfazer.',
    one: 'Apagar sua conta e a sua publicação? Não dá para desfazer.',
    many: 'Apagar sua conta e todas as suas {count} de publicações? Não dá para desfazer.',
    other: 'Apagar sua conta e todas as suas {count} publicações? Não dá para desfazer.',
  },
  'posts.accountDeleted': 'Sua conta e suas publicações foram apagadas.',

  'export.empty': 'Você ainda não tem publicações.',
  'posts.deletingAccount': 'Apagando sua conta. Isso pode levar até um minuto…',
  'post.untitled': 'Publicação de @{handle}',
  'post.yours': 'Esta publicação é sua. Só você vê estes botões.',
  'post.delete': 'Apagar',
  'post.shareX': 'Compartilhar no X',
  'post.shareBluesky': 'Compartilhar no Bluesky',
  'post.writtenOn': 'Escrito no {siteName}',

  'notFound.title': 'Página não encontrada',
  'notFound.body': 'Talvez a publicação tenha sido apagada ou o link esteja incompleto.',

  'about.title': 'Sobre o {siteName}',
  'about.whatTitle': 'O que é?',
  'about.what':
    '{siteName} é um serviço gratuito e de código aberto para publicar textos longos e compartilhar o link. Ele nasceu em 2020 para escrever mais do que uma publicação no X permite, sem anúncios nem rastreadores.',
  'about.howTitle': 'Como funciona?',
  'about.how':
    'Quando você publica, seu texto vira uma pequena página web estática, uma única vez. Os leitores recebem essa página direto de uma rede de distribuição de conteúdo, então ela carrega rápido e quase não custa nada para servir. Nenhum código roda quando alguém lê a sua publicação.',
  'about.principlesTitle': 'Princípios',
  'about.principleNoAds': 'Sem anúncios, sem rastreadores, sem análises, sem cookies.',
  'about.principleUnlisted':
    'As publicações não são listadas: não há feed, busca nem perfis públicos.',
  'about.principleSmall': 'Cada página é uma única requisição, geralmente com menos de 10 kB.',
  'about.principleOpen': 'O código é aberto, com licença MIT.',
  'about.affiliation': 'O {siteName} não tem nenhuma relação com o X nem com o Bluesky.',

  'privacy.title': 'Privacidade',
  'privacy.updated': 'Última atualização: novembro de 2026',
  'privacy.intro': 'Resumindo: coletamos o mínimo possível e nunca vendemos nada.',
  'privacy.noCookies': 'Não usamos cookies.',
  'privacy.noTrackers':
    'Não usamos rastreadores, ferramentas de análise, anúncios nem nenhum outro serviço de terceiros nas nossas páginas.',
  'privacy.unlisted':
    'Qualquer pessoa com o link pode ler uma publicação, mas não listamos, indexamos nem recomendamos publicações, e pedimos aos buscadores que não as indexem.',
  'privacy.storedTitle': 'O que guardamos',
  'privacy.storedPosts':
    'Suas publicações: o título, o texto que você escreveu, o idioma e a data. Guardamos o texto original para poder reconstruir as páginas e para você poder baixar tudo.',
  'privacy.storedLocal':
    'Se você criar uma conta do {siteName}: seu nome de usuário e um hash com sal da sua senha. Nunca guardamos a senha em si.',
  'privacy.storedX':
    'Se você entrar com o X: seu identificador e seu nome de usuário do X. Lemos essas informações uma vez ao entrar e não guardamos nenhum token de acesso do X, então não conseguimos ler nem publicar nada no X por você.',
  'privacy.storedSession':
    'Uma sessão de acesso, guardada no armazenamento do seu navegador (não é um cookie) e nos nossos servidores, que expira depois de 30 dias ou quando você sai.',
  'privacy.logs':
    'Nossos servidores guardam registros técnicos por até 30 dias (tipo de requisição, status, tempo) para manter o serviço funcionando. Eles não incluem o conteúdo das suas publicações nem a sua senha.',
  'privacy.controlTitle': 'Você no controle',
  'privacy.control':
    'Você pode apagar qualquer publicação quando quiser, baixar todas as suas publicações em um arquivo zip e apagar sua conta com tudo o que ela tem na página Minhas publicações.',
  'privacy.backups':
    'Uma publicação apagada sai do site em poucos minutos, enquanto os caches são limpos. Os backups guardam publicações e contas apagadas por até 35 dias e depois as removem.',
  'privacy.contact': 'Dúvidas? Abra uma issue na página do projeto.',

  'terms.title': 'Termos',
  'terms.age': 'Você precisa ter pelo menos 13 anos para usar o {siteName}.',
  'terms.content':
    'Você é responsável pelo que publica, inclusive por seguir as leis que se aplicam a você.',
  'terms.remove': 'Podemos remover conteúdos ou contas que violem estes termos ou a lei.',
  'terms.x': 'Se você entrar com o X, também precisa seguir as regras do X.',
  'terms.asIs':
    'O serviço é oferecido como está, sem nenhuma garantia e sem garantia de disponibilidade.',
  'terms.changes': 'Estes termos podem mudar. A versão atual está sempre nesta página.',
  'terms.license': 'O software é de código aberto, com licença MIT.',

  'errors.bad_request': 'Algo deu errado na requisição. Tente de novo.',
  'errors.unauthorized': 'Entre de novo, por favor.',
  'errors.not_found': 'Não encontramos. Talvez tenha sido apagado.',
  'errors.invalid_handle':
    'Os nomes de usuário têm de 3 a 30 caracteres: letras minúsculas, números e sublinhados.',
  'errors.invalid_password': 'A senha precisa ter pelo menos 8 caracteres.',
  'errors.handle_taken': 'Esse nome de usuário já está em uso. Escolha outro, por favor.',
  'errors.invalid_credentials': 'O nome de usuário e a senha não conferem.',
  'errors.signups_closed': 'No momento, não é possível criar contas novas neste site.',
  'errors.rate_limited': 'Muitas tentativas. Espere alguns minutos e tente de novo.',
  'errors.title_too_long': 'O título está longo demais.',
  'errors.markdown_empty': 'Escreva algo antes de publicar.',
  'errors.markdown_too_long': 'A publicação está longa demais.',
  'errors.invalid_lang': 'Escolha um idioma para a publicação.',
  'errors.x_disabled': 'A entrada com o X não está disponível neste site.',
  'errors.x_failed': 'Não conseguimos concluir a entrada com o X. Tente de novo.',
  'errors.payload_too_large': 'A publicação é grande demais para enviar.',
  'errors.internal': 'Algo deu errado do nosso lado. Tente de novo.',
  'errors.account_deleting': 'Esta conta está sendo apagada.',
  'errors.forbidden': 'Esta requisição não é permitida.',
  'errors.busy': 'Isso demorou demais. Tente de novo daqui a pouco.',
  'errors.network': 'Não conseguimos falar com o servidor. Confira sua conexão e tente de novo.',
};
