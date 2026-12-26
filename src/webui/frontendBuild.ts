// src/webui/frontendBuild.ts

import express, { Express, NextFunction, Request, Response } from 'express';
import * as fs from 'fs';
import * as path from 'path';

// The package root's webui-built folder, the same from src/webui, dist/webui and /app/dist/webui.
export const BUILT_DIR = path.resolve(__dirname, '..', '..', 'webui-built');

/** The files scripts/buildFrontend.cjs writes. admin.js is the devs' page. */
export const BUILT_FILES = ['assets/vendor.js', 'assets/guild.js', 'admin.js'];

export const MISSING_BUILD_MESSAGE =
  'The web panel\'s scripts are not built. Run "npm run build:webui" in the bot\'s folder and reload this page. In Docker, rebuild the image.';

export function missingBuiltFiles(builtDir: string): string[] {
  return BUILT_FILES.filter(file => !fs.existsSync(path.join(builtDir, file)));
}

/** The built scripts the member page loads. */
export function missingMemberFiles(builtDir: string): string[] {
  return missingBuiltFiles(builtDir).filter(file => file.startsWith('assets/'));
}

/** The built scripts the devs' page loads. */
export function missingDevFiles(builtDir: string): string[] {
  return missingBuiltFiles(builtDir).filter(file => file !== 'assets/guild.js');
}

const MEMBER_PAGE = /^\/guild(?:\/|$)/i;
const MEMBER_API = /^\/guild\/api(?:\/|$)/i;

/** Before the member page shell: it answers 503 with the build command while a member script is absent. */
export function requireFrontendBuild(builtDir: string): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    if (req.method !== 'GET' || !MEMBER_PAGE.test(req.path) || MEMBER_API.test(req.path) || missingMemberFiles(builtDir).length === 0) {
      next();
      return;
    }
    res.status(503).type('text/plain').send(MISSING_BUILD_MESSAGE);
  };
}

export const MISSING_BUILD_LOG =
  '[WebUI] The member page\'s scripts are not built: the member page answers 503 until "npm run build:webui" has run (in Docker, rebuild the image).';

/** The built scripts under /assets/ as static files, then the missing-build answer for the member page. */
export function mountFrontendBuild(app: Express, builtDir: string): void {
  app.use('/assets', express.static(path.join(builtDir, 'assets'), {
    setHeaders: (res) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
    }
  }));
  app.use(requireFrontendBuild(builtDir));
}
