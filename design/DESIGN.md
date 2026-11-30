# Long Tweet design direction

This is the design for the Long Tweet revamp: what it should feel like, why, and the exact numbers a builder needs. It is design direction only. Nothing here changes the app.

## 1. The direction in plain words

**Long Tweet should feel like a letter printed on good paper.** Someone had more to say than a post allows, so they wrote it out in full and handed you the page. The page holds their words and almost nothing else.

Why this and not something flashier:

- **Readers arrive from a link, mostly on a phone, and they came to read one thing.** The post page is the product. Everything on it that is not the author's words has to earn its place.
- **Authors come here to be taken seriously.** People use Long Tweet for statements, apologies, announcements and long answers. Bookish type on a calm page gives their words weight. A feed-style card does not.
- **The promise is restraint.** Free, no ads, no cookies, no trackers, one small page. The look should make that promise visible: two inks, system fonts, no pictures, no decoration that costs bytes.
- **People write here in many languages.** The design leans on type and space, which work in every language, and never on fixed-width labels or icons that need explaining.

### Five rules that make it look like Long Tweet

1. **Paper and two inks.** Warm off-white paper, near-black ink, and one red, the way a book prints its title page in black and red. The red is called the rubric (the old word for the red parts of a manuscript). It marks the name, underlines links, draws the quote rule, and signals errors and delete. It is never a large fill, except on the one button that deletes.
2. **Your words are set in serif. The interface speaks in sans.** Titles and prose use an old-style book serif. Buttons, labels, bylines and fine print use the system sans, small and quiet. You can always tell what is yours and what is ours.
3. **One column.** Header, title, text and footer share one column about 68 characters wide, on every page, at every screen size. No sidebars, no cards in a grid, no dashboard.
4. **The pilcrow.** The mark is a red paragraph sign, ¶, next to the name. A pilcrow means "a new paragraph starts here", which is the whole point of the site. It is a character that every system font already has, so it costs nothing.
5. **Solid lines are public, dashed lines are private.** Anything only the signed-in author can see (the author controls on a post, the draft box) sits in a dashed frame. Everything a reader can see uses solid lines.

Small touches from print, all free: a section break (`---` in Markdown) becomes three asterisks, a strong ink rule sits under the nameplate like a masthead, and the page prints cleanly with the header and footer removed.

### What it is not

- Not X: no blue, no pill buttons, no avatars, no cards, no counts.
- Not Medium or Substack: no claps, no subscribe box, no "more from this author", no reading time, no hero image. Posts are unlisted, so nothing ever points to another post.
- Not a SaaS template: no gradients, no shadows on cards, no icon grid, no illustration.

## 2. What is in this folder

| Path | What it is |
| --- | --- |
| `DESIGN.md` | This document. |
| `tokens.css` | Every token as a CSS custom property, light and dark, plus a tiny base layer. |
| `app.css` | Readable reference styles for every app component. Built on `tokens.css`. |
| `post.css` | The complete stylesheet of a published post, readable. It is minified and inlined into each post. |
| `mockups/*.html` | Static mockups. Each is one HTML file with its CSS inlined. |
| `mockups/favicon.svg` | The favicon: the red pilcrow, lighter in dark mode. |
| `mockups/assets/` | The three images that belong to the sample post. They are part of that post, not of the design. |
| `screens/*.png` | Screenshots of every mockup: phone and desktop, light and dark (the visible screen). |
| `screens/full/*.png` | The same, but the whole page from top to bottom. |
| `tools/` | Scripts that build the mockups, take the screenshots, and check contrast, touch targets and overflow. |

The mockups:

| Mockup | Shows |
| --- | --- |
| `home.html` | Home, signed out. |
| `sign-in.html` | Sign in with X and with a local account. |
| `compose-write.html` | Compose, Write tab, with a saved draft. |
| `compose-preview.html` | Compose, Preview tab, same draft. |
| `compose-es.html` | Compose in Spanish, to prove the layout holds with longer strings. |
| `post.html` | A published post, using Rico's post at longtweet.io/3hiz8afxa word for word. |
| `post-author.html` | The same post as its author sees it, with author controls. |
| `post-elements.html` | Every kind of formatting, with a very long title and a very long username. Its author has a local account, so it also shows the local byline. |
| `my-posts.html` | My posts, with a draft and five posts. |
| `states.html` | Empty, not found, deleted, error, inline status, toasts, field errors, dialogs, buttons. |

## 3. Color

All values live in `tokens.css`. Dark values apply through `prefers-color-scheme` until the reader picks a theme with the toggle in the masthead. The pick is stored on that device only (`localStorage.theme`), never in a cookie. See "The post page budget" for the toggle's script.

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--paper` | `#fbfaf7` | `#171613` | Page background. |
| `--paper-raised` | `#ffffff` | `#201e1b` | Inputs, the editor sheet, dialogs. |
| `--paper-tint` | `#f1eee7` | `#262420` | Code blocks, panels, status bar, hover fill. |
| `--ink` | `#1d1b17` | `#ede9e0` | Text, primary buttons, the masthead rule, focus ring. |
| `--ink-2` | `#4f4b43` | `#c6c1b5` | Bylines, hints, footer, panel text. |
| `--ink-3` | `#6b675d` | `#a19c90` | Placeholders and disabled labels only. |
| `--ink-hover` | `#3a3731` | `#cfcabf` | Primary button on hover. |
| `--on-ink` | `#fbfaf7` | `#171613` | Text on ink fills. |
| `--rule` | `#ddd9cf` | `#36332e` | Hairlines and dividers. Decoration only. |
| `--line` | `#8a8578` | `#7c776c` | Borders of controls. |
| `--rubric` | `#b4271b` | `#ff9a85` | The one accent. |
| `--rubric-strong` | `#8f1e14` | `#ffb5a5` | Rubric on hover and active. |
| `--rubric-tint` | `#f9e9e5` | `#3a1f1a` | Fill of the error panel. |
| `--on-rubric` | `#ffffff` | `#171613` | Text on the solid delete button. |
| `--focus` | `#1d1b17` | `#ede9e0` | Focus ring. |
| `--selection` | `#f3d9d2` | `#5c2b22` | Text selection, with ink text on top. |

