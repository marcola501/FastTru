import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Zero-dependency production static bundler for Firebase Hosting (`dist/`).
 * - Copies ONLY public runtime assets (`index.html`, `css/`, `js/`) into `dist/` (V-08)
 * - Rewrites `./css/...` and `./js/...` in `dist/index.html` to root-absolute `/css/...` and `/js/...`
 *   so `/b/:slug` SPA rewrites load assets without any dynamic `<base href>` script (V-02)
 * - Verifies zero inline executable `<script>` blocks exist in `dist/index.html` for strict CSP
 */

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

function copyDirRecursive(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

export function buildPublicDist() {
  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });

  copyDirRecursive(path.join(ROOT_DIR, 'css'), path.join(DIST_DIR, 'css'));
  copyDirRecursive(path.join(ROOT_DIR, 'js'), path.join(DIST_DIR, 'js'));

  for (const staticFile of ['robots.txt', 'sitemap.xml']) {
    const srcFile = path.join(ROOT_DIR, staticFile);
    if (fs.existsSync(srcFile)) {
      fs.copyFileSync(srcFile, path.join(DIST_DIR, staticFile));
    }
  }

  const rawHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  const distHtml = rawHtml
    .replace(/href="\.\/css\//g, 'href="/css/')
    .replace(/src="\.\/js\//g, 'src="/js/');

  // Assert zero inline scripts (every <script> tag must have a src="..." attribute)
  const scriptTags = [...distHtml.matchAll(/<script\b([^>]*)>/gi)];
  for (const match of scriptTags) {
    if (!/\bsrc\s*=\s*["'][^"']+["']/i.test(match[1])) {
      throw new Error('CSP build violation: inline <script> tag detected in index.html');
    }
  }

  fs.writeFileSync(path.join(DIST_DIR, 'index.html'), distHtml, 'utf8');
  return DIST_DIR;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = buildPublicDist();
  console.log(`Built clean public bundle at ${out}`);
}
