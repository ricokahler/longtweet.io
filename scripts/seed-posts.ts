// Sample posts for `npm run seed` and the screenshots.
//
// The English post is Rico Kahler's own 2020 post that explains how Long
// Tweet works (https://longtweet.io/3hiz8afxa, also in legacy/blog.md). Two
// small edits for this repo's house style: em dashes became other
// punctuation, and its images, which lived on longtweet.io, are links.
// The Spanish, French and Portuguese posts were written for this repo.

export interface SamplePost {
  title: string;
  lang: string;
  uiLocale: 'en' | 'es' | 'fr' | 'pt-BR';
  markdown: string;
}

const ricoPost = `How do you make a highly scalable, highly performant blogging service for as little server cost as possible?

On-demand static site generation.

---

Recently on Twitter, [I've seen a lot of people use TwitLonger](https://twitter.com/search?q=tl.gd&src=typed_query). TwitLonger is a site separate from Twitter that lets users log in with their Twitter account and create longer, more traditional blog-style type of posts.

TwitLonger is a free-to-use service, however, it's littered with ads to pay for the server maintenance costs. TwitLonger is a self-funded project run by [one person](https://twitter.com/stuartgibson), so I mostly believe their claim that the ads are required to keep the site alive.

Oh also: TwitLonger is also [well over 10 years old](https://twitter.com/twitlonger/status/18896126622?s=20) (crazy)!

Given that, the question that comes in mind is: **Can we make a TwitLonger alternative that is ad-free in the year 2020?**

Short answer: yes! Via on-demand static site generation (SSG).

## The JAMstack

In case you've haven't been paying attention to recent trends in web development, many engineering teams have been adopting the "JAM stack" (short for javascript, APIs, and markup).

The name and the components of that "stack" aren't really important. In fact, I would say it's less of an actual stack and more of general architecture philosophy that exploits one thing:

How cheap and fast it is to serve static assets over a CDN.

With the JAMstack, you pre-render all your site's pages to static HTML during build time so that the resulting assets of your site are primarily static HTML pages. When content changes, the site is simply re-built.

The end result is extremely performant and scalable websites that cost near nothing to host.

## Taking the JAMstack further: On-demand SSG

For a user-generated blog site like TwitLonger, the JAMstack in this traditional sense won't work. There will be a point when re-building the whole site (even with an incremental approach) isn't feasible and another technique is needed.

So what do we do now?

Instead of re-rendering the whole site, we pre-render a single static HTML page on each new post. The resulting HTML page can then be saved in some storage bucket and served over CDN.

That's what on-demand SSG is: at the point in time when a user creates content, pre-render it.

If hooked up correctly, this approach does not require _any_ backend code in order for the page to be viewed and scales extremely well.

## The implementation: longtweet.io

You're looking at it.

You can login and [create a new post now](/).

When you create a new post, it calls an AWS lambda function. In that function is where this service takes your content, pre-renders it to a static HTML file, and saves it to an S3 bucket.

From there, S3 and CloudFront handle the rest. The site is set up to be hosted from this S3 bucket so after the file gets dropped in, it's live.

## Performance

It's excellent.

Viewing a post is highly optimized and virtually free. When any user from around the world views a page, it's readily available at network edges via CloudFront.

I maxed out what I could for free on [k6 cloud](https://k6.io/cloud) and longtweet was able to handle sub 10 millisecond response times at 50 requests per second for 5 minutes, all while still on the free tier in AWS.

![Load test result](https://longtweet.io/load-test-result.png)

## Taking performance further with minimalism

For both performance and cost reasons, longtweet serves a very small bundle.

Longtweet posts are almost entirely static content with just a tiny bit of javascript used to show author controls.

The CSS and JS are inlined into the post's HTML making this beautiful network tab:

![longtweet network tab](https://longtweet.io/longtweet-network-tab.png)

In 6.4kB in one request, the whole site is loaded (and we could push this minimalism further if we wanted to).

The minimalism makes a big difference for performance.

![lighthouse scores. longtweet vs twitlonger](https://longtweet.io/lighthouse-vs.jpg)

Pictured left are the [lighthouse](https://developers.google.com/web/tools/lighthouse) scores for longtweet and on the right are the lighthouse scores for TwitLonger (with ads).

The rest of the pages on longtweet are client-side rendered with [preact](https://preactjs.com/). The resulting bundle there is around 30kB.

## Drawbacks

So at this point, you might be asking the big question: how do you change the pages after they've already been pre-rendered?

Well the simple answer is just render them all again.

Doing migrations of a site like this would require all of the users posts to be re-rendered. In order to make that possible, save the raw content to some DB explicitly for a migration.

---

Longtweet is also open-source. [Check out the source code here.](https://github.com/ricokahler/longtweet.io)

Feel free to suggest ideas and contribute in any way. Transparency and simplicity are at the heart of this app. There are no plans on monetizing this.
`;

