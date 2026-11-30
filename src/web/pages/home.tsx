import { formatDate } from '../../shared/i18n';
import { SOURCE_URL } from '../components/layout';
import { Rich } from '../components/rich';
import { useApp } from '../lib/context';
import { useDocumentTitle } from '../lib/hooks';

// Rico's 2020 post that explains how Long Tweet works. It lives on
// longtweet.io, so self-hosted copies link to it there.
export const SAMPLE_POST_URL = 'https://longtweet.io/3hiz8afxa';
const SELF_HOSTING_URL = `${SOURCE_URL}#run-your-own-on-aws-in-one-command`;

export function Home() {
  const { t, locale, siteName, session, config } = useApp();
  useDocumentTitle(null);
  const host = typeof location === 'undefined' ? 'longtweet.io' : location.host;
  const today = formatDate(locale, new Date());
  const withX = config?.signIn.x ?? false;

  const principles = [
    ['home.freeTitle', 'home.freeText'],
    ['home.privateTitle', 'home.privateText'],
    ['home.unlistedTitle', 'home.unlistedText'],
    ['home.fastTitle', 'home.fastText'],
    ['home.keepTitle', 'home.keepText'],
    ['home.openTitle', 'home.openText'],
  ] as const;

  return (
    <>
      <h1 class="display">{t('home.title')}</h1>
      <p class="lede">{t('home.lede', { siteName })}</p>
      <div class="actions actions--stack">
        <a class="btn btn--primary btn--lg" href={session ? '/compose' : '/sign-in'}>
          {t('home.start')}
        </a>
        <a class="btn btn--secondary btn--lg" href={SAMPLE_POST_URL}>
          {t('home.sample')}
        </a>
      </div>
      <p class="fine home__since">{t('home.since')}</p>

      <figure class="specimen">
        <div class="specimen__sheet">
          <span class="specimen__url">{host}/8hq2mzp1d</span>
          <p class="specimen__title">{t('home.specimenTitle')}</p>
          <p class="by">{t('post.byX', { handle: '@ricokahler', date: today })}</p>
          <p class="specimen__text">{t('home.specimenText1')}</p>
          <p class="specimen__text">{t('home.specimenText2')}</p>
        </div>
        <figcaption>{t('home.specimenCaption')}</figcaption>
      </figure>

      <h2 class="heading">{t('home.getTitle')}</h2>
      <dl class="principles">
        {principles.map(([title, text]) => (
          <div key={title}>
            <dt>{t(title)}</dt>
            <dd>{t(text, { siteName })}</dd>
          </div>
        ))}
      </dl>

      <h2 class="heading">{t('home.howTitle')}</h2>
      <ol class="steps">
        <li>
          <strong>{t('home.step1Title')}</strong>
          <span>{t(withX ? 'home.step1TextX' : 'home.step1TextLocal', { siteName })}</span>
        </li>
        <li>
          <strong>{t('home.step2Title')}</strong>
          <span>{t('home.step2Text')}</span>
        </li>
        <li>
          <strong>{t('home.step3Title')}</strong>
          <span>
            <Rich
              text={t('home.step3Text')}
              parts={{ link: <span class="mono">{host}/3hiz8afxa</span> }}
            />
          </span>
        </li>
      </ol>

      <h2 class="heading">{t('home.ownTitle')}</h2>
      <p class="copy">{t('home.ownText', { siteName })}</p>
      <div class="actions actions--stack">
        <a class="btn btn--secondary" href={SELF_HOSTING_URL} rel="noopener">
          {t('home.ownLink')}
        </a>
      </div>
    </>
  );
}
