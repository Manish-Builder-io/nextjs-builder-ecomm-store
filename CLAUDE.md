# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repo is

A Next.js 15 (App Router, React 19, Tailwind 4) ecommerce storefront whose pages and content are driven by Builder.io. It doubles as a **Builder.io support/repro sandbox**: many files exist only to reproduce Builder bugs (`*Repro*` components, `src/app/variant-container-repro`, `src/app/private-pages/repro`, root-level `*-repro-results-*.json`, `RCA-*.md`, most of `scripts/`). Treat those as throwaway/diagnostic, not as app architecture.

## Commands

Node must be `>=22 <23`.

- `npm run dev` / `npm run build` / `npm start` — standard Next.js (`output: 'standalone'`, `trailingSlash: true`).
- `npm run lint` — ESLint flat config (`next/core-web-vitals` + `next/typescript`).
- `npm run test:unicode[:html|:validate|:all]` — `scripts/test-unicode.js`. This is the only "test" script; there is no unit-test framework.
- `npm install` runs `patch-package` (postinstall) to apply `patches/` to `@builder.io/widgets` (Carousel) and `@builder.io/dev-tools`. If you bump those packages, regenerate the patches.

Env (see `.env.example`): `NEXT_PUBLIC_BUILDER_API_KEY` (public), `BUILDER_PRIVATE_API_KEY` (server only), `NEXT_PUBLIC_SITE_URL`, `CONTENT_API_SECRET`, `REVALIDATE_SECRET`, `SLACK_WEBHOOK_URL`. Note the scripts in `scripts/` read `BUILDER_PRIVATE_KEY` (a `bpk-…` key), a different variable name from the app's `BUILDER_PRIVATE_API_KEY`.

## Architecture

**Builder is the source of truth; React is the fallback.** Every route tries to fetch a Builder entry first and falls back to a built-in React implementation when none is published, so any ecommerce route stays overridable from the Builder editor.

- `src/app/[...page]/page.tsx` — root catch-all. Resolves `urlPath` + locale, tries the `page` model then the `seo-pages` model (`PAGE_MODELS`), returns a real `notFound()` unless inside the Builder editor (`builder.*` query params), runs `resolveBuilderBindings`, and renders via `RenderBuilderContent`.
- `src/lib/builder-page.ts` — `getBuilderPage(urlPath, model, {locale})`: server-side `builder.get` with `includeRefs` + `enrich`, full targeting attributes; returns `null` on failure rather than throwing.
- `src/components/builder.tsx` (`RenderBuilderContent`) — client wrapper around `BuilderComponent`; imports `src/builder-registry.ts` for its side effects.
- `src/builder-registry.ts` and `src/builder-registry-commerce.ts` — **`"use client"` files that call `Builder.registerComponent` for every custom component** (inputs, defaults, nested inputs, validation) and `Builder.register("editor.settings", …)` for custom targeting attributes. New Builder-editable components must be added here. `builder-registry.ts` imports the commerce registry.
- `src/design-tokens/tokens.ts` + `TokensStyle.tsx` — Builder design tokens.

**Locale/targeting pipeline** (spans several files):
1. `src/middleware.ts` strips a leading URL locale (`/fr-FR/cart/` → rewrites to `/cart/`), sets `x-pathname` / `x-locale` request headers (always overwritten, never trusted from the client) and a `NEXT_LOCALE` cookie. This is why there is no `[locale]` route segment (it would shadow the root catch-all). The matcher must stay a literal (statically analyzed).
2. `src/i18n/config.ts` — `SUPPORTED_LOCALES` includes Builder's `"Default"` locale (not a valid BCP-47 tag; use `intlLocale()` for Intl), `URL_LOCALES` are only the prefixable ones, `LOCALE_META` holds currency/lang/label, `localizePath()` prefixes internal links.
3. `src/lib/targeting.ts` — server-only `getRequestLocale()` (URL header > cookie > default) and `getTargetingAttributes()` (locale, country, currency, device, …). These attribute names must match `customTargetingAttributes` registered in `builder-registry-commerce.ts`.

Localized Builder fields arrive as `@builder.io/core:LocalizedValue` objects; use `resolveLocalized` (`src/utils/format.ts`) and `normalizeProduct` (`src/lib/products.ts`) rather than reading fields directly.

**Commerce layer:** `CartContext` / `CustomerContext` (client contexts), `src/components/commerce/*` (PDP, cart, checkout, search, account, wishlist), product data comes from Builder `products` entries (`src/lib/products.ts`). Routes under `src/app/{products,cart,checkout,search,account,wishlist,collections,…}` are thin shells over those components with Builder overrides.

**API routes** (`src/app/api/*`): `content/create`, `revalidate`, `webhook`, `simple-webhook`, `notify-slack`. Internal routes are protected by `checkSecret()` in `src/lib/api-auth.ts` (`x-api-secret` header or `?secret=`; fails closed with 503 when the env var is unset). `webhook` walks Builder block trees containing localized text and calls the Builder Write API.

**`next.config.ts`:** wrapped in `BuilderDevTools()`; CSP `frame-ancestors` allows only self + builder.io (required for the visual editor iframe — don't add `X-Frame-Options`); `isolated-vm` is aliased out on the server; images only allow `cdn.builder.io` and `images.unsplash.com`.

## Builder gotchas learned here

- The Builder Admin API accepts a model field `regex` as a bare string but the Builder UI requires `{ pattern, options?, message? }`; a string makes the whole model list appear deleted (mobx-state-tree union error). `scripts/fix-field-regex.js` normalizes it (dry-run by default, `--apply` to write).
- The `builder.userAttributes` cookie read by Builder's SSR variants script must be written raw, not URL-encoded (see `variantContainerRepro` in middleware).
- Intermittent `fetching_relationship_failed` on enriched `query-v3` calls is documented in `RCA-fetching-relationship-failed.md` (transient `ECONNRESET` on enrichment sub-requests, not deleted content).
- `.cursor/mcp.json` wires the Builder content MCP server (needs `BUILDER_PRIVATE_KEY`).

## Scripts

`scripts/*.js|mjs` are standalone Node utilities against Builder's Admin/Write/Content APIs (list/repair/sync models, bulk content ops, asset upload, space cleanup). Run them directly (`node scripts/get-models.js [MODEL_ID]`); most are dry-run by default and take `--apply`/`--key`. Several are destructive (`delete-all-*`, `space-cleanup`) — read the header comment before running.