### Rules for color

- The rubric is used for: the pilcrow, link underlines (the link text stays ink), link text on hover, the quote rule, the current-language dot, the big numerals on the home page, error text and borders, and the delete button. Nothing else.
- Success is never green. A saved draft is a small check mark and plain words in `--ink-2`.
- An error is never color alone. It always has an icon and a sentence.
- Do not add tints, gradients or a second accent. If something needs to stand out, use ink, weight or space.

### Contrast

Measured with `node design/tools/contrast.mjs`, which reads `tokens.css` and fails if any pair misses its target. All text is AA or better. Most of it is AAA.

| Foreground | Background | Use | Light | Dark | Needs |
| --- | --- | --- | --- | --- | --- |
| `--ink` | `--paper` | Body text, titles | 16.47:1 | 14.93:1 | 4.5:1 |
| `--ink` | `--paper-raised` | Text in inputs, editor, dialogs | 17.19:1 | 13.72:1 | 4.5:1 |
| `--ink` | `--paper-tint` | Code, text in panels | 14.84:1 | 12.79:1 | 4.5:1 |
| `--ink-2` | `--paper` | Bylines, hints, footer text | 8.31:1 | 10.08:1 | 4.5:1 |
| `--ink-2` | `--paper-raised` | Secondary text on raised surfaces | 8.68:1 | 9.26:1 | 4.5:1 |
| `--ink-2` | `--paper-tint` | Status bar, panel text | 7.49:1 | 8.63:1 | 4.5:1 |
| `--ink-3` | `--paper` | Quietest text | 5.40:1 | 6.61:1 | 4.5:1 |
| `--ink-3` | `--paper-raised` | Placeholders | 5.64:1 | 6.08:1 | 4.5:1 |
| `--ink-3` | `--paper-tint` | Disabled button label | 4.87:1 | 5.66:1 | 4.5:1 |
| `--on-ink` | `--ink` | Primary button, toast | 16.47:1 | 14.93:1 | 4.5:1 |
| `--on-ink` | `--ink-hover` | Primary button, hover | 11.36:1 | 11.07:1 | 4.5:1 |
| `--rubric` | `--paper` | Link hover, error text, Delete label | 6.20:1 | 8.80:1 | 4.5:1 |
| `--rubric` | `--paper-raised` | Error text under an input | 6.47:1 | 8.09:1 | 4.5:1 |
| `--rubric` | `--paper-tint` | Delete label inside a panel, error status | 5.58:1 | 7.53:1 | 4.5:1 |
| `--rubric-strong` | `--rubric-tint` | Delete label, hover | 7.54:1 | 8.92:1 | 4.5:1 |
| `--ink` | `--rubric-tint` | Text in the error panel | 14.59:1 | 12.46:1 | 4.5:1 |
| `--on-rubric` | `--rubric` | Solid delete button | 6.47:1 | 8.80:1 | 4.5:1 |
| `--on-rubric` | `--rubric-strong` | Solid delete button, hover | 8.88:1 | 10.69:1 | 4.5:1 |
| `--ink` | `--selection` | Selected text | 12.83:1 | 9.50:1 | 4.5:1 |
| `--line` | `--paper` | Control borders (not text) | 3.53:1 | 4.06:1 | 3:1 |
| `--line` | `--paper-raised` | Input border against its own fill (not text) | 3.68:1 | 3.73:1 | 3:1 |
| `--line` | `--paper-tint` | Control borders inside a panel (not text) | 3.18:1 | 3.48:1 | 3:1 |
| `--focus` | `--paper` | Focus ring (not text) | 16.47:1 | 14.93:1 | 3:1 |
| `--focus` | `--paper-tint` | Focus ring inside a panel (not text) | 14.84:1 | 12.79:1 | 3:1 |
| `--rubric` | `--paper` | Link underline, quote rule, error border (not text) | 6.20:1 | 8.80:1 | 3:1 |

`--rule` is decoration and carries no meaning, so it has no contrast target (1.35:1 light, 1.44:1 dark). Never use it for a control border or for text.

## 4. Type

System fonts only. No web fonts, on any page, ever.

| Token | Stack | Used for |
| --- | --- | --- |
| `--font-serif` | `'Iowan Old Style', 'Palatino Linotype', Palatino, 'Noto Serif', 'URW Palladio L', P052, Georgia, serif` | The nameplate, titles, headings, all prose, the editor. |
| `--font-sans` | `system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', 'Noto Sans', Arial, sans-serif` | Buttons, labels, bylines, status, fine print. |
| `--font-mono` | `ui-monospace, 'SF Mono', 'Cascadia Mono', 'Roboto Mono', Menlo, Consolas, 'Liberation Mono', monospace` | Code, the short link. |

What people will actually see: Iowan Old Style on iPhone, iPad and Mac. Palatino Linotype on Windows. Noto Serif on Android and ChromeOS. All three are sturdy book faces with real bold and italic. The post page uses shorter versions of the same stacks to save bytes (see `post.css`).

### Scale

