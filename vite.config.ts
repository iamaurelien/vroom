import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const pkg = JSON.parse(readFileSync(r('./package.json'), 'utf8')) as { version: string };
const API_TARGET = `http://127.0.0.1:${process.env.PORT ?? '8790'}`;

/**
 * Injects the precache list into the service worker after the build is written
 * (replaces the __PRECACHE_MANIFEST__ identifier in sw.js). Avoids a Workbox dependency.
 * Precached: every file in dist/web (bundle + public/) except sw.js, source maps and the public
 * tracking page (share.html has no URL of its own, so precaching it would fail the install);
 * index.html is cached as "/". The version is a hash of names + contents, so any change
 * yields a new cache name and the SW purges old caches on activate.
 */
function precacheManifest(): Plugin {
  return {
    name: 'precache-manifest',
    apply: 'build',
    writeBundle(options) {
      const outDir = options.dir ?? r('./dist/web');
      const files = readdirSync(outDir, { recursive: true, withFileTypes: true })
        .filter((d) => d.isFile())
        .map((d) => relative(outDir, join(d.parentPath, d.name)).split(sep).join('/'))
        .filter((f) => f !== 'sw.js' && f !== 'share.html' && !/^assets\/share-/.test(f) && !f.endsWith('.map'))
        .sort();
      const hash = createHash('sha256');
      for (const f of files) hash.update(f).update(readFileSync(join(outDir, f)));
      const manifest = {
        version: hash.digest('hex').slice(0, 12),
        urls: files.map((f) => (f === 'index.html' ? '/' : `/${f}`)),
      };
      const swPath = join(outDir, 'sw.js');
      const code = readFileSync(swPath, 'utf8');
      if (!code.includes('__PRECACHE_MANIFEST__')) this.error('sw.js: __PRECACHE_MANIFEST__ placeholder not found');
      writeFileSync(swPath, code.replace(/__PRECACHE_MANIFEST__/g, JSON.stringify(manifest)));
    },
  };
}

/** Dev only: serve share.html at /share/:id, as the API server does in production. */
function sharePageDev(): Plugin {
  return {
    name: 'share-page-dev',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (/^\/share\/[^/?]+(?:\?|$)/.test(req.url ?? '')) req.url = '/share.html';
        next();
      });
    },
  };
}

export default defineConfig({
  root: r('./src/web'),
  publicDir: r('./src/web/public'),
  oxc: { jsx: { runtime: 'automatic', importSource: 'preact' } },
  build: {
    outDir: r('./dist/web'),
    emptyOutDir: true,
    sourcemap: true,
    // Keep everything as files: CSP has no 'unsafe-inline' and no data: scripts.
    assetsInlineLimit: 0,
    rolldownOptions: {
      input: { main: r('./src/web/index.html'), share: r('./src/web/share.html'), sw: r('./src/sw/sw.ts') },
      output: {
        entryFileNames: (chunk) => (chunk.name === 'sw' ? 'sw.js' : 'assets/[name]-[hash].js'),
      },
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  plugins: [precacheManifest(), sharePageDev()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      // Anchor prefixes so module requests like /api.ts and /auth.ts are served by Vite, not proxied.
      '^/api(?:/|$)': API_TARGET,
      '^/auth(?:/|$)': API_TARGET,
      '^/healthz$': API_TARGET,
      '^/share/[^/]+/data$': API_TARGET,
    },
  },
});
