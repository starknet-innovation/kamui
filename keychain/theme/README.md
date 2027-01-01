# Kamui theme

Everything about how the keychain looks lives in a theme folder. The keychain's code never names
a colour, a font or a duration: `style.css` maps the page's elements to the custom properties
in `tokens.css`, and those properties are the theme's whole contract. Bring your own folder and
the keychain wears your design system; this folder is the reference theme that ships with it.

## Bring your own theme

A theme folder holds:

| File | Required | What it is |
|---|---|---|
| `tokens.css` | yes | The custom properties (the contract below), one `:root` block for the base theme and one `[data-theme='name']` block for each other theme |
| `fonts/*.woff2` | no | The fonts `tokens.css` names. Only files in this folder are served (`/theme/fonts/<name>.woff2`, names in lower-case letters, digits and hyphens); the page's Content Security Policy allows no other font origin |
| `tokens.json` | no | The same values in Kamui’s JSON token format. `bun scripts/theme-build.ts <folder>` writes `tokens.css` from it |

Point the keychain at it with two settings:

| Setting | Meaning | Default |
|---|---|---|
| `KAMUI_THEME_DIR` | The theme folder | `keychain/theme`, this one |
| `KAMUI_THEME` | Which theme in that folder the page wears: `auto` or any name `tokens.css` offers | `auto`, which follows the device's light or dark setting |

With the production image, mount the folder and set the variables:

```sh
docker run -v /srv/kamui-theme:/theme:ro -e KAMUI_THEME_DIR=/theme -e KAMUI_THEME=auto ...
```

Theme assets must be regular files. Symbolic links are allowed when they resolve inside
the theme folder.

A name that `tokens.css` does not offer falls back to `auto` with a warning in the log. An app
cannot choose the theme: the keychain is the user's page, not the app's.

## Two ways to write a theme

**Edit the JSON and build.** `tokens.json` uses Design Tokens Community Group naming for
groups, types, values and aliases. The Kamui format uses CSS strings for colors and raw CSS,
and accepts either `{ "value": 8, "unit": "px" }`-style dimension and duration objects or CSS
strings for those types. Convert values from generic design-token exports to these shapes
before building. The `starknet` group supplies palette aliases. The `dark` group defines
every token and is written to `:root`. The `light` group holds overrides.
Keys are the property names without `--k-`.

```sh
bun scripts/theme-build.ts            # writes keychain/theme/tokens.css
bun scripts/theme-build.ts /my/theme  # writes /my/theme/tokens.css from /my/theme/tokens.json
bun scripts/theme-build.ts --check    # exits 1 if tokens.css is stale
```

The unit test `theme-config.test.ts` fails if the bundled `tokens.css` is stale. The build
writes the light theme twice (as `[data-theme='light']` and under `prefers-color-scheme: light`
for `auto`) so you never do.

**Edit the CSS directly.** Fine too, for a folder without a JSON. Keep every property of the
contract in `:root`, add `[data-theme='name']` blocks for other themes, and write a
`[data-theme='auto']` copy under `@media (prefers-color-scheme: ...)` if you want `auto` to
switch.

A new theme is a new group in the JSON (or a new block in the CSS). No code changes: the server
reads the names from `tokens.css`. Names start with a lowercase ASCII letter and may
contain lowercase letters, digits and hyphens. `auto` is reserved for device preference.

## The contract

Every property below must be set in `:root`. A theme block may override any subset.

| Property | Type | Paints |
|---|---|---|
| `--k-bg` | color | Page background |
| `--k-surface` | color | Buttons and cards (sessions, contracts) |
| `--k-surface-2` | color | Disabled buttons, inline code chips, the confirm card |
| `--k-ink` | color | Body text |
| `--k-mute` | color | Secondary text, notes, table headers, the status line |
| `--k-line` | color | Hairlines: borders, table rules |
| `--k-line-strong` | color | Hover borders, the confirm card's edge |
| `--k-accent` | color | Links, focus rings, the first stop of the gradient |
| `--k-accent-2` | color | The second stop of the gradient |
| `--k-on-accent` | color | Text on a primary button |
| `--k-gradient` | image | Primary buttons, the session border light |
| `--k-ok`, `--k-ok-bg`, `--k-ok-line` | color | The green "Reviewed" box: text, background, border |
| `--k-warn`, `--k-warn-bg`, `--k-warn-line` | color | The yellow warning box |
| `--k-danger`, `--k-danger-bg`, `--k-danger-line` | color | The red error box |
| `--k-font-display` | font-family | Headings and the asking app's name |
| `--k-font-body` | font-family | Everything else |
| `--k-font-mono` | font-family | Addresses, hashes, calldata |
| `--k-weight-display` | font-weight | Heading weight |
| `--k-tracking-display` | length | Heading letter-spacing |
| `--k-radius-s`, `--k-radius-m`, `--k-radius-l` | length | Corners: small controls (reserved), buttons and cards, large sheets (reserved) |
| `--k-shadow` | shadow | Elevated cards |
| `--k-glow` | shadow | Under a primary button |
| `--k-dur-fast`, `--k-dur`, `--k-dur-slow` | time | Hover and press; most transitions; long entrances |
| `--k-ease`, `--k-spring` | easing | The standard curve; overshoot |
| `--k-backdrop` | image or `none` | The soft gradient behind the page |
| `--k-backdrop-opacity` | number | Its strength |

Also set `color-scheme` (`dark` or `light`) in each block so form controls and scrollbars match.
`prefers-reduced-motion` should zero the three durations; the build does it.

Names are stable: a release that renames or removes one says so in its notes. New properties
may be added with a fallback in `style.css`, so an older theme folder keeps working.

## What to keep in mind

- Text against its background at 4.5:1 or better in every theme, including each status colour
  against its box and `--k-on-accent` against the gradient. The approval popup is where people
  read amounts and addresses.
- Approve and Refuse must read as buttons and fit a popup about 480 px wide.
- Font files are loaded at server startup. The server disables caching so operators can
  replace a font under the same name on the next deployment.
- Copy, layout and the order of elements are the keychain's code, not the theme. The Starknet
  symbol at the top of the page is markup in `index.html`: do not recolour or redraw it, and add
  no Starknet Foundation logo without the Foundation's files.

## The reference theme

Two themes ship: `dark` (codename Threshold) and `light` (codename Misaki). Their colours and
typeface follow the Starknet Brand Guidelines 2023 (the brand book and logo kit linked from
starknet.io/media-kit): the Nebula gradient `#EC796B` to `#D672EF` as the accent, White Flare
`#FBFBFB` as the light background and the dark theme's text, Infinite Blue `#0C0C4F` as the light
theme's text, the Tier A and Tier B
supporting palette for status, and Inter as the typeface. The dark theme sits on near black
(`#0A0A0B`), like the home page of the docs. Status
colours are functional. The light theme darkens the accent and secondary text for contrast.
The variable WOFF2 fonts use the SIL Open Font License.
[Inter license](fonts/inter-OFL.txt) and [JetBrains Mono license](fonts/jetbrains-mono-OFL.txt).