| Token | Size | Line height | Used for |
| --- | --- | --- | --- |
| `--text-xs` | 13px (0.8125rem) | 1.5 | Counters, hints, list meta, fine print. The smallest size allowed. |
| `--text-sm` | 15px (0.9375rem) | 1.5, or 1.2 in buttons | Interface text, buttons, labels, bylines, footer. |
| `--text-md` | 16px (1rem) | 1.4 | Text inside inputs. Never smaller, or iOS zooms the page. |
| `--text-read` | 18px on a phone, growing to 20px at 1024px wide. `clamp(1.125rem, 1.05rem + 0.32vw, 1.25rem)` | 1.6 | Reading text: posts, the editor, prose on app pages. |
| `--text-lg` | 20px (1.25rem) | 1.3 | Titles in the post list, small headings. |
| `--text-xl` | 24px (1.5rem) | 1.3 | Section headings on app pages, the editor title, dialog titles. |
| `--text-2xl` | 28px on a phone, growing to 40px. `clamp(1.75rem, 1.4rem + 1.6vw, 2.5rem)` | 1.12 | Post titles and page titles. |
| `--text-3xl` | 40px on a phone, growing to 64px. `clamp(2.5rem, 1.7rem + 3.6vw, 4rem)` | 1.04 | The home headline. Nowhere else. |

Inside a post, headings are sized relative to the reading text: second level 1.4em, third level 1.15em, fourth level and deeper 1em bold. All at line height 1.25.

Weights: 400 for text, 600 for interface emphasis (buttons, labels, selected tab), 700 for serif titles and headings.

### Rules for type

- Sizes are in rem. The reader's browser font size is respected and pages zoom to 200% without breaking.
- Titles and large headings use `letter-spacing: -0.01em` (the home headline `-0.02em`) and `text-wrap: balance`. Body text is never letter-spaced.
- Text is set flush to the start, ragged at the end. Never justified.
- No all caps in the product, and no synthetic small caps. (The gray uppercase labels in `states.html` are captions for the mockup, not product UI.)
- `overflow-wrap: break-word` is on everywhere, so a long handle, a long word or a bare URL wraps instead of pushing the page sideways.
- Set `lang` on every page and on every post. It picks the right glyphs, quotes and hyphenation, and it tells screen readers how to pronounce the text.

## 5. Space, shape and motion

**Spacing scale** (4px base):

| Token | Value | Token | Value |
| --- | --- | --- | --- |
| `--space-1` | 4px | `--space-6` | 32px |
| `--space-2` | 8px | `--space-7` | 48px |
| `--space-3` | 12px | `--space-8` | 64px |
| `--space-4` | 16px | `--space-9` | 96px |
| `--space-5` | 24px | | |

Common uses: 8px between a label and its input, 12px between buttons in a row, 16px between fields and inside panels, 24px between blocks, 48px above a section heading, 64px above the footer.

**Radii:** `--radius-sm` 2px (inline code). `--radius-md` 4px (buttons, inputs, panels, code blocks, images). `--radius-lg` 8px (dialogs and toasts only). No pills, no circles.

**Borders:** 1px everywhere. 2px only for the selected tab, the quote rule and the focus ring. The error panel has a 3px rubric edge at the start side.

**Shadows:** one, `--shadow`, and only on things that float above the page: dialogs and toasts. Nothing that sits in the page has a shadow.

**Motion:** color and border changes take 120ms (`--duration`, `ease-out`). Nothing slides, bounces or fades in on scroll. A pressed button moves down 1px. Under `prefers-reduced-motion: reduce`, `--duration` becomes 0 and all animation and transition is switched off. There are no spinners: a busy button changes its label ("Publishing…") and sets `aria-busy`.

## 6. Focus and accessibility

- **Focus ring:** `outline: 2px solid var(--focus); outline-offset: 2px`, shown with `:focus-visible`. On inputs the offset is 1px and the border turns ink as well. Inside the editor sheet the ring is drawn inward (`outline-offset: -2px`) so it is never clipped. On the toast the ring uses `--on-ink`. Never remove an outline without replacing it.
- **Touch targets:** every control is at least 44px by 44px (`--target`). That includes the nameplate, tabs, footer links, language links and the toast's Close. Links inside a sentence are the only exception. `node design/tools/check.mjs` verifies this on every mockup.
- **Contrast:** see section 3. Text never sits on anything but the surfaces listed there.
- **Not color alone:** links are underlined, errors have an icon and words, the current language has a dot and bold weight and `aria-current`, the selected tab has a rule and `aria-selected`.
- **Labels:** every input has a real `<label>`. The two editor fields have visually hidden labels and matching placeholders. Errors are tied to their field with `aria-describedby` and `aria-invalid`.
- **Live regions:** the draft status is `role="status"` (polite). The error panel is `role="alert"`. Toasts are `role="status"`.
- **Skip link:** every app page starts with "Skip to content", visible on focus.
- **Zoom and reflow:** no sideways scrolling from 320px wide upward, as written and with all text made 40% longer. Checked by the same script.
- **Reduced motion:** see section 5.

## 7. Layout

- **One column.** The page is a single centered column. Its width is `--measure`, 33em of reading text: 660px on a desktop, which gives 65 to 72 characters per line (measured: 68 on average in Noto Serif at 20px). On a 390px phone the same text runs about 38 characters per line at 18px.
- The column is set on an element whose font size is `--text-read`. On post pages that element is `<body>`. On app pages it is `.page`.
- **Gutters:** 20px on each side (`--gutter`), 32px from 640px up (`--gutter-wide`).
- **Forms stay narrow.** The sign-in form and other short forms are at most 24rem (384px) wide, aligned to the start of the column. Dialogs are at most 28rem.
- **Vertical rhythm:** 32px between the masthead and the page content on phones, 48px from 640px up. 64px above the footer.

**Breakpoints.** There are only two, and the layout barely changes:

| Width | What changes |
| --- | --- |
| Below 420px (26.25rem) | Signed in, the masthead shows only "Write" beside the nameplate (not on compose, which has no Write button). My posts is linked from the footer. |
| Below 480px (30rem) | Rows of buttons stack full width. The Publish row stacks. The handle in the masthead truncates sooner. |
| From 640px (40rem) | Gutters grow to 32px. Space above the content grows. The home "What you get" list becomes two columns. Padding inside the editor grows from 16px to 24px. |

