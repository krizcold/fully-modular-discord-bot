import fs from 'fs';
import { fileURLToPath } from 'url';
import type { El } from './jsxRig';

const API = fileURLToPath(new URL('../../src/webui/public/utils/api.js', import.meta.url));

interface Told { text: string; type: string; sticky: boolean }
export interface PageHelpers {
  answerLost: (err: unknown) => boolean;
  changeFailure: (err: unknown, done: string, look: string, failed?: string) => Told;
  showChangeFailure: (err: unknown, done: string, look: string, failed?: string) => void;
}

/** The helpers of the devs' page that a screen mounted alone (jsxRig) finds as globals: api.js's own, and ReadFailed's text and button without its hooks. */
export function pageHelpers(showToast: (...args: any[]) => unknown = () => undefined) {
  const own = new Function('showToast', `${fs.readFileSync(API, 'utf-8')}\nreturn { answerLost, changeFailure, showChangeFailure };`)(showToast) as PageHelpers;
  const ReadFailed = ({ text, onRetry, label = 'Try again', busy = false }: { text: string; onRetry: () => unknown; label?: string; busy?: boolean }): El => ({
    type: 'div', props: {}, children: [text, { type: 'button', props: { onClick: () => onRetry(), disabled: busy }, children: [label] }],
  });
  return { ...own, ReadFailed };
}
