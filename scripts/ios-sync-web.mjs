#!/usr/bin/env node
// Copies the built web app (dist/) into the iOS project folder (ios/LiteDogeWallet/www).
// The Xcode project ships that folder as a bundle resource, and LocalWebServer.swift serves it.
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = resolve(root, 'dist');
const target = resolve(root, 'ios', 'LiteDogeWallet', 'www');

if (!existsSync(resolve(source, 'index.html'))) {
  console.error('dist/index.html is missing. Run "npm run build" first.');
  process.exit(1);
}

rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
cpSync(source, target, { recursive: true });

function walk(dir) {
  let files = 0;
  let bytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      const inner = walk(full);
      files += inner.files;
      bytes += inner.bytes;
    } else {
      files += 1;
      bytes += statSync(full).size;
    }
  }
  return { files, bytes };
}

const summary = walk(target);
console.log(`Copied web app to ios/LiteDogeWallet/www (${summary.files} files, ${Math.round(summary.bytes / 1024)} KB).`);