Type grows smoothly between 390px and 1024px instead of jumping at a breakpoint.

**Right to left.** All CSS uses logical properties (`margin-inline`, `padding-block`, `inset-inline-start`, `border-inline-start`, `text-align: start`). Setting `dir="rtl"` on `<html>` mirrors every mockup correctly with no other change. Two things to remember later: the arrow of the language select is drawn with physical borders on purpose (a down arrow points down in every direction), and Arabic body text wants a taller line height (about 1.8).

## 8. Components

Class names below match `app.css`. Sizes are given in px for reading. The CSS uses rem.

### Masthead (header)

- A flex row at the top of the column: nameplate at the start, navigation at the end, and a **1px ink rule** under it, the full width of the column. At least 68px tall on app pages.
- **Nameplate:** a rubric ¶, a small gap, then "Long Tweet" in serif bold 18px, ink. It links home. It is a 44px target. The pilcrow is hidden from screen readers and the link is labelled with the site name. Self-hosted copies can change the name. The pilcrow stays.
- **Navigation** (sans 15px, weight 600):

| State | What the masthead shows |
| --- | --- |
| Signed out (home) | "Sign in", a plain text link. |
| Sign-in page | Nothing. |
| Signed in | The handle, linking to My posts, then a secondary "Write" button. |
| Compose | The handle only. |
| Post page | A small outlined "Write" button only. The page is static, so it cannot know who is reading. |

- The handle is language-free on purpose, so the masthead is the same width in every language. It truncates with an ellipsis (at 176px, 120px below 480px, and 104px below 420px). "Write" is a single short verb in all four languages (Write, Escribir, Écrire, Escrever).
- Below 420px the handle and "Write" do not both fit beside the nameplate in every language, so the handle is left out wherever "Write" is shown, and the masthead stays one line down to 320px. My posts and compose still say who is signed in, and the footer links to My posts for anyone signed in. So every app page has a direct link to My posts, in the masthead or the footer. Published posts and the static 404 page cannot know who is signed in: from there, My posts is reached through Write (compose shows the handle) or the nameplate (Home).
- If the labels still do not fit, the navigation wraps under the nameplate. Nothing is ever cut off.

### Footer and language switcher

App pages. A hairline rule, 64px below the content, then three rows in sans 15px, `--ink-2`:

1. **Languages.** Four plain links, each written in its own language: English, Español, Français, Português. Each has `lang` and `hreflang`. The current one is not a link: it is ink, weight 600, has `aria-current="true"` and a small rubric dot before it. No flags, no globe icon, no dropdown: four links are faster than a menu and work without JavaScript. Each is a 44px target and the row wraps.
2. **Links.** My posts (signed in only), About, Terms, Privacy, Source code. Underlined, 24px apart, 44px targets, wrapping.
3. **Colophon.** "Long Tweet is free and open source, with no ads, no cookies and no trackers. Made by @ricokahler." At most 34rem wide.

Keep the chosen language in the URL (for example a `/es/` prefix), not in a cookie. That keeps the "no cookies" promise and makes a language link shareable.

Post pages have a smaller footer of their own, described under "Post page".

### Buttons

`.btn`: at least 44px tall, padding 8px 18px, radius 4px, 1px border, sans 15px weight 600, line height 1.2. Labels may wrap to two lines. They are never truncated.

| Variant | Look | Use |
| --- | --- | --- |
| `.btn--primary` | Ink fill, `--on-ink` text. Hover: `--ink-hover`. | The one main action on a page: Start writing, Continue with X, Publish, Copy link, Keep writing. |
| `.btn--secondary` | No fill, `--line` border, ink text. Hover: ink border, `--paper-tint` fill. | Everything else: Write, Share on X, Share on Bluesky, Download my posts, the local Sign in. |
| `.btn--quiet` | No border, ink text with a rubric underline. Hover: `--paper-tint` fill. | Low-stakes actions next to a real button: Discard draft, Sign out, Back to my posts. |
| `.btn--danger` | Rubric border and text. Hover: `--rubric-tint` fill, `--rubric-strong` text. | Delete, before confirming. |
| `.btn--danger-solid` | Rubric fill, `--on-rubric` text. Hover: `--rubric-strong`. | "Delete post" inside the confirm dialog. Nowhere else. |
| `.btn--lg` | 52px tall, padding 24px, text 16px. | The main action of a page. |
| `.btn--block` | Full width. | Sign-in buttons. |
| Disabled | `--paper-tint` fill, `--rule` border, `--ink-3` text, `not-allowed` cursor. | Publish with an empty post. |
| Busy | Same as disabled, label changes ("Publishing…"), `aria-busy="true"`. | While a request runs. |

One primary button per view. Buttons in a row sit 12px apart and wrap. With `.actions--stack` they become full width below 480px. Text only: no icons in buttons, no brand logos.

### Fields

- `.field` stacks a label, the control, then an optional hint or error, 8px apart. Fields are 16px apart.
- `.label`: sans 15px, weight 600, above the control. Never a placeholder standing in for a label.
- `.input`, `.select`: at least 44px tall, padding 8px 12px, 1px `--line` border, radius 4px, `--paper-raised` fill, sans 16px.
- Hover: border `--ink-2`. Focus: border ink plus the focus ring.
- Error: `aria-invalid="true"` gives a rubric border, doubled with a 1px inner line. Below it, `.field-error`: an alert icon and a sentence in rubric, 13px, weight 600.
- `.hint`: 13px, `--ink-2`.
- `.select` is the native control with its own arrow removed and a small chevron drawn in ink.
- `.divider`: the word "or" between two hairlines, 24px above and below.

### Compose editor

Top to bottom. See `compose-write.html`, `compose-preview.html` and `compose-es.html`.

