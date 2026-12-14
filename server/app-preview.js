/**
 * @import { Express } from 'express'
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);
const ENTRY_VERSION = 'data-preview-version="1"';
const FALLBACK =
  '<!doctype html><html lang="ko"><meta charset="utf-8"><title>Beads</title><p>미리보기 파일을 확인하지 못했습니다. <a href="/">기존 화면으로</a></p></html>';

/** @param {Buffer} bytes */
function integrity(bytes) {
  return 'sha384-' + createHash('sha384').update(bytes).digest('base64');
}

/**
 * @param {string} template
 * @param {Buffer} script
 * @param {Buffer} style
 */
function page(template, script, style) {
  const js = '/next/main.bundle.js';
  const css = '/next/main.bundle.css';
  if (
    !template.includes(ENTRY_VERSION) ||
    !template.includes('src="' + js + '"') ||
    !template.includes('href="' + css + '"') ||
    !template.includes('id="preview-app"') ||
    !template.includes('href="/"') ||
    !script.length ||
    !style.includes('--preview-ready')
  ) {
    throw new Error('Invalid preview entry or assets');
  }
  return template
    .replace(
      'src="' + js + '"',
      'src="' + js + '" integrity="' + integrity(script) + '"'
    )
    .replace(
      'href="' + css + '"',
      'href="' + css + '" integrity="' + integrity(style) + '"'
    );
}

/**
 * Live and deployed entries use the same browser boundaries, including
 * unqualified browser APIs inside shared views.
 *
 * @param {string} app_dir
 * @param {boolean} minify
 */
export async function buildPreview(app_dir, minify) {
  const dir = path.join(app_dir, 'next');
  const template = await readFile(path.join(dir, 'index.html'), 'utf8');
  const { build } = await import('esbuild');
  const { outputFiles } = await build({
    entryPoints: [path.join(dir, 'main.js')],
    inject: [path.join(dir, 'browser.js')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
    minify,
    legalComments: 'none',
    outfile: path.join(dir, 'main.bundle.js')
  });
  const script = Buffer.from(
    outputFiles.find((file) => file.path.endsWith('.js'))?.contents ?? []
  );
  const style = Buffer.from(
    outputFiles.find((file) => file.path.endsWith('.css'))?.contents ?? []
  );
  return { html: page(template, script, style), script, style };
}

/**
 * A deployable set has a versioned HTML entry containing the integrity of
 * both files. Read it back before allowing the build to succeed.
 *
 * @param {string} app_dir
 * @param {string} target_dir
 */
export async function writePreview(app_dir, target_dir) {
  const result = await buildPreview(app_dir, true);
  const dir = path.join(target_dir, 'next');
  await mkdir(dir, { recursive: true });
  await Promise.all(
    [
      ['main.bundle.js.gz', result.script],
      ['main.bundle.css.gz', result.style],
      ['index.html.gz', Buffer.from(result.html)]
    ].map(async ([file, bytes]) =>
      writeFile(path.join(dir, String(file)), await gzip(bytes))
    )
  );
  await readPreview(dir);
}

/**
 * @param {string} dir
 */
async function readPreview(dir) {
  const [html, script, style] = await Promise.all(
    ['index.html', 'main.bundle.js', 'main.bundle.css'].map(async (name) =>
      gunzip(await readFile(path.join(dir, name + '.gz')))
    )
  );
  const entry = html.toString();
  if (
    !entry.includes(ENTRY_VERSION) ||
    !entry.includes(
      'src="/next/main.bundle.js" integrity="' + integrity(script) + '"'
    ) ||
    !entry.includes(
      'href="/next/main.bundle.css" integrity="' + integrity(style) + '"'
    ) ||
    !entry.includes('href="/"')
  ) {
    throw new Error('Mixed preview assets');
  }
  return entry;
}

/**
 * Only /next/ requires these files. A broken preview must never block
 * root startup or the shared readiness endpoint.
 *
 * @param {Express} app
 * @param {string} app_dir
 * @param {boolean} live
 */
export function registerPreview(app, app_dir, live) {
  const dir = path.join(app_dir, 'next');
  /** @type {Awaited<ReturnType<typeof buildPreview>> | undefined} */
  let current;
  app.get(['/next/', '/next/index.html'], async (_req, res) => {
    res
      .set('Cache-Control', 'no-store')
      .set(
        'Content-Security-Policy',
        "script-src 'self'; base-uri 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; img-src data:; media-src 'none'"
      )
      .type('html');
    try {
      if (live) {
        current = await buildPreview(app_dir, false);
        res.send(current.html);
      } else {
        res.send(await readPreview(dir));
      }
    } catch {
      res.status(503).send(FALLBACK);
    }
  });
  for (const type of ['js', 'css']) {
    const file = 'main.bundle.' + type;
    app.get('/next/' + file, async (req, res) => {
      res.set('Cache-Control', 'no-store').vary('Accept-Encoding').type(type);
      try {
        const compressed = req.acceptsEncodings('gzip') === 'gzip';
        if (live) {
          current ??= await buildPreview(app_dir, false);
          const bytes = type === 'js' ? current.script : current.style;
          if (compressed) {
            res.set('Content-Encoding', 'gzip').send(await gzip(bytes));
          } else {
            res.send(bytes);
          }
        } else {
          const bytes = await readFile(path.join(dir, file + '.gz'));
          if (compressed) {
            res.set('Content-Encoding', 'gzip').send(bytes);
          } else {
            res.send(await gunzip(bytes));
          }
        }
      } catch {
        res.status(503).end();
      }
    });
  }
  app.use('/next', (_req, res) => res.status(404).end());
}