const spanishPost = `Hace años que escribo hilos larguísimos y siempre me pasa lo mismo: a la tercera respuesta, la idea ya se ha perdido entre citas, reacciones y gente que llega tarde a la conversación.

Así que he decidido probar otra cosa. **Escribir todo de una vez**, en un solo texto, y compartir el enlace.

## Lo que gano

- Puedo ordenar las ideas antes de publicarlas, en lugar de improvisar tuit a tuit.
- Quien lee tiene el texto completo, de principio a fin, sin tener que reconstruirlo.
- Si me equivoco, lo reconozco en un solo sitio y no en veinte respuestas sueltas.

## Lo que pierdo

Un poco de inmediatez, supongo. Un hilo se siente vivo; un texto largo se siente terminado. Pero a veces eso es justo lo que quiero: decir algo con calma y dejarlo ahí.

> Escribir despacio también es una forma de escuchar.

Si has llegado hasta aquí, gracias por leer. Me encantaría saber si a ti también te pasa.
`;

const frenchPost = `Je reviens de trois jours à Lisbonne et j'ai voulu tout noter avant d'oublier les détails.

## Jour 1 : Alfama

On a marché sans plan, du Largo do Chafariz de Dentro jusqu'au belvédère de Santa Luzia. Les ruelles montent, descendent, tournent sur elles-mêmes. On se perd, et c'est très bien comme ça.

## Jour 2 : Belém

Le matin, file d'attente pour les pastéis de nata. Verdict : ça vaut largement les vingt minutes. L'après-midi, promenade le long du Tage jusqu'à la tour.

## Jour 3 : la pluie

Il a plu toute la journée. On a passé l'après-midi dans une librairie de la Baixa, puis dans un petit restaurant où le patron nous a expliqué, avec beaucoup de gestes, comment préparer la morue.

### Ce que je retiens

1. Prendre de bonnes chaussures : les pavés sont glissants.
2. Le tram 28 est joli, mais il est souvent plein. Marcher, c'est mieux.
3. Garder une journée sans programme.

À bientôt, Lisbonne.
`;

const portuguesePost = `Toda vez que alguém prova o pão de queijo aqui de casa, me pede a receita. Então resolvi escrever tudo de uma vez, do jeito que a minha avó me ensinou.

## Ingredientes

- 500 g de polvilho azedo
- 1 xícara de leite
- 1/2 xícara de óleo
- 1 colher de chá de sal
- 2 ovos
- 200 g de queijo meia cura ralado

## Modo de preparo

1. Ferva o leite com o óleo e o sal.
2. Despeje sobre o polvilho e misture bem até esfriar um pouco.
3. Acrescente os ovos, um de cada vez, e depois o queijo.
4. Faça bolinhas com as mãos untadas de óleo.
5. Asse em forno preaquecido a 180 °C por uns 25 minutos, até dourar.

> O segredo, segundo a minha avó, é ter paciência na hora de sovar.

Se você fizer, me conta como ficou!
`;

export const SAMPLE_POSTS: SamplePost[] = [
  {
    title: 'longtweet.io: a use case for on-demand static site generation',
    lang: 'en',
    uiLocale: 'en',
    markdown: ricoPost,
  },
  { title: 'Por qué dejé de escribir hilos', lang: 'es', uiLocale: 'es', markdown: spanishPost },
  { title: 'Trois jours à Lisbonne', lang: 'fr', uiLocale: 'fr', markdown: frenchPost },
  {
    title: 'O pão de queijo da minha avó',
    lang: 'pt-BR',
    uiLocale: 'pt-BR',
    markdown: portuguesePost,
  },
];
