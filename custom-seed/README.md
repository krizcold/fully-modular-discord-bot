# /app/custom/ - User Overlay

This directory mirrors the layout of `/app/src/`. Any file you place here
overrides the matching file under `/app/src/` when the bot stages its
working tree at `/app/build/`.

## How it works

The image holds its own compile of `/app/src/`. When the container is new
or its last build did not finish, `start.sh`:

1. Fills `/app/build/` from `/app/src/`, and `/app/dist/` from the image's
   compile.
2. Copies each file you added under `/app/custom/` to the same path in
   `/app/build/`. The files the image itself puts here, such as this one,
   are not copied.
3. Copies each installed App Store module from `/data/appstore-modules/`
   into `/app/build/bot/modules/<module>/`, replacing that whole folder.
   Any overlay file you placed under `bot/modules/<module>/` for an
   installed App Store module is discarded at this step.
4. Compiles `/app/build/` with TypeScript into `/app/dist/`, only when step
   2 or 3 copied something.

If a file cannot be read or copied, or the compile fails, the bot starts
from the image's compile without any of your files and without the App
Store modules (a bot whose data is in a Postgres database compiles the
modules back in when it starts). The container's log gives the reason, and
the next start of the container tries again.

## Rules

- File-level granularity. Drop a single `.ts` or `.json` here and only
  that one file gets overridden, except under an installed App Store
  module's folder (see step 3).
- Files that do not exist under `/app/src/` are still copied (additive
  overrides allowed), except under an installed App Store module's
  folder (see step 3).
- `bot/internalSetup/` is locked. Anything you put under
  `/app/custom/bot/internalSetup/` is silently ignored to keep the
  system stable.
- The web panel's scripts are built with the image, from `/app/src`. A
  `.jsx` or `.js` file under `webui/public/` that is part of a built
  script does not change the pages, and a page placed here that loads a
  script inline or from another site has that script blocked by the
  browser. Stylesheets, images and pages placed here still apply.
- This directory is never modified by the bot or the bot manager. It is
  yours.

## Dev modules

Place experimental modules under `/app/custom/modulesDev/<name>/`. They
load alongside AppStore modules but are managed entirely by you.