1. **Tabs: Write and Preview.** A row with a hairline under it. Each tab is 44px tall, sans 15px weight 600, 24px apart. The selected tab is ink with a 2px ink rule that sits on the hairline. The other is `--ink-2`. Real tabs: `role="tablist"`, arrow keys move between them. Switching is instant and keeps the scroll position.
2. **The sheet** (`.editor`). One framed surface: 1px `--line` border, radius 4px, `--paper-raised` fill. It contains:
   - **Title:** serif bold 24px, line height 1.3, placeholder "Title (optional)", a hairline below. It is a one-row textarea that grows, so a long title wraps instead of scrolling out of view. Enter moves to the body.
   - **Body:** serif at reading size, line height 1.6, placeholder "Write your post…", at least 352px tall, and it grows with the text so the page scrolls, not the box. It is set in the same face and size as the published post on purpose: you write on the page you will publish. Markdown is typed as plain characters. There is no formatting toolbar.
   - **Status bar** (`.editor__bar`): `--paper-tint` fill, hairline above, 13px. Draft status at the start, character count at the end ("861 characters", tabular numbers). It wraps to two lines when the strings are long, as in Spanish.
3. **Preview** replaces the title and body inside the same sheet with the rendered post: title, byline with today's date, and the text, using the exact rules of the post page (`post.css`, the block between the prose markers). The status bar stays. Nothing else on the page moves when you switch tabs.
4. **Formatting help:** a closed `<details>` under the sheet. Its summary is a 44px target. Open, it shows a two-column table: what to type, what you get.
5. **Publish row:** "Post language" select (at most 256px wide) at the start, a large primary "Publish" at the end. Below 480px they stack, select first, button full width.
6. **Fine print:** "Publishing gives you an unlisted link. Nothing goes to X until you share it yourself."

**Post language.** A select listing languages by their own names: English, Español, Français, Português, Deutsch, Türkçe, Bahasa Indonesia, العربية. It defaults to the interface language. It sets `lang` (and `dir` for Arabic) on the post and picks the language of the few fixed words on the post page.

**Draft status.** Always words, never just an icon:

| State | Text | Look |
| --- | --- | --- |
| Saving | "Saving…" | `--ink-2`, no icon. |
| Saved | "Draft saved on this device" | `--ink-2`, check icon. |
| Failed | "Draft not saved. Copy your text somewhere safe." | Rubric, weight 600, alert icon. |
| Over the limit | The count becomes "300,412 of 300,000 characters" | Rubric, weight 600. Publish is disabled. |

Do not flash the status on every keystroke. Save a moment after typing stops, and only announce a change of state.

**Publishing** opens a confirm dialog (see "Dialogs"). If it fails, an error panel appears above the tabs and the draft is kept.

**Side by side view** is left out on purpose. One column keeps the editor calm and identical on a phone and a desktop, and Preview is one tap away.

### Post page

See `post.html` and `post-elements.html`. The structure is fixed and tiny:

```
header   nameplate, "Write"
main     h1 (the title), p.by (the byline), article (the rendered Markdown)
footer   share links, one sentence, About and Privacy
```

- **Title:** serif bold, 28px to 40px, line height 1.12, 40px below the masthead rule and 12px above the byline. If the post has no title, there is no `h1` and the byline starts 40px below the masthead instead.
- **Byline:** sans 15px, `--ink-2`, 32px below. One line that wraps. It has two variants, chosen by how the author signed in:

  | Author | Byline | Markup |
  | --- | --- | --- |
  | X account | By @ricokahler on X · July 15, 2020 | `By <a href="https://x.com/ricokahler">@ricokahler</a> on X · <time datetime="2020-07-15">July 15, 2020</time>` |
  | Local account | By rico · July 15, 2020 | `By rico · <time datetime="2020-07-15">July 15, 2020</time>` |

  - **X account:** `@handle`, linked to the X profile, followed by "on X". That tells the reader the name was confirmed by X.
  - **Local account:** the plain username. No @, no link, and never "on X". A local account can never look like a confirmed X account. `post-elements.html` shows this variant.
  - The same rule applies everywhere a name appears: the byline in the compose preview, the handle in the masthead (`@ricokahler` or `rico`), and the line on My posts ("Signed in as @ricokahler on X." or "Signed in as rico.").
  - In the other languages: "Por @handle en X" and "Por nombre" (Español), "Par @handle sur X" and "Par nom" (Français), "Por @handle no X" and "Por nome" (Português).
  - The date is written out in the post's language at publish time, inside `<time datetime>`. No script is needed to show it.
- **Text** (the prose rules):

| Element | Spec |
| --- | --- |
| Paragraph | Reading size, line height 1.6, 1.25em below. |
| Headings | Serif bold. 1.4em, 1.15em, 1em. 2em above, 0.5em below, line height 1.25. A `#` heading in the body is rendered as second level, because the title is the page's only first-level heading. |
| Link | Ink text, rubric underline 0.08em thick, offset 0.2em. Hover: the text turns rubric. |
| Quote | A 2px rubric rule on the start side, 1.1em of padding, upright text in ink. No quote marks, no fill. |
| Lists | 1.4em indent, 0.35em between items. |
| Inline code | Mono, 0.85em, `--paper-tint` fill, radius 4px, padding 0.1em 0.3em. |
| Code block | The same fill, 1em padding, line height 1.5. It scrolls sideways and never wraps. |
| Image | At most the column width, centered, radius 4px. |
| Table | 0.9em, cells padded 0.4em 0.8em, hairline under each row, ink rule under the head. A wide table scrolls sideways inside the column. |
| Section break | Three centered asterisks in `--ink-2`, 2em above and below. |

- **Footer:** 56px below the text, after a hairline. First a row of two small outlined buttons, "Share on X" and "Share on Bluesky" (plain links to each site's share page, carrying only the post's link). Then one sentence in sans 15px, `--ink-2`: "Published with Long Tweet. Free, with no ads, no cookies and no trackers." Then two links: About, Privacy.
- There is no language switcher on a post, no list of other posts, no author page, no report link and no comment box. A post is unlisted and stands alone.
- **Print:** the header and footer are hidden. The post prints as a clean document.

