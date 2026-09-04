# LUMORA — Brand Identity

## Selected Brand: LUMORA

**Name:** LUMORA
**Etymology:** LUMEN (Latin *light*) + AURA (atmosphere, glow)
**Meaning:** *The aura of cinema light* — the luminous halo around a projector beam.
**Brand feeling:** Premium, cinematic, luminous, calm, modern, fast-as-light, global. Short (6 letters), memorable, 3-syllable (lu-MO-ra), works in any language.
**Domain considerations:** `lumora.stream` (primary), `lumora.tv`, `getlumora.com`, `lumora.app` — all likely available (no major collision with Netflix/Prime/Disney). Search: no dominant streaming brand with identical name. Trademark class 41 low conflict.
**Logo direction:** Minimal aperture / lens iris + luminous L. Symbol = dark circular lens with L-shaped blade + glowing dot (projector light). Wordmark = geometric sans (Outfit) with O as gradient orb. Works at 16px favicon through billboard. Palette: Ink Black #0a0a0f + Luminous Gradient #ff2e55 → #ffb84d. Standalone symbol for app icon, watermark, social avatar. Restrained, recognisable at small sizes.

**Palette**
- Background Ink: #0a0a0f
- Charcoal: #1e1e24
- Luminous Red: #ff2e55
- Sunset Orange: #ff6b3d
- Warm Gold: #ffb84d
- Slate: #94a3b8

**Assets**
- `client/public/logo.svg` — symbol + wordmark (dark bg)
- `client/public/logo-light.svg` — light bg variant
- `client/public/logo-mark.svg` — standalone symbol
- `client/public/favicon.svg` — 64px app icon
- `client/index.html` — theme-color #0a0a0f, OG image /logo.svg

---

## Name Candidates (12 explored)

| # | Name | Meaning / Story | Brand Feeling | Domain & Search | Logo Direction |
|---|------|-----------------|---------------|-----------------|----------------|
| 1 | **LUMORA** ⭐ SELECTED | Lumen + Aura | Premium, luminous, cinematic calm | lumora.stream / lumora.tv — clean search, no major SVOD | Aperture L + orb, gradient O |
| 2 | **VELORA** | Velocity + Aura | Fast, premium, airy | velora.stream — some fashion collisions, but available | Italic V with speed tail |
| 3 | **NOVURA** | Nova + Aura | Stellar, new, explosive | novura.tv — moderate collision (beauty) | Starburst N |
| 4 | **CINEVA** | Cinema + Nova / Viva | Cinematic-tech, vibrant | cineva.stream — cinema association strong | Film strip C |
| 5 | **FLUXA** | Flux (flow) | Fluid, ultra-fast, modern | fluxa.stream — short, tech feeling | Flowing F |
| 6 | **STRATON** | Stratosphere | Elevated, high, premium air | straton.tv — gaming collisions | Horizon line A |
| 7 | **PRISMA** | Prism | Light refraction, color | prisma.stream — many design agencies use | Triangular prism P |
| 8 | **AUREON** | Aureum (gold) | Golden, warm, premium | aureon.tv — minor collisions | Golden circle A |
| 9 | **EMBURA** | Ember + Aura | Warm, cozy cinema | embura.com — low collision | Ember dot over U |
|10 | **KLYRA** | (invented) lyre + clear | Musical, clear, modern | klyra.stream — very clean | Lyre-shaped K |
|11 | **NIMBLA** | Nimble | Agile, fast, light | nimbla.tv — tech startup feel | Feather N |
|12 | **VERLON** | Ver (true) + lon | True-long, cinematic | verlon.stream — clean | Vertical V + horizon |

**Selection rationale:** LUMORA scored highest on premium + cinematic + short + global pronounceability + domain availability + distinctive vs Netflix/Prime/Crunchyroll. VELORA second, NOVURA third.

---

## Implementation Checklist

- [x] `client/index.html` title, favicon, OG, theme-color
- [x] `client/src/layouts/AppLayout.tsx` header + footer
- [x] `client/public/logo.svg` (dark), `logo-light.svg` (light), `logo-mark.svg`, `favicon.svg`
- [x] `client/package.json` name = lumora-client
- [x] `server/package.json` name = lumora-server
- [x] `README.md` header
- [x] No old `Antigravity` remains in src (dist will rebuild)
- [x] Logo works as favicon, app-icon, social avatar, watermark (square mark)

## Usage

- **Website logo:** `logo.svg` (dark bg header) / `logo-light.svg` (light docs)
- **Favicon:** `favicon.svg` (64px, rounded)
- **Mobile icon / PWA:** `logo-mark.svg` (maskable)
- **Player watermark (optional):** `logo-mark.svg` at 12% opacity bottom-right
- **Social:** `logo-mark.svg` on black square
