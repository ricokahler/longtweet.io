import type { Message } from '../types';

// English is the source catalog. Every other locale must have every key,
// the same {placeholders} and no empty strings (see i18n.test.ts).
// Plural messages are objects keyed by Intl.PluralRules categories.
//
// House style (design/DESIGN.md, "Copy"): plain and short, no em dashes, no
// "please", "sorry" or "oops", the network is X, posts are unlisted, and no
// counts of users or posts anywhere.

export const en = {
  // Shell
  'nav.skip': 'Skip to content',
  'nav.account': 'Account',
  'nav.signIn': 'Sign in',
  'nav.write': 'Write',
  'nav.myPosts': 'My posts:',
  'nav.language': 'Language',
  'nav.site': 'Site',
  'footer.myPosts': 'My posts',
  'footer.about': 'About',
  'footer.privacy': 'Privacy',
  'footer.terms': 'Terms',
  'footer.source': 'Source code',
  'footer.colophon':
    '{siteName} is free and open source, with no ads, no cookies and no trackers. Made by {author}.',
  'common.loading': 'Loading…',
  'common.close': 'Close',
  'common.tryAgain': 'Try again',

  // Home
  'home.docTitle': 'Write long, share the link',
  'home.title': 'Write long. Share the link.',
  'home.lede':
    '{siteName} turns a long thought into a small, fast page with a short link you can share on X, Bluesky or anywhere else. It is free, with no ads, no cookies and no trackers.',
  'home.start': 'Start writing',
  'home.sample': 'Read a sample post',
  'home.since': 'Free since 2020. No ads, no cookies, no trackers.',
  'home.specimenTitle': 'Some things take more than 280 characters',
  'home.specimenText1':
    'An apology. A thank you. A long answer to a short question. Some things do not fit in a post, and a thread chops them into pieces.',
  'home.specimenText2':
    'So write it once, in full, on a page that is nothing but your words. No sidebar, no pop-ups, no banner asking about cookies. Then share the link and get on with your day.',
  'home.specimenCaption': 'A post is one quiet page. One request, a few kilobytes, nothing else.',
  'home.getTitle': 'What you get',
  'home.freeTitle': 'Free, and staying free',
  'home.freeText':
    'No plans, no upsells, no ads. It costs very little to run, so there is nothing to sell you.',
  'home.privateTitle': 'No cookies, no trackers',
  'home.privateText':
    'No analytics and no cookie banner. A post page makes one request and then it is done.',
  'home.unlistedTitle': 'Unlisted, always',
  'home.unlistedText':
    'There are no feeds, profiles or search here. Only people with the link can read a post.',
  'home.fastTitle': 'Small and fast',
  'home.fastText':
    'Each post is one static page under 10 kB. It opens right away, even on a slow connection.',
  'home.keepTitle': 'Yours to keep',
  'home.keepText':
    'Download all of your posts as Markdown whenever you like. Delete any of them at any time.',
  'home.openTitle': 'Open source',
  'home.openText': 'MIT licensed. Read the code, suggest a fix, or run your own copy.',
  'home.howTitle': 'How it works',
  'home.step1Title': 'Sign in',
  'home.step1TextX': 'Use your X account. {siteName} never posts for you.',
  'home.step1TextLocal': 'Create an account on this site. It takes a username and a password.',
  'home.step2Title': 'Write',
  'home.step2Text': 'Plain text or Markdown, with a live preview. Your draft saves as you type.',
  'home.step3Title': 'Publish and share',
  'home.step3Text':
    'You get a short link like {link}. Share it on X, Bluesky or anywhere you like.',
  'home.ownTitle': 'Run your own',
  'home.ownText':
    '{siteName} is open source and made to be easy to host yourself, with local accounts so you do not need X at all.',
  'home.ownLink': 'Read the self-hosting guide',

  // Sign in
  'signIn.title': 'Sign in',
  'signIn.intro': 'Sign in to write a post or to manage the ones you have published.',
  'signIn.withX': 'Continue with X',
  'signIn.xNote': '{siteName} never posts for you. You decide what to share and when.',
  'signIn.or': 'or',
  'signIn.localTitle': 'Use a local account',
  'signIn.createTitle': 'Create a local account',
  'signIn.username': 'Username',
  'signIn.usernameHint': '3 to 30 characters: lowercase letters, numbers and underscores.',
  'signIn.password': 'Password',
  'signIn.newPassword': 'Choose a password',
  'signIn.passwordHint': 'At least 8 characters. A short sentence works well.',
  'signIn.submit': 'Sign in',
  'signIn.create': 'Create account',
  'signIn.signingIn': 'Signing in…',
  'signIn.creating': 'Creating account…',
  'signIn.newHere': 'New here? {link}',
  'signIn.createLink': 'Create a local account',
  'signIn.haveAccount': 'Already have an account? {link}',
  'signIn.signInLink': 'Sign in',
  'signIn.localNote':
    'Local accounts live only on this copy of {siteName}. They are for self-hosted sites and previews.',
  'signIn.signupsClosed': 'New accounts are closed on this site right now.',
  'signIn.noMethods': 'Sign in is not available on this site right now.',
  'signIn.failedTitle': 'We could not sign you in',

  // X callback
  'callback.working': 'Finishing sign in with X…',
  'callback.failedTitle': 'Sign in with X did not finish',
  'callback.denied': 'You canceled on X, so nothing changed.',
  'callback.failed': 'We could not finish signing in with X. Check your connection and try again.',
  'callback.retry': 'Back to sign in',

  // Compose
  'compose.title': 'New post',
  'compose.tabs': 'Editor view',
  'compose.tabWrite': 'Write',
  'compose.tabPreview': 'Preview',
  'compose.titleLabel': 'Title (optional)',
  'compose.bodyLabel': 'Post',
  'compose.bodyPlaceholder': 'Write your post…',
  'compose.previewEmpty': 'Nothing to preview yet. Write something on the Write tab first.',
  'compose.charCount': { one: '{count} character', other: '{count} characters' },
  'compose.charOver': '{count} of {max} characters',
  'compose.saving': 'Saving…',
  'compose.draftSaved': 'Draft saved on this device',
  'compose.draftFailed': 'Draft not saved. Copy your text somewhere safe.',
  'compose.help': 'Formatting help',
  'compose.helpType': 'What to type',
  'compose.helpGet': 'What you get',
  'compose.helpBlankLine': 'A blank line',
  'compose.helpParagraph': 'starts a new paragraph',
  'compose.helpEmphasis': '{bold} and {italic}',
  'compose.helpBold': 'bold',
  'compose.helpItalic': 'italic',
  'compose.helpHeadingWord': 'Heading',
  'compose.helpHeading': 'a section heading',
  'compose.helpQuoteWord': 'Quote',
  'compose.helpQuote': 'a quotation',
  'compose.helpItemWord': 'Item',
  'compose.helpItem': 'a list item',
  'compose.helpLinkWord': 'text',
  'compose.helpLink': 'a link',
  'compose.helpCodeWord': 'code',
  'compose.helpCode': 'inline code',
  'compose.helpBreak': 'a section break',
  'compose.language': 'Post language',
  'compose.publish': 'Publish',
  'compose.publishing': 'Publishing…',
  'compose.note':
    'Publishing gives you an unlisted link. Nothing goes to X until you share it yourself.',
  'compose.confirmTitle': 'Publish this post?',
  'compose.confirmText':
    'Anyone with the link will be able to read it. It will not appear in any feed or search here, and you can delete it at any time.',
  'compose.confirmKeep': 'Keep writing',
  'compose.failedTitle': 'We could not publish your post',
  'compose.draftSafe': 'Your draft is safe on this device.',

  // My posts
  'posts.title': 'My posts',
  'posts.signedInX': 'Signed in as @{handle} on X.',
  'posts.signedInLocal': 'Signed in as {handle}.',
  'posts.unlisted': 'Every post here is unlisted: only people with the link can read it.',
  'posts.listLabel': 'Your posts, newest first',
  'posts.draftTitle': 'You have a draft',
  'posts.draftText': '“{title}”. Saved {when} on this device.',
  'posts.draftJustNow': '“{title}”. Saved a moment ago on this device.',
  'posts.keepWriting': 'Keep writing',
  'posts.discardDraft': 'Discard draft',
  'posts.emptyTitle': 'Nothing here yet',
  'posts.emptyText': 'When you publish a post, it shows up here with its link.',
  'posts.writeFirst': 'Write your first post',
  'posts.loadFailedTitle': 'We could not load your posts',
  'posts.accountTitle': 'Your account',
  'posts.downloadText':
    'Your posts are yours. Download them all as a .zip of Markdown files, one file per post.',
  'posts.download': 'Download my posts',
  'posts.downloading': 'Preparing your download…',
  'posts.downloadingPart': 'Preparing part {part}…',
  'posts.signOut': 'Sign out',
  'posts.signedOut': 'Signed out',
  'posts.deleteAccount': 'Delete my account',
  'posts.deleteAccountTitle': 'Delete your account?',
  'posts.deleteAccountText':
    'All of your posts are deleted and their links stop working for everyone. This cannot be undone. Anything you shared on X or Bluesky stays there.',
  'posts.deleteAccountKeep': 'Keep my account',
  'posts.deleteAccountConfirm': 'Delete account',
  'posts.deleting': 'Deleting…',
  'posts.deletingAccount': 'Deleting your account. This can take up to a minute…',
  'posts.deleteContinues': 'The account you chose to delete is still being deleted.',
  'posts.accountDeleted': 'Account deleted',

  // After deleting a post
  'deleted.title': 'Your post is deleted',
  'deleted.text':
    'The link no longer works. If you shared it on X or Bluesky, those posts are still there, so you may want to remove them too.',
  'deleted.write': 'Write a new post',
  'deleted.back': 'Back to my posts',

  // Post page (rendered once at publish time, in the post's language when
  // it is one of the interface languages, in English otherwise)
  'post.write': 'Write',
  'post.byX': 'By {handle} on X · {date}',
  'post.byLocal': 'By {handle} · {date}',
  'post.untitledX': 'Post by @{handle}',
  'post.untitledLocal': 'Post by {handle}',
  'post.shareX': 'Share on X',
  'post.shareBluesky': 'Share on Bluesky',
  'post.published': 'Published with {siteName}. Free, with no ads, no cookies and no trackers.',

  // Author controls on a post page (only the signed-in author sees them)
  'post.yoursTitle': 'This is your post',
  'post.yoursText':
    'Only you can see this box. The post is unlisted: only people with the link can read it.',
  'post.copyLink': 'Copy link',
  'post.linkCopied': 'Link copied',
  'post.delete': 'Delete',
  'post.deleteTitle': 'Delete this post?',
  'post.deleteText':
    'The link will stop working for everyone. This cannot be undone. Anything you shared on X or Bluesky stays there.',
  'post.deleteKeep': 'Keep the post',
  'post.deleteConfirm': 'Delete post',
  'post.deleting': 'Deleting…',

  // Not found
  'notFound.title': 'We could not find that page',
  'notFound.body':
    'The author may have deleted this post, or the link may have a typo. Posts are unlisted, so there is no list to look through.',
  'notFound.home': 'Go to the home page',

  // A page that failed to load
  'error.title': 'This page did not load',
  'error.text':
    'Anything you were writing is still saved on this device. Reload the page to try again.',
  'error.reload': 'Reload',

  // The README of an empty export
  'export.empty': 'You have no posts yet.',

  // About
  'about.title': 'About {siteName}',
  'about.intro':
    '{siteName} is a free place to publish a long post and share the link. No ads, no cookies, no trackers. Every post is unlisted: there are no feeds, profiles or search here, so only people with the link can read it. {siteName} is open source and is not affiliated with X.',
  'about.howTitle': 'How does it work?',
  'about.how':
    'When you publish, your post is turned into one small static web page, once. Readers get that page straight from a content delivery network, so it loads fast and costs almost nothing to serve. No code runs when someone reads your post.',
  'about.principlesTitle': 'Principles',
  'about.principleNoAds': 'No ads, no trackers, no analytics, no cookies.',
  'about.principleUnlisted': 'Posts are unlisted: no feed, no search, no public profiles.',
  'about.principleSmall': 'Each post page is a single request, usually under 10 kB.',
  'about.principleOpen': 'The code is open source under the MIT license.',
  'about.historyTitle': 'Where it came from',
  'about.history':
    '{siteName} started in 2020 as a way to write more than a post on X allows, without ads or trackers. It is not affiliated with X or Bluesky.',

  // Privacy
  'privacy.title': 'Privacy',
  'privacy.updated': 'Last updated: November 2026',
  'privacy.intro': 'The short version: we collect as little as we can, and we never sell anything.',
  'privacy.noCookies':
    'Readers and writers use the site without cookies. Private site administration uses a secure session cookie.',
  'privacy.noTrackers':
    'We do not use trackers, analytics, ads or any other third-party services on our pages.',
  'privacy.unlisted':
    'Posts are public to anyone who has the link, but they are unlisted: we do not list, index or recommend them, and we ask search engines not to index them.',
  'privacy.storedTitle': 'What we store',
  'privacy.storedPosts':
    'Your posts: the title, the text you wrote, the language and the date. We keep the original text so pages can be rebuilt and so you can download everything.',
  'privacy.storedLocal':
    'If you create a {siteName} account: your username and a salted hash of your password. We never store the password itself.',
  'privacy.storedX':
    'If you sign in with X: your X user id and handle. We read them once when you sign in and do not keep any X access token, so we cannot read or post anything on X for you.',
  'privacy.storedSession':
    'A sign-in session, kept in your browser storage (not a cookie) and on our servers, which expires after 30 days or when you sign out.',
  'privacy.storedDevice':
    'On your device only: your unpublished draft and the interface language you chose. They stay in your browser storage and never reach our servers.',
  'privacy.logs':
    'Our servers keep technical logs for up to 30 days (request type, status, timing) to keep the service running. They do not include the contents of your posts or your password.',
  'privacy.controlTitle': 'Your control',
  'privacy.control':
    'You can delete any post at any time, download all your posts as a zip file, and delete your account with everything in it from the My posts page.',
  'privacy.backups':
    'Deleting a post takes it off the site within a few minutes, while caches clear. Backups keep deleted posts and accounts for up to 35 days, then they are gone.',
  'privacy.contact': 'Questions? Open an issue on the project page.',

  // Terms
  'terms.title': 'Terms',
  'terms.age': 'You must be at least 13 years old to use {siteName}.',
  'terms.content':
    'You are responsible for what you publish, including following the laws that apply to you.',
  'terms.remove': 'We may remove content or accounts that break these terms or the law.',
  'terms.x': 'If you sign in with X, you must also follow the rules of X.',
  'terms.asIs': 'The service is offered as is, without any warranty and without uptime guarantees.',
  'terms.changes': 'These terms may change. The current version is always on this page.',
  'terms.license': 'The software is open source under the MIT license.',

  // Errors from the API (keys match the API error codes)
  'errors.bad_request': 'Something in the request was not right. Try again.',
  'errors.unauthorized': 'Your session has ended. Sign in again to continue.',
  'errors.not_found': 'That could not be found. It may have been deleted.',
  'errors.invalid_handle':
    'Usernames are 3 to 30 characters: lowercase letters, numbers and underscores.',
  'errors.invalid_password': 'Passwords must be at least 8 characters.',
  'errors.handle_taken': 'That username is taken. Choose another one.',
  'errors.invalid_credentials': 'That username and password do not match. Try again.',
  'errors.signups_closed': 'New accounts are closed on this site right now.',
  'errors.rate_limited': 'Too many attempts. Wait a few minutes and try again.',
  'errors.title_too_long': 'The title is too long.',
  'errors.markdown_empty': 'Write something before publishing.',
  'errors.markdown_too_long': 'The post is too long.',
  'errors.invalid_lang': 'Choose a language for the post.',
  'errors.x_disabled': 'Sign in with X is not available on this site.',
  'errors.x_failed': 'We could not finish signing in with X. Try again.',
  'errors.payload_too_large': 'The post is too large to send.',
  'errors.internal': 'Something went wrong on our side. Try again in a moment.',
  'errors.account_deleting': 'This account is being deleted. Try again in a moment.',
  'errors.forbidden': 'This request is not allowed.',
  'errors.account_switched': 'Another account signed in, so this tab stopped.',
  'errors.maintenance': 'The site is being updated. Try again in a few minutes.',
  'errors.network': 'We could not reach the server. Check your connection and try again.',
} satisfies Record<string, Message>;