#### The post page budget

One request, with the CSS inlined. No web fonts, no images of ours, no script that readers need.

**The contract.** The tests in `src/shared/render/budget.test.ts` render whole pages and hold them to these two rules.

1. **Fixed overhead is at most 4,096 bytes.** Fixed overhead is what Long Tweet adds to a post: the bytes of the whole page, minus the bytes of the article's HTML, minus the bytes of the title as written in the page (escaped) for each place the whole title has to appear. The whole title appears twice, in the `<title>` and in the `h1`. Everything else is overhead: the stylesheet, the markup, the metadata, the description and the preview title (`og:title`). Those two are capped on the bytes actually written, after HTML escaping: 160 bytes for the description, 70 characters and 120 bytes for the preview title. The limit holds for a post that needs none of the conditional styles (see below), in every language the compose page offers, at every title length, whatever characters the title and text use (ampersands and angle brackets grow when escaped, and so do quotes inside the preview tags). A post whose formatting needs the conditional styles may reach 5,120 bytes.
2. **2,000 characters of plain English prose, with a title of up to 100 characters, make a page of at most 10,240 bytes.** Plain prose means sentences with no Markdown: narration, or dialogue in straight or curly quotes, with apostrophes.

In text (the `<title>`, the `h1`, the article, code included) only `&`, `<` and `>` are escaped, because nothing else can change what text means there. A quote or an apostrophe costs one byte, not six. Attribute values (link URLs and titles, image alt text, the description and the preview title) escape quotes too.

Markdown that expands when it is rendered (links, emphasis) adds bytes to the article, and rule 1 already leaves the article out. So a post full of links is held to rule 1, not rule 2. There is no cap on the whole page for every language and every title, because it could not hold: a title of 500 Japanese characters is 1,500 bytes on its own, and the page needs it in both the `<title>` and the `h1`. The budget is about what Long Tweet adds, not about what the author wrote.

Measured in bytes, on 2,000-character posts in all 39 languages of the compose page, with titles of 0, 65, 91, 200 and 500 characters:

| Fixed overhead | Lowest | Highest |
| --- | --- | --- |
| Plain paragraphs | 3,638 | 3,796 (Hebrew) |
| Quotes, ampersands and angle brackets, in the title and the text | 3,629 | 3,784 |
| Nothing but quotes | 3,638 | 3,795 |
| Links and emphasis on every line | 3,636 | 3,794 |
| Every kind of formatting (with all the conditional styles) | 4,619 | 4,777 |

The overhead stops growing once a title is longer than the preview title's cap. It is highest in right-to-left languages, whose fixed words carry their own language and direction.

| Whole page, 2,000 characters of plain English prose | No title | 65 | 78 | 91 | 100 |
| --- | --- | --- | --- | --- | --- |
| Narration | 5,707 | 5,871 | 5,902 | 5,928 | 5,946 |
| Dialogue in straight quotes | 5,721 | 5,918 | 5,946 | 5,972 | 5,990 |
| Dialogue in curly quotes (three bytes each) | 6,114 | 6,320 | 6,356 | 6,386 | 6,408 |
| Narration and both kinds of dialogue | 5,778 | 5,975 | 6,003 | 6,029 | 6,047 |

The static mockups in this folder are smaller, because they carry no security, robots or preview tags. `node design/tools/build.mjs` measures them:

| | Raw | Gzipped |
| --- | --- | --- |
| The template: everything that is not the post's own words | 3,993 bytes | 1,763 bytes |
| of which the stylesheet (`post.css`, minified) | 2,874 bytes | |
| `post.html`: Rico's whole post, about 5,000 characters | 9,816 bytes | 4,217 bytes |
| `post-elements.html`: every kind of formatting | 6,610 bytes | 2,962 bytes |

How the page stays this small:

- **Fixed overhead is a hard limit.** Anything added to the stylesheet or the post markup has to fit under it or replace something.
- **A page carries only the styles its post uses.** The rules for headings, lists, quotes, code, images, tables and section breaks are added only when the post has them. All of them together are about 1 kB. A post of plain paragraphs carries none.
- The stylesheet carries only the colors and the two short font stacks it uses. The colors have the same token names as `tokens.css`.
- Selectors are bare element names. The page structure is fixed, so nothing needs a class except the nameplate (`.w`), the small button (`.b`), the byline (`.by`) and the share row (`.s`).
- Optional tags (`head`, `body`, the closing `html`) are left out, and attribute values that are fixed words of the template are written without quotes. That is valid HTML.
- The favicon is inlined as a `data:` URI, so a reader's first visit is one request. It is the only image.
- Link previews get one title, one description and the card type. X reads the `og:` tags, so nothing is repeated in `twitter:` tags. The preview title and the description are capped in bytes as well as characters, so a preview costs the same in any script.
- **Author controls are not in the page.** The post ends with a script of about 180 bytes that looks for the author's own session, checks that it has not expired, and only then loads `/author.js`, which brings the controls and their styles. Readers, and authors whose session has run out, never download any of it and never make a second request.
- **Apart from that author check, the theme toggle's inline script is the only client JS on a post page.** About 240 bytes in `<head>` apply a stored pick before the first paint, and the masthead button flips it by setting `color-scheme` on `<html>`. Without script the button does nothing and the page follows the system. Script and button cost about 345 bytes of fixed overhead. That was measured in English; check it against the limits above in the languages with the longest fixed words and in right-to-left pages, which today add up to about 160 bytes.
- A very long post is bigger than 10 kB simply because of its words. That is fine.

### Author controls

See `post-author.html`. Shown only to the signed-in author, at the top of their post, between the masthead and the title.

