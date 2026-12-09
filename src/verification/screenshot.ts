// Screenshot checks (docs/verification.md, "Screenshots"): headless Chrome
// (your installed Google Chrome, driven by playwright-core) opens a page on
// the project's local site, runs a criterion's steps (fixed kinds: click,
// fill, select, check, wait, press; never a script), saves a full-page
// screenshot and returns the page's visible text, so orca can check the
// expected text is there and the old text is gone. It never leaves the
// site's origin: a step that navigates elsewhere stops the check.

import type { ScreenshotStep } from './criteria.ts';

export interface CaptureRequest {
  /** The page: the site's origin plus the criterion's path. */
  url: string;
  steps: readonly ScreenshotStep[];
  /** Where to save the PNG. */
  out: string;
  timeoutMs: number;
}

export interface CaptureResult {
  /** The visible text of the page after the steps (empty when it never loaded). */
  text: string;
  /** Saved even when a step failed, so you can see where it stopped. */
  saved: boolean;
  error?: string;
}

/** Takes one screenshot (injectable: tests pass a fake through OrcaContext.capture). */
export type Capture = (req: CaptureRequest) => Promise<CaptureResult>;

const describe = (st: ScreenshotStep): string => Object.entries(st).map(([k, v]) => `${k} ${String(v)}`).join(' ');

export const chromeCapture: Capture = async (req) => {
  const { chromium } = await import('playwright-core');
  const origin = new URL(req.url).origin;
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const each = Math.min(15_000, req.timeoutMs);
  let error: string | undefined;
  let saved = false;
  let text = '';
  try {
    const page = await (await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } })).newPage();
    page.setDefaultTimeout(each);
    const stayed = () => {
      if (new URL(page.url()).origin !== origin) throw new Error(`left ${origin} (now at ${page.url()})`);
    };
    try {
      await page.goto(req.url, { waitUntil: 'load', timeout: req.timeoutMs });
      stayed();
      for (const [i, st] of req.steps.entries()) {
        try {
          if ('click' in st) await page.click(st.click);
          else if ('fill' in st) await page.fill(st.fill, st.value);
          else if ('select' in st) await page.selectOption(st.select, st.value);
          else if ('check' in st) await page.check(st.check);
          else if ('wait' in st) await page.waitForSelector(st.wait, { state: 'visible' });
          else if ('press' in st) await page.keyboard.press(st.press);
          stayed();
        } catch (err) {
          throw new Error(`step ${i + 1} (${describe(st)}): ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`, { cause: err });
        }
      }
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
    } catch (err) {
      error = err instanceof Error ? err.message.split('\n')[0] : String(err);
    }
    try {
      await page.screenshot({ path: req.out, fullPage: true });
      saved = true;
      text = await page.innerText('body');
    } catch {
      // nothing rendered: the error above says why
    }
  } finally {
    await browser.close();
  }
  return { text, saved, ...(error ? { error } : {}) };
};

const squash = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** Which expected texts are missing and which absent ones show (case and spacing ignored). */
export function textChecks(text: string, expect: readonly string[] = [], absent: readonly string[] = []): { missing: string[]; present: string[] } {
  const page = squash(text);
  return { missing: expect.filter((t) => !page.includes(squash(t))), present: absent.filter((t) => page.includes(squash(t))) };
}
