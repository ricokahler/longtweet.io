import type { Message } from '../types';

// English is the source catalog. Every other locale must have every key,
// the same {placeholders} and no empty strings (see i18n.test.ts).
// Plural messages are objects keyed by Intl.PluralRules categories.

export const en = {
  // Shell
  'nav.skip': 'Skip to content',
  'nav.home': 'Home',
  'nav.compose': 'New post',
  'nav.posts': 'My posts',
  'nav.signIn': 'Sign in',
  'nav.signOut': 'Sign out',
  'nav.main': 'Main',
  'footer.about': 'About',
  'footer.privacy': 'Privacy',
  'footer.terms': 'Terms',
  'footer.source': 'Source code',
  'footer.language': 'Language',
  'footer.tagline': 'Free, no ads, no trackers, open source.',
  'common.loading': 'Loading…',
  'common.untitled': 'Untitled',
  'common.backHome': 'Back to the home page',

  // Home
  'home.title': 'Write long. Share the link.',
  'home.lead':
    '{siteName} is a free place to publish posts that are too long for X or Bluesky. Write here, publish, and share the link anywhere.',
  'home.pointFree': 'Free, with no ads, no trackers and no cookies.',
  'home.pointFast': 'Every post is one small page that loads fast, even on a slow connection.',
  'home.pointUnlisted': 'Posts are unlisted. Only people with the link can read them.',
  'home.pointOpen': 'Open source and MIT licensed. You can run your own.',
  'home.ctaSignIn': 'Sign in to write',
  'home.ctaCompose': 'Write a post',
  'home.signedInAs': 'Signed in as @{handle}.',

  // Sign in
  'signIn.title': 'Sign in',
  'signIn.withX': 'Sign in with X',
  'signIn.xNote': 'You will confirm on X. We only read your X handle and never post for you.',
  'signIn.or': 'or',
  'signIn.localTitle': 'Use a {siteName} account',
  'signIn.tabSignIn': 'Sign in',
  'signIn.tabSignUp': 'Create account',
  'signIn.handle': 'Handle',
  'signIn.handleHint': '3 to 30 characters: lowercase letters, numbers and underscores.',
  'signIn.password': 'Password',
  'signIn.passwordHint': 'At least 8 characters.',
  'signIn.submitSignIn': 'Sign in',
  'signIn.submitSignUp': 'Create account',
  'signIn.working': 'One moment…',
  'signIn.signupsClosed': 'New accounts are closed on this site right now.',
  'signIn.noMethods': 'Sign in is not available on this site right now.',

  // X callback
  'callback.working': 'Finishing sign in with X…',
  'callback.denied': 'Sign in with X was canceled.',
  'callback.failed': 'We could not finish signing in with X. Please try again.',
  'callback.retry': 'Back to sign in',

  // Compose
  'compose.title': 'New post',
  'compose.writingAs': 'Writing as @{handle}',
  'compose.titleLabel': 'Title',
  'compose.titlePlaceholder': 'Title (optional)',
  'compose.bodyLabel': 'Your post',
  'compose.bodyPlaceholder': 'Write your post here. Markdown works.',
  'compose.tabs': 'Editor mode',
  'compose.tabWrite': 'Write',
  'compose.tabPreview': 'Preview',
  'compose.previewEmpty': 'Nothing to preview yet.',
  'compose.hint':
    'Leave a blank line between paragraphs. Use # for headings, **bold**, _italic_, > for quotes and [text](https://example.com) for links.',
  'compose.language': 'Language of this post',
  'compose.charCount': { one: '{count} character', other: '{count} characters' },
  'compose.charMax': 'up to {max}',
  'compose.tooLong': 'Posts can be up to {max} characters, roughly 100 pages.',
  'compose.titleTooLong': 'Titles can be up to {max} characters.',
  'compose.draftSaved': 'Draft saved on this device',
  'compose.draftNotSaved': 'Draft not saved yet',
  'compose.publish': 'Publish',
  'compose.publishing': 'Publishing…',
  'compose.confirm':
    'Publish this post? Anyone with the link will be able to read it. You can delete it later.',
  'compose.unlistedNote': 'Your post will be unlisted: only people with the link can find it.',

  // My posts
  'posts.title': 'My posts',
  'posts.onlyYou': 'Only you can see this list.',
  'posts.count': { one: '{count} post', other: '{count} posts' },
  'posts.empty': 'You have not published anything yet.',
  'posts.writeFirst': 'Write your first post',
  'posts.publishedOn': 'Published {date}',
  'posts.open': 'Open',
  'posts.delete': 'Delete',
  'posts.deleteConfirm': 'Delete "{title}"? This cannot be undone.',
  'posts.deleting': 'Deleting…',
  'posts.deleted': 'Post deleted.',
  'posts.download': 'Download all posts (.zip)',
  'posts.downloading': 'Preparing your download…',
  'posts.downloadingPart': 'Preparing part {part} of {parts}…',
  'posts.accountTitle': 'Your account',
  'posts.deleteAccount': 'Delete my account',
  'posts.deleteAccountConfirm': {
    one: 'Delete your account and your {count} post? This cannot be undone.',
    other: 'Delete your account and all {count} posts? This cannot be undone.',
  },
  'posts.accountDeleted': 'Your account and posts were deleted.',

  // Post page (rendered once at publish time, in the author's interface language)
  'export.empty': 'You have no posts yet.',
  'posts.deletingAccount': 'Deleting your account. This can take up to a minute…',
  'post.untitled': 'Post by @{handle}',
  'post.yours': 'This is your post. Only you can see these buttons.',
  'post.delete': 'Delete',
  'post.shareX': 'Share on X',
  'post.shareBluesky': 'Share on Bluesky',
  'post.writtenOn': 'Written on {siteName}',

  // Not found
  'notFound.title': 'Page not found',
  'notFound.body': 'This post may have been deleted, or the link may be incomplete.',

  // About
  'about.title': 'About {siteName}',
  'about.whatTitle': 'What is it?',
  'about.what':
    '{siteName} is a free, open-source service for publishing long posts and sharing the link. It started in 2020 as a way to write more than a post on X allows, without ads or trackers.',
  'about.howTitle': 'How does it work?',
  'about.how':
    'When you publish, your post is turned into one small static web page, once. Readers get that page straight from a content delivery network, so it loads fast and costs almost nothing to serve. No code runs when someone reads your post.',
  'about.principlesTitle': 'Principles',
  'about.principleNoAds': 'No ads, no trackers, no analytics, no cookies.',
  'about.principleUnlisted': 'Posts are unlisted: no feed, no search, no public profiles.',
  'about.principleSmall': 'Each post page is a single request, usually under 10 kB.',
  'about.principleOpen': 'The code is open source under the MIT license.',
  'about.affiliation': '{siteName} is not affiliated with X or Bluesky.',

  // Privacy
  'privacy.title': 'Privacy',
  'privacy.updated': 'Last updated: November 2026',
  'privacy.intro': 'The short version: we collect as little as we can, and we never sell anything.',
  'privacy.noCookies': 'We do not use cookies.',
  'privacy.noTrackers':
    'We do not use trackers, analytics, ads or any other third-party services on our pages.',
  'privacy.unlisted':
    'Posts are public to anyone who has the link, but they are unlisted: we do not list, index or recommend them, and we ask search engines not to index them.',
  'privacy.storedTitle': 'What we store',
  'privacy.storedPosts':
    'Your posts: the title, the text you wrote, the language and the date. We keep the original text so pages can be rebuilt and so you can download everything.',
  'privacy.storedLocal':
    'If you create a {siteName} account: your handle and a salted hash of your password. We never store the password itself.',
  'privacy.storedX':
    'If you sign in with X: your X user id and handle. We read them once when you sign in and do not keep any X access token, so we cannot read or post anything on X for you.',
  'privacy.storedSession':
    'A sign-in session, kept in your browser storage (not a cookie) and on our servers, which expires after 30 days or when you sign out.',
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
  'errors.bad_request': 'Something in the request was not right. Please try again.',
  'errors.unauthorized': 'Please sign in again.',
  'errors.not_found': 'That could not be found. It may have been deleted.',
  'errors.invalid_handle':
    'Handles are 3 to 30 characters: lowercase letters, numbers and underscores.',
  'errors.invalid_password': 'Passwords must be at least 8 characters.',
  'errors.handle_taken': 'That handle is taken. Please choose another one.',
  'errors.invalid_credentials': 'That handle and password do not match.',
  'errors.signups_closed': 'New accounts are closed on this site right now.',
  'errors.rate_limited': 'Too many attempts. Please wait a few minutes and try again.',
  'errors.title_too_long': 'The title is too long.',
  'errors.markdown_empty': 'Write something before publishing.',
  'errors.markdown_too_long': 'The post is too long.',
  'errors.invalid_lang': 'Please choose a language for the post.',
  'errors.x_disabled': 'Sign in with X is not available on this site.',
  'errors.x_failed': 'We could not finish signing in with X. Please try again.',
  'errors.payload_too_large': 'The post is too large to send.',
  'errors.internal': 'Something went wrong on our side. Please try again.',
  'errors.account_deleting': 'This account is being deleted.',
  'errors.forbidden': 'This request is not allowed.',
  'errors.busy': 'That took too long. Please try again in a moment.',
  'errors.network': 'We could not reach the server. Check your connection and try again.',
} satisfies Record<string, Message>;
