import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import { build, type Plugin } from 'vite';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const isAdmin = (id: string) => /\/admin\/|[/@]simplewebauthn\//.test(id);

it('keeps the entry and all public lazy routes free of owner code', async () => {
  let inspected = false;
  const inspect: Plugin = {
    name: 'test-admin-isolation',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_options, output) {
        const chunks = Object.values(output).filter((item) => item.type === 'chunk');
        const entry = chunks.find((chunk) => chunk.isEntry);
        const admin = chunks.find((chunk) => chunk.facadeModuleId?.endsWith('/admin/page.tsx'));
        expect(entry).toBeDefined();
        expect(admin).toBeDefined();
        if (!entry || !admin) return;
        expect(entry.dynamicImports).toContain(admin.fileName);
        expect(admin.moduleIds.some((id) => id.includes('@simplewebauthn/browser'))).toBe(true);
        const checked = new Set<string>();
        function visit(file: string) {
          if (checked.has(file)) return;
          checked.add(file);
          const chunk = chunks.find((item) => item.fileName === file);
          if (!chunk) return;
          expect(chunk.moduleIds.filter(isAdmin), file).toEqual([]);
          for (const imported of chunk.imports) visit(imported);
          for (const dynamic of chunk.dynamicImports) {
            if (chunk !== entry || dynamic !== admin?.fileName) visit(dynamic);
          }
        }
        visit(entry.fileName);
        const html = output['index.html'];
        expect(html?.type).toBe('asset');
        if (html?.type === 'asset') expect(String(html.source)).not.toContain(admin.fileName);
        inspected = true;
      },
    },
  };
  await build({
    configFile: `${root}vite.config.ts`,
    logLevel: 'silent',
    plugins: [inspect],
    build: { write: false },
  });
  expect(inspected).toBe(true);
}, 30_000);

it('keeps the static post renderer and its optional author assets free of owner code', async () => {
  const { metafile } = await esbuild({
    entryPoints: [
      `${root}src/shared/render/post-page.ts`,
      `${root}src/web/author/author.ts`,
      `${root}src/web/author/author.css`,
    ],
    outdir: 'unused',
    platform: 'node',
    bundle: true,
    write: false,
    metafile: true,
  });
  expect(Object.keys(metafile.inputs).filter(isAdmin)).toEqual([]);
});
