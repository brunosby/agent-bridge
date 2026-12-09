import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

export function projectFolder(value: unknown): string {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('Choose an existing project folder.');
  try {
    const folder = fs.realpathSync.native(value);
    if (fs.statSync(folder).isDirectory()) return folder;
  } catch {
    /* Report a missing or inaccessible folder consistently. */
  }
  throw new Error('Choose an existing project folder.');
}

export function recentFolders(conversations: { workDir: string | null }[]) {
  const seen = new Set<string>();
  const folders: string[] = [];
  for (const { workDir } of conversations) {
    try {
      const folder = projectFolder(workDir);
      const key = process.platform === 'win32' ? folder.toLowerCase() : folder;
      if (!seen.has(key)) folders.push(folder);
      seen.add(key);
    } catch {
      /* Past projects may have moved. */
    }
  }
  return folders;
}

// Kept in memory until the authenticated page answers; never part of a transcript.
export let folderRequest: { id: string; folder: string } | undefined;
export function requestFolder(value: unknown) {
  folderRequest = { id: randomUUID(), folder: projectFolder(value) };
}
export function takeFolderRequest(id: unknown) {
  if (!folderRequest || folderRequest.id !== id) throw new Error('This folder request is no longer current.');
  const { folder } = folderRequest;
  folderRequest = undefined;
  return folder;
}
let choosing = false;
const run = promisify(execFile);
async function windowsFolderPicker() {
  const script = `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    Add-Type -AssemblyName System.Windows.Forms
    $owner = New-Object System.Windows.Forms.Form
    $picker = New-Object System.Windows.Forms.FolderBrowserDialog
    try {
      $owner.TopMost = $true
      $owner.ShowInTaskbar = $false
      $owner.Opacity = 0
      $owner.Show()
      # The server runs hidden, so Windows ignores the first window state and keeps this process in the
      # background: the initial TopMost does not stick and the dialog opens behind the browser.
      # Setting TopMost again on the shown owner makes the owned dialog appear above other windows.
      $owner.TopMost = $false
      $owner.TopMost = $true
      $owner.Activate()
      $picker.Description = 'Choose the project folder'
      if ($picker.ShowDialog($owner) -eq 'OK') { [Console]::Write($picker.SelectedPath) }
    } finally { $picker.Dispose(); $owner.Dispose() }`;
  const exe = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await run(exe, ['-STA', '-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, encoding: 'utf8' });
  return stdout || null;
}
export async function chooseFolder(pick = windowsFolderPicker, platform = process.platform) {
  if (platform !== 'win32') throw new Error('Enter the project folder path on this platform.');
  if (choosing) throw new Error('A folder picker is already open.');
  choosing = true;
  try {
    return { folder: await pick() };
  } finally {
    choosing = false;
  }
}
