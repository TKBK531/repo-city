# 🏙️ Repo City

**See any GitHub repository as a 3D city.** Paste a repo link and explore it: folders become districts, files become buildings, and the shape of the skyline tells you where the code lives.

**Live demo:** https://tkbk531.github.io/repo-city/ &nbsp;·&nbsp; try it on a repo: https://tkbk531.github.io/repo-city/?repo=pallets/flask

No backend, no build step, no install. It's static HTML and JavaScript that talks to the GitHub API straight from your browser.

## How to read the city

| In the city | Means |
|---|---|
| District (flat plate) | A folder. Nested folders are nested districts. |
| Building | A file. |
| Height | File size, or how often the file changed (churn). |
| Color | File type by default, or folder, size, tests vs. source, age, author, or diff. |

Hover for a name, click a building for details and a link to the file, click a district to zoom in. Press `/` to search files and folders.

## Features

- **Color modes:** file type, top-level folder, size, tests vs. source, age, author, and diff.
- **Layouts:** treemap by size, or A–Z rows that keep folders in alphabetical order.
- **Search and zoom:** find any file or folder, and the camera flies to it.
- **Filters:** hide lockfiles, images/fonts/archives, vendored or build folders, or tests; or show a single language.
- **History:** read the last N commits to unlock churn heights, age and author colors.
- **Build animation:** a loading sequence while the repo is fetched, then districts spread out and buildings rise into place.
- **Time-lapse:** tick **⏱ Time-lapse** next to *Build city* to replay the repo growing commit by commit once the city is built. Files touched by the current commit flash white. Because it spends GitHub API requests, ticking it opens a warning showing how many requests you have left and lets you choose how many commits to read.
- **Import lines:** arcs between files that import each other (JavaScript, TypeScript, Python).
- **Compare:** put two repos, or two branches of one repo, side by side with a diff coloring.
- **Roads and lots:** every file sits on a sidewalk lot, streets run between lots and districts, and busy roads get dashed lane markings.
- **Realistic buildings:** footprints stay close to square (no needles or planks), very tall towers need a wide base, wide buildings get a stepped crown, and walls have glass panes.
- **Night mode:** the sky and lights fade smoothly between day and night while the windows light up; optional traffic runs on the busiest folders.
- **Fly-through:** first-person mode with `WASD`, mouse look, `Space`/`C` for up and down, `Shift` to go faster.
- **Share:** download a PNG, copy a link, or copy an iframe plus README badge.

## Share links

Everything is encoded in the URL, so a view can be shared as a link:

```
?repo=owner/name        repository
&ref=main               branch (optional)
&compare=owner/other@branch   second city (optional)
&color=folder           type | folder | size | test | diff
&layout=ordered         treemap (default) | ordered
&night=1  &traffic=1    optional looks
&embed=1                hide the UI, for iframes
```

Embed it in a page:

```html
<iframe src="https://tkbk531.github.io/repo-city/?repo=pallets/flask&embed=1"
        width="800" height="520" style="border:0;border-radius:12px"></iframe>
```

## Rate limits and tokens

The app uses GitHub's REST API without a server, so the unauthenticated limit of **60 requests per hour** applies.

| Action | Cost |
|---|---|
| Build a city | 1–2 requests |
| Compare | 1–2 requests |
| Load history / time-lapse | 1 request per commit read (you choose 20–200) |
| Import lines | 0 (reads raw file contents) |

Paste a [personal access token](https://github.com/settings/tokens) into the token box for 5,000 requests per hour and access to your private repos. The token is kept in memory only; it is never stored or put in the URL.

## Limitations

- History features (churn, age, author, time-lapse) apply to the first city and only cover the commits you loaded.
- Import lines scan the 250 largest JS/TS/Python files and only show links between files inside the repo, not package imports.
- GitHub truncates the file tree of very large repositories, so those cities are partial (the app tells you when this happens).
- The README badge is a link, not a live image of the city, since that would need a server.

## Run locally

ES modules need to be served over HTTP (opening `index.html` directly won't work):

```bash
git clone https://github.com/TKBK531/repo-city.git
cd repo-city
python -m http.server 8000
```

Then open http://localhost:8000.

## Deploy your own

1. Fork or clone this repo.
2. In **Settings → Pages**, choose **Deploy from a branch**, then `main` and `/ (root)`.
3. Visit `https://<your-username>.github.io/<repo-name>/`.

## Project structure

```
index.html   page, styles and controls panel
app.js       3D scene, color modes, overlays, interaction, sharing
gh.js        GitHub API: repo tree, commit history, import graph
layout.js    folder hierarchy, treemap and A–Z layouts
```

[three.js](https://threejs.org/) is loaded from a CDN, so there is nothing to install.

## License

MIT, see [LICENSE](LICENSE).
