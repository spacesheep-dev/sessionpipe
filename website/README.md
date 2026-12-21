# sessionpipe.org

Static site, built by `website/build.mjs` from `spec/*.md`, `schemas/v1/` and the
legal files at the repo root; deployed to GitHub Pages by `.github/workflows/pages.yml`.
Built in M4. No framework, no analytics, no external requests.

**Brand.** The mark, the lockups, the favicons and `og.png` come from the sessionpipe brand
kit as they are (`public/brand/`, `public/favicon.*`, `public/apple-touch-icon.png`); the
name and the logo are marks of Michael Makarov ([TRADEMARKS.md](../TRADEMARKS.md)). Type is
Geist and Geist Mono (SIL OFL 1.1, `public/fonts/LICENSE-geist.txt`), Latin subsets with
Latin Extended loaded only when a page uses it, and fallback faces sized to Geist so the
swap moves no line. `src/og/og.html` is the source of `og.png`.

**sessionpipe-gui.** The release the home page offers (its version, file names and sizes)
is `gui` at the top of `build.mjs`; `home.html` and `get-started.md` read it through
`{{gui:…}}`, so a new release is one edit there. `public/copy.js` puts the visitor's system
first (macOS without JS).

The pictures in `public/gui/` come from sessionpipe-gui's `--demo` and `docs/screenshots`
setup. Capture each scene in light and dark on the Machined skin. Use only synthetic
sessions and account labels. Check every frame before publishing.

- Home and /gui/ play `showcase-{light,dark}.mp4` (1200 × 750 at 2×, H.264, 20 seconds).
  `public/showcase.js` plays the visible loop only while on screen. With reduced motion
  the first frame stays up as the poster. The board is the fallback without the loops.
- Save WebPs as `<name>-{light,dark}-<width>.webp`. At 1200 and 2400 pixels wide,
  capture `board`, the `showcase` poster, the tour (`skills`, `organize`, `usage`, `session`,
  `search-palette`, `inbox`, `new-session`) and the `devices` lineup. The lineup shows
  iPhone, Android, iPad and iPhone Duo in four layouts.
- `phone-board` and `phone-session` are 390 and 780 pixels wide. On narrow screens
  the phone board takes the place of the loop.
