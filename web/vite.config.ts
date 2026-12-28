import { execSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

function buildId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13);
  try {
    const sha = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    if (sha) return `${stamp}-${sha}`;
  } catch {
    // no commits yet
  }
  return stamp;
}

const BUILD_ID = buildId();

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

/** Stamps the hand-written service worker with the build id and the list of files to precache. */
function serviceWorker(): Plugin {
  let dist = join(import.meta.dirname, 'dist');
  return {
    name: 'wattwise-sw',
    apply: 'build',
    configResolved(config) {
      dist = resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const files = walk(dist)
        .map((f) => '/' + relative(dist, f).split('\\').join('/'))
        .filter((f) => f.startsWith('/assets/') || f.startsWith('/icons/') || f === '/manifest.webmanifest' || f === '/favicon.svg')
        .filter((f) => !f.endsWith('.map'));
      const swPath = join(dist, 'sw.js');
      const src = readFileSync(swPath, 'utf8')
        .replace('__BUILD_ID__', BUILD_ID)
        .replace('/*__PRECACHE__*/ []', JSON.stringify(['/index.html', ...files.sort()]));
      writeFileSync(swPath, src);
    },
  };
}

export default defineConfig({
  plugins: [react(), serviceWorker()],
  define: { __BUILD_ID__: JSON.stringify(BUILD_ID) },
  server: { port: 5173, strictPort: true },
  preview: { port: 4173 },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        // Stable vendor chunks: an app-only deploy leaves these cached on every device.
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('maplibre-gl')) return 'maplibre';
          if (id.includes('@firebase/firestore')) return 'firestore';
          if (id.includes('firebase')) return 'firebase';
          if (/node_modules\/(react|react-dom|react-router|scheduler)\//.test(id)) return 'react';
          return undefined;
        },
      },
    },
  },
});
