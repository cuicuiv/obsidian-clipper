import { build } from 'esbuild';
import { mkdir, copyFile } from 'node:fs/promises';

const out = 'builds/clip-destination';
await mkdir(out, { recursive: true });
await build({ entryPoints: ['companion/destination/main.cjs'], bundle: true, platform: 'node', format: 'cjs', external: ['obsidian'], outfile: out + '/main.js' });
await copyFile('companion/destination/manifest.json', out + '/manifest.json');