- A **dashed** panel (`.panel--private`): 1px dashed `--line`, `--paper-tint` fill, radius 4px, padding 16px (24px at the sides from 640px), 40px below the masthead rule and 40px above the title.
- Heading, sans 16px weight 600: "This is your post".
- Text, 15px `--ink-2`: "Only you can see this box. The post is unlisted: only people with the link can read it."
- **Link box:** the short link in mono 14px inside a bordered box, with a primary "Copy link" button joined to its end. The link wraps and is never truncated. After copying, a toast says "Link copied".
- **Actions:** "Share on X" and "Share on Bluesky" (secondary), then "Delete" (danger), pushed to the far end so it is never next to a share button by accident. On a phone, Delete drops to its own row.
- Delete opens the confirm dialog. After deleting, the author lands on the "Your post is deleted" page.
- The panel's styles ship with `/author.js`. The post page does not reset `box-sizing`, so the author bundle must set `box-sizing: border-box` on the panel and everything in it.

### My posts

See `my-posts.html`. Private to the signed-in author. This is the only list of posts anywhere.

- Title "My posts" (`.title`), then a line in sans 15px `--ink-2`: who is signed in (with "on X" only for an X account) and the reminder that every post is unlisted. No counts.
- **Draft box**, only when a draft exists: a dashed panel with "You have a draft", the draft's title and when it was saved, a primary "Keep writing" and a quiet "Discard draft".
- **The list** (`.postlist`): rows divided by hairlines, newest first. A whole row is one link, 16px of padding above and below.
  - Title: serif bold 20px, line height 1.3. On hover it gets the rubric underline.
  - A post with no title shows its first words instead, in regular weight, ending in an ellipsis after about 100 characters.
  - Meta row, 13px `--ink-2`, wrapping: the date, the short link in mono, the post's language.
- **Your account**, a section at the bottom: one line explaining the download, then a secondary "Download my posts" and a quiet "Sign out".
- **Empty state:** see below.

### Sign in

See `sign-in.html`. The form is at most 24rem wide.

1. Title "Sign in" and one sentence.
2. **"Continue with X"**: primary, large, full width. Text only, no logo.
3. Fine print: "Long Tweet never posts for you. You decide what to share and when."
4. Divider: "or".
5. **"Use a local account"**: Username, Password, then a secondary, large, full-width "Sign in". The two sign-in buttons are deliberately different weights so there is still one primary action.
6. "New here? Create a local account". This swaps the form to: Username, "Choose a password" with a hint, and "Create account".
7. Fine print: "Local accounts live only on this copy of Long Tweet. They are for self-hosted sites and previews."

If a site has local accounts turned off, steps 4 to 7 are not shown. If a site has no X keys, steps 2 to 4 are not shown and the local "Sign in" becomes the primary button. Wrong details show a field error under Password: "That username and password do not match. Try again." Never say which of the two was wrong.

### Empty, not found and error states

See `states.html`. All of them are plain words set at the start of the column: no illustrations, no giant icons, no jokes.

| State | Heading | Text | Action |
| --- | --- | --- | --- |
| My posts, empty | "Nothing here yet" | "When you publish a post, it shows up here with its link." | Primary: "Write your first post" |
| Not found | "We could not find that page" | "The author may have deleted this post, or the link may have a typo. Posts are unlisted, so there is no list to look through." | Secondary: "Go to the home page" |
| Post deleted | "Your post is deleted" | "The link no longer works. If you shared it on X or Bluesky, those posts are still there, so you may want to remove them too." | Primary: "Write a new post". Quiet: "Back to my posts" |
| Something failed | "We could not publish your post" | "Your draft is safe on this device. Check your connection and try again." | Secondary: "Try again" |

- The **empty state** sits between two hairlines, 32px of padding, heading in serif bold 24px.
- The **error panel** (`.panel--error`): `--rubric-tint` fill, 1px rubric border with a 3px edge at the start, heading in sans 16px weight 600, text in ink, `role="alert"`. It says what happened, whether the person's words are safe, and what to do next. It appears where the problem is, not at the top of the screen.

### Inline status, toasts and dialogs

**Inline status** is the default way to say something happened. It sits next to the thing it is about and stays there: the draft status in the editor bar, an error under its field. Prefer it to a toast.

**Toasts** are only for a quick confirmation that has no natural home: "Link copied", "Signed out".

- Fixed 16px above the bottom of the screen, centered, at most 24rem wide. Ink fill, `--on-ink` text, radius 8px, the one shadow. Sans 15px, weight 600.
- A "Close" text button at the end, 44px, underlined.
- `role="status"`. It leaves by itself after 5 seconds and waits while hovered or focused. One at a time.
- It fades in over 120ms. With reduced motion it simply appears. It never slides.
- Never use a toast for an error or for anything the person must act on.

**Dialogs** are for the two actions that deserve a pause: publishing and deleting. Use the native `<dialog>`, so focus is trapped and Escape closes it.

- At most 28rem wide and never closer than 16px to the screen edge. `--paper-raised` fill, 1px `--line` border, radius 8px, 24px padding, the one shadow, over a dark scrim.
- Title in serif bold 24px, text in sans 15px `--ink-2`, buttons at the end of the row: the safe choice first, the action last. Below 480px they stack full width.

| Dialog | Title | Text | Buttons |
| --- | --- | --- | --- |
| Publish | "Publish this post?" | "Anyone with the link will be able to read it. It will not appear in any feed or search here, and you can delete it at any time." | "Keep writing" (secondary), "Publish" (primary) |
| Delete | "Delete this post?" | "The link will stop working for everyone. This cannot be undone. Anything you shared on X or Bluesky stays there." | "Keep the post" (secondary, focused first), "Delete post" (solid danger) |

## 9. Copy

**Voice:** plain, friendly, short. Say what happens. No exclamation marks, no jokes at the reader's expense, no jargon. Buttons are verbs.

