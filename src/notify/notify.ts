// Tells the human when a task needs them. macOS notification center via
// osascript; text is passed as argv (never interpolated into the script).
// Set ORCA_NO_NOTIFY=1 to disable (tests do this).

import { spawn } from 'node:child_process';
import type { Settings } from '../config/settings.ts';

export type Notifier = (title: string, message: string) => void;

export function macNotifier(settings: Settings): Notifier {
  return (title, message) => {
    if (!settings.notifications.macos || process.env.ORCA_NO_NOTIFY === '1' || process.platform !== 'darwin') return;
    const script = ['on run argv', 'display notification (item 2 of argv) with title (item 1 of argv)', 'end run'];
    const args = script.flatMap((line) => ['-e', line]);
    const child = spawn('osascript', [...args, title, message.slice(0, 200)], { stdio: 'ignore', detached: true });
    child.on('error', () => undefined);
    child.unref();
  };
}

export const silentNotifier: Notifier = () => undefined;
