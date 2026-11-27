/**
 * Files that hold keys (webui-rework M7 decision 8): the list with each file's state, a file's text with the sha of
 * its bytes, and a save of a new text checked against its kind and refused when the file changed since it was opened.
 */

import { Router, Request, Response } from 'express';
import { getAppStoreManager, StoreWriteError } from '../../bot/internalSetup/utils/appStoreManager';
import { keyFileOf, keyFileState, keyFilesOnDisk, parseKeyFileText } from '../../bot/internalSetup/utils/keyFiles';
import { FolderSyncError, writeErrorText } from '../../bot/internalSetup/utils/folderChain';
import { resolveDataBackend } from '../../utils/envLoader';
import { BotManager, inStoreWrite } from '../botManager';

const NOT_A_KEY_FILE = 'This is not a file that holds keys, so nothing was read or saved.';

export function createKeyFileRoutes(botManager: BotManager): Router {
  const router = Router();

  /** As the App Store routes: with no bot child, a Postgres bot first brings the App Store docs up to the rows. */
  const storeFirst = async (res: Response): Promise<boolean> => {
    if (resolveDataBackend() !== 'postgres') return true;
    const refused = await botManager.storeDocsFirst();
    if (!refused) return true;
    res.status(refused.status).json({ success: false, error: refused.error });
    return false;
  };

  const failed = (res: Response, error: unknown): void => {
    if (error instanceof StoreWriteError) {
      res.status(error.status).json({ success: false, error: error.message });
      return;
    }
    res.status(500).json({ success: false, error: error instanceof Error ? error.message : 'Unknown error' });
  };

  /** GET /api/keyfiles: the repository list and each credentials file, with its state; never a file's text. */
  router.get('/', async (_req: Request, res: Response) => {
    try {
      if (!(await storeFirst(res))) return;
      const files = keyFilesOnDisk().map(entry => ({
        path: entry.path,
        kind: entry.kind,
        ...(entry.module ? { module: entry.module } : {}),
        ...keyFileState(entry),
      }));
      res.json({ success: true, files });
    } catch (error) {
      failed(res, error);
    }
  });

  /** GET /api/keyfiles/file?path=: the text (null when there is no file) and the sha a save sends back. */
  router.get('/file', async (req: Request, res: Response) => {
    try {
      const entry = keyFileOf(req.query.path);
      if (!entry) return res.status(404).json({ success: false, error: NOT_A_KEY_FILE });
      if (!(await storeFirst(res))) return;
      const read = getAppStoreManager().readKeyFile(entry.file);
      res.json({ success: true, path: entry.path, kind: entry.kind, exists: read.text !== null, text: read.text, sha: read.sha });
    } catch (error) {
      failed(res, error);
    }
  });

  /** PUT /api/keyfiles/file { path, text, sha }: stores the text when it fits its kind and the file is still at sha. */
  router.put('/file', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { path?: unknown; text?: unknown; sha?: unknown };
    const entry = keyFileOf(body.path);
    try {
      if (!entry) return res.status(404).json({ success: false, error: NOT_A_KEY_FILE });
      if (typeof body.text !== 'string' || typeof body.sha !== 'string' || body.sha.length === 0) {
        return res.status(400).json({ success: false, error: 'A save needs the text and the sha the file was opened with; nothing was saved.' });
      }
      const parsed = parseKeyFileText(entry.kind, body.text);
      if ('error' in parsed) return res.status(400).json({ success: false, error: parsed.error });
      if (!(await storeFirst(res))) return;
      const sha = body.sha;
      await inStoreWrite(() => getAppStoreManager().writeKeyFileAwaited(entry.file, parsed.value, sha));
      res.json({ success: true, path: entry.path, message: `${entry.path} was saved.` });
    } catch (error) {
      if (error instanceof FolderSyncError) {
        res.status(500).json({ success: false, error: writeErrorText(entry!.path, error) });
        return;
      }
      failed(res, error);
    }
  });

  return router;
}
