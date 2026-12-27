# The Drivine website

The site at [drivine.org](https://drivine.org/), built with
[Starlight](https://starlight.astro.build) and published by `.github/workflows/website.yml`.

- `src/pages/index.astro`: the landing page. Its footer ends with the elements strip, Liberation Data's projects as the
  four elements of Embabel Worlds (Water: Drivine, lit here). `src/components/elements-footer/` is a copy of the
  strip's one source, the Liberation Data site's `shared/elements-footer/` (its README says how to copy it again):
  change it there, not here. `scripts/check-elements-footer.mjs`, run by `.github/workflows/website.yml`, fails a pull
  request while the copy differs from the source on its `master` in the line, the links, the names or the marks; on a
  push or the daily build it only warns, so the deploy goes ahead. The top bar's crumb
  home to liberation-data.com is the same on fornax4j.org and Desk: a change to one goes to all three.
- `public/video/`: the landing page's explainer. The page plays it in YouTube's embed while `PLAY_ON_YOUTUBE` in
  `src/pages/index.astro` is true, and from these files when it's false (YouTube served it at 240p in some browsers for
  its first weeks; it plays 1080p now). They're built and served either way. `drivine-explainer.mp4` is re-encoded from
  the master in the private `liberation-data/drivine-explainer-video` repository
  (`video/final/drivine-graph-rag-master.mp4`): H.264 1080p30 with AAC sound, its index at the front (`-movflags +faststart`) so it starts before it has all downloaded, and well under
  GitHub Pages' 100 MB a file. The page plays it from HLS segments, `public/video/hls/`, which the build cuts from it
  with ffmpeg (`scripts/segment-video.mjs`; `brew install ffmpeg`, or it plays the mp4), so a cold CDN edge fetches a
  megabyte or two from the origin before the first frame, not all 39 MB. `drivine-explainer.vtt` is that repository's
  `video/final/captions.srt`, rejoined into sentences and split again into captions of two lines of 42 characters at most:
  `node scripts/captions.mjs <captions.srt> public/video/drivine-explainer.vtt`. When the video ends, which it does by
  fading to black, the page shows its end card, `src/assets/video-end.jpg` (the frame at 4:25), with a Watch again
  button. A new cut replaces all three (the end card with
  `ffmpeg -ss <a second before the end> -i <the video> -frames:v 1 -q:v 4 src/assets/video-end.jpg`), and the length
  on the page: `4:26` in the hero's tip and on the play button, and in words in the button's `aria-label` and the line
  under the player.
- `public/video/hero-waves.webm` and `hero-waves.mp4`: the hero's water, a silent 9.6 s seamless loop over the still
  photo (`src/assets/hero-ocean.jpg`), made from it with Fornax's LTX-2.5 and mixed 30% with it, so a new photo needs a
  new loop. The page loads it once it has loaded, and not on phones, with reduced motion or with Save-Data.
- `public/og-card.jpg`: the card a shared link to the site shows (the landing page's and every docs page's
  `og:image`), the video's poster `src/assets/video-poster.jpg` cropped to 1200x630. A new poster replaces it too.
- `public/favicon.svg`: the tab icon on every page, `src/assets/cow-black.png` embedded as a data URI and inverted to
  white when the browser's theme is dark. Safari doesn't take SVG tab icons and shows `public/favicon.ico`, linked
  beside it with `sizes="32x32"` so other browsers still pick the SVG. A new cow replaces both:
  `printf '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><style>@media (prefers-color-scheme:dark){image{filter:invert(1)}}</style><image width="96" height="96" href="data:image/png;base64,%s"/></svg>\n' "$(base64 -i src/assets/cow-black.png)" > public/favicon.svg`.
- `public/install.sh`: the drivine CLI's install, `curl -fsSL https://drivine.org/install.sh | sh`. It picks the
  machine's native binary from drivine4j's latest release (or `DRIVINE_VERSION`'s), checks it against the
  `<asset>.sha256` the release attaches beside it, refuses it if they differ, and puts `drivine` in `~/.local/bin` (or
  `DRIVINE_INSTALL_DIR`); a machine with no native binary is pointed at JBang. The Download section shows the command
  once the latest release has the checksums (`installable` in `cliRelease()`). `test/1.Unit/website/InstallScript.spec.ts`
  at the root runs it against a release laid out on disk.
- `src/components/Share.astro`: the Share buttons under the video, on its end card, in the footer, and beside each docs
  page's title (`src/components/PageTitle.astro`).
- `src/components/Playground.astro`: the Cypher playground, Drivine running in the page on SQLite's wasm build, with a
  small movies graph and example queries (`src/playground/movies.ts`), at `/playground/` (`src/pages/playground.astro`).
  The landing page's "Try it in your browser" opens it in a tab of its own (`TRY_IN_BROWSER` in `src/pages/index.astro`).
  Under it, `src/components/StudioPanel.astro` says what Drivine Studio adds, each claim from Studio's README; it links
  to the landing page's download buttons, which `studioRelease()` in `src/lib/github.ts` fills from the latest Studio
  release each build (falling back, like Windows, to `STUDIO_GET`, the steps to build from source). Its engine,
  `src/playground/engine.ts`, is bundled into `public/playground/` with Drivine from this repository's `src/`, and with
  SQLite's and the shared Cypher compiler's .wasm files from the root's `node_modules`, by
  `scripts/bundle-playground.mjs`, which `npm run dev` and `npm run build` run (so `npm ci` at the root first). The
  result's column names are read from the query's RETURN (`src/playground/columns.ts`). The graph and the examples are
  run on SQLite by `test/2.Integration/website/PlaygroundExamples.spec.ts` at the root. Vite's dev server refuses a
  module from `public/`, so `astro.config.mjs` serves the bundle on it as it is; `npm run check:dev` (run by CI) checks
  that it does.
- `src/pages/store-layout/17.astro`: store layout `drivine:17` at `/store-layout/17/`, what it adds to a graph on
  Postgres and Oracle and how to ensure a graph an earlier release made. The releases before layout 18 end the error
  they give for a graph that lacks `<graph>_list_text` with its address, so it stays; a later layout gets a page of its own beside it.
- `src/pages/store-layout/18.astro`: store layout `drivine:18` at `/store-layout/18/`, what it adds to a graph on
  Postgres (`<graph>_to_float`) and Oracle (`<graph>_text_float`) and how to ensure a graph an earlier release made. All three
  libraries end the error they give for a graph that lacks `<graph>_to_float` or `<graph>_list_text` with its address, so it stays too.
- The docs are generated, not written here: `scripts/import-readmes.mjs` turns this repository's `docs/` into the
  TypeScript docs (`/ts/`), drivine-python's into the Python docs (`/py/`) and drivine4j's into the Kotlin & Java docs
  (`/jvm/`). Each library's `docs/` holds its guide a file to each `##` section (or to a `#` title), after
  `00-introduction.md`; a library with no `docs/` guide yet has its README read instead. Each `##` section is a page,
  and a long one a group of pages, one to each `###`. Change the docs by changing the libraries' `docs/`.
- `src/pages/[...slug].md.ts`: each docs page's markdown beside it, `/jvm/testing/` also as `/jvm/testing.md`: the title
  as its `#` heading and the body, without the sidebar, header or footer, each heading with its id on the page
  (`## Testing {#testing}`). Embabel Guide's search reads the Kotlin & Java docs this way, finding the pages from the
  sitemap and linking each result to its page and heading.

```bash
(cd .. && npm ci)  # the playground is bundled from Drivine's source and the root's packages
npm install
npm run dev        # imports the docs, then serves the site at localhost:4321
npm run build      # the same, into dist/
```

`npm run build` fetches drivine-python's and drivine4j's docs from GitHub, listing `docs/` through the contents API
(with `GITHUB_TOKEN`, if set) and fetching each file raw, or their READMEs where they have no `docs/` guide.
`DRIVINE_PYTHON_DOCS=<dir>` and `DRIVINE4J_DOCS=<dir>` read local `docs/` folders instead, and
`DRIVINE_PYTHON_README=<path>` and `DRIVINE4J_README=<path>` local READMEs.

The landing page's star counts, and the newest released train named under its installs (which also pins the hero's
three install commands and the Gradle line to the train's versions), are fetched from GitHub's API when the site is
built, with `GITHUB_TOKEN` if set: the train from liberation-data/drivine-release's `trains/<train>.json`, the newest
whose `released` is set. What can't be fetched is left out: the train's name goes, the installs are left unpinned, and
the Gradle line keeps `<version>`.
