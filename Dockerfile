# Lode, as a container.
#
# Three stages, so the image that serves the app carries neither the toolchain
# nor the dev dependencies. `next build` with `output: "standalone"` traces the
# modules the server actually reaches; nothing else is copied, which is why the
# runtime image cannot run tsx, vitest or Playwright even if something tried.
#
# There is deliberately no seeding, no migration and no build-time secret here.
# The schema creates itself on first connection, and every secret is read from
# the environment at request time — a secret baked into a layer is a secret in
# the registry.

# --- dependencies ----------------------------------------------------------
FROM node:22.23.4-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# `npm ci` against the committed lockfile. Not `npm install`: a build that can
# resolve a different tree from the one that was tested is not the same build.
RUN npm ci

# --- build -----------------------------------------------------------------
FROM node:22.23.4-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# Public identifiers only. NEXT_PUBLIC_* values are inlined into the browser
# bundle at build time, so they belong to the image and must never be a secret.
ARG NEXT_PUBLIC_SITE_URL
ARG NEXT_PUBLIC_META_PIXEL_ID
ARG NEXT_PUBLIC_GA_MEASUREMENT_ID
# The statutory identity, for the same reason and with the same caveat. These
# are printed on every page by the Companies Act 2006 s.82, so they are not
# secrets — and the public pages are prerendered at build, which is where they
# are read. Supplied at runtime as well; a page regenerates within its
# revalidate window either way, and passing them here removes the window after
# a fresh deploy in which a marketing page would say "identity has not been
# configured" to a seller. Nothing else about the company belongs here.
ARG COMPANY_LEGAL_NAME
ARG COMPANY_TRADING_NAME
ARG COMPANY_NUMBER
ARG COMPANY_PLACE_OF_REGISTRATION
ARG COMPANY_REGISTERED_OFFICE
ARG CONTACT_EMAIL
# The remaining footer disclosures — ICO registration (statutory, like the four
# above), plus the estate-agency disclosures and the contact details. All
# printed on the public pages, none a secret, so they are baked for the same
# prerender reason and still read from the VPS env at runtime.
ARG ICO_REGISTRATION
ARG AML_SUPERVISION
ARG REDRESS_SCHEME
ARG DATA_PROTECTION_CONTACT
ARG CONTACT_PHONE
ENV NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL \
    NEXT_PUBLIC_META_PIXEL_ID=$NEXT_PUBLIC_META_PIXEL_ID \
    NEXT_PUBLIC_GA_MEASUREMENT_ID=$NEXT_PUBLIC_GA_MEASUREMENT_ID \
    COMPANY_LEGAL_NAME=$COMPANY_LEGAL_NAME \
    COMPANY_TRADING_NAME=$COMPANY_TRADING_NAME \
    COMPANY_NUMBER=$COMPANY_NUMBER \
    COMPANY_PLACE_OF_REGISTRATION=$COMPANY_PLACE_OF_REGISTRATION \
    COMPANY_REGISTERED_OFFICE=$COMPANY_REGISTERED_OFFICE \
    CONTACT_EMAIL=$CONTACT_EMAIL \
    ICO_REGISTRATION=$ICO_REGISTRATION \
    AML_SUPERVISION=$AML_SUPERVISION \
    REDRESS_SCHEME=$REDRESS_SCHEME \
    DATA_PROTECTION_CONTACT=$DATA_PROTECTION_CONTACT \
    CONTACT_PHONE=$CONTACT_PHONE \
    NEXT_TELEMETRY_DISABLED=1
RUN npm run build

# --- runtime ---------------------------------------------------------------
FROM node:22.23.4-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0

# Never root. The app writes nothing to disk when DATABASE_URL is set, and when
# it is unset the file store's writes should fail loudly rather than persist to
# a container filesystem that vanishes on the next deploy.
RUN addgroup -g 1001 -S nodejs && adduser -u 1001 -S lode -G nodejs

COPY --from=build --chown=lode:nodejs /app/.next/standalone ./
COPY --from=build --chown=lode:nodejs /app/.next/static ./.next/static
COPY --from=build --chown=lode:nodejs /app/public ./public

USER lode
EXPOSE 3000

# The same endpoint the load balancer should use: 200 with the store reachable,
# 503 when it is not, so a broken instance is replaced rather than left serving.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