- Call the site **Long Tweet**. Call the network **X**, never its old name. (Rico's sample post from 2020 uses the old name. That is his text and it is shown as he wrote it.)
- A post on Long Tweet is a **post**. What you do with its link on X or Bluesky is **share**.
- Say **unlisted** and explain it once each time: "only people with the link can read it".
- Do not use em dashes in interface copy or docs. Use a period, a comma or a colon. (The only em dashes in this folder are in Rico's sample post, quoted as written.)
- Do not say "please", "sorry" or "oops". An error says what happened, whether the person's writing is safe, and what to do.
- Numbers and dates follow the language: "1,014 characters" in English, "1.014 caracteres" in Spanish.
- **Never show how many people use Long Tweet or how many posts exist.** Those numbers are private. No counters, no "join N writers", no totals, anywhere in the product or in sample text.

**Home.** Headline: "Write long. Share the link." Then one paragraph, two buttons, a sample of a post, six short promises (free, no cookies or trackers, unlisted, small and fast, yours to keep, open source), three steps, and a short "Run your own" section that links to the self-hosting guide. See `home.html` for the full text. The quiet line under the buttons is "Free since 2020. No ads, no cookies, no trackers." It carries no numbers about users or posts, and it never should.

**About**, suggested opening: "Long Tweet is a free place to publish a long post and share the link. No ads, no cookies, no trackers. Every post is unlisted: there are no feeds, profiles or search here, so only people with the link can read it. Long Tweet is open source and is not affiliated with X."

**Starter glossary.** These show how the main strings grow. A native speaker should review them before launch.

| English | Español | Français | Português |
| --- | --- | --- | --- |
| Write | Escribir | Écrire | Escrever |
| Preview | Vista previa | Aperçu | Pré-visualização |
| Publish | Publicar | Publier | Publicar |
| Sign in | Iniciar sesión | Se connecter | Entrar |
| Sign out | Cerrar sesión | Se déconnecter | Sair |
| Continue with X | Continuar con X | Continuer avec X | Continuar com o X |
| My posts | Mis publicaciones | Mes publications | Minhas publicações |
| Title (optional) | Título (opcional) | Titre (facultatif) | Título (opcional) |
| Draft saved on this device | Borrador guardado en este dispositivo | Brouillon enregistré sur cet appareil | Rascunho salvo neste dispositivo |
| Post language | Idioma de la publicación | Langue de la publication | Idioma da publicação |
| Copy link | Copiar enlace | Copier le lien | Copiar link |
| Share on X | Compartir en X | Partager sur X | Compartilhar no X |
| Share on Bluesky | Compartir en Bluesky | Partager sur Bluesky | Compartilhar no Bluesky |
| Delete | Eliminar | Supprimer | Excluir |
| Download my posts | Descargar mis publicaciones | Télécharger mes publications | Baixar minhas publicações |
| This is your post | Esta es tu publicación | Ceci est votre publication | Esta é a sua publicação |
| Only people with the link can read it. | Solo quienes tengan el enlace pueden leerla. | Seules les personnes qui ont le lien peuvent la lire. | Só quem tem o link pode ler. |

## 10. Screenshots

Every mockup is captured four ways: phone (390x844) and desktop (1440x900), each in light and dark.

- `screens/<mockup>.<phone|desktop>.<light|dark>.png` is the visible screen. Phone shots are at 2x pixel density, so the files are 780x1688.
- `screens/full/<same name>.png` is the whole page, top to bottom, at 1x.

The screenshots were made in Chromium on Linux with Noto Serif, Roboto and Roboto Mono, which is what an Android phone shows. On Apple devices the serif will be Iowan Old Style and the sans San Francisco. On Windows, Palatino Linotype and Segoe UI. Those could not be rendered here, so check the post page on a real iPhone and a Windows laptop before launch. The numbers to confirm are the line length (65 to 72 characters on desktop) and that bold titles look right.

To rebuild everything:

```
node design/tools/build.mjs        # writes design/mockups/*.html and prints page sizes
node design/tools/contrast.mjs     # prints the contrast table, fails on a miss

# the next two need playwright-core in a scratch folder outside the repo
NODE_PATH=/path/to/scratch/node_modules node design/tools/shoot.mjs
NODE_PATH=/path/to/scratch/node_modules node design/tools/check.mjs
```

## 11. Notes for the builder

Decisions made here that touch the build:

1. **Drafts are assumed to live in the browser's local storage**, which is why the status says "on this device". If drafts are saved to the server instead, drop those three words everywhere.
2. **Author controls load on demand** (`/author.js`) so the post page stays inside its budget. See "The post page budget".
3. **The preview must use the post's own prose rules.** `tools/build.mjs` shows one way: take the block between the prose markers in `post.css` and scope it under `article`.
4. **The few fixed words on a post** (By, on X, Share on X, the footer sentence, About, Privacy) are written in the post's language when it is one of the four interface languages, and in English otherwise.
5. **Share links carry only the post's URL.** X and Bluesky build the preview card from the page's `og:title` and description, and the person sharing writes their own words.
6. **Body headings shift down one level** when rendered, so the title stays the only first-level heading.
7. **The language of the interface belongs in the URL**, not in a cookie.
8. **The site name is configurable** for self-hosted copies. The pilcrow is not.
9. **Existing posts** need to be rendered again with the new template to get the new look.

Open questions this design does not answer:

- **Editing a published post.** It is not in scope. If it is added, "Edit" becomes a secondary button in the author controls, before Delete.
- **Local account passwords.** The hint suggests at least 10 characters. Password reset is not designed: on a self-hosted copy that is the site owner's job.
- **The download format.** The copy says a .zip of Markdown files, one per post. If the format is different, change the one sentence on My posts.
- **Images in posts.** They are whatever the author links to, so they are extra requests the author chose. Add `loading="lazy"` when rendering.
