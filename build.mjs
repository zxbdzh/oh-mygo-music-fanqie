// 把 src/index.js 与 openfanqie 打成一个 mygo 能加载的 ESM 文件。
// moejs 没有 Node 内置模块，node:crypto / node:zlib 走 src/shims。
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = dirname(fileURLToPath(import.meta.url));
const shim = (name) => resolve(root, 'src/shims', name);
const aliases = {
  'node:crypto': shim('crypto.js'),
  'node:zlib': shim('zlib.js'),
  'node:buffer': shim('buffer.js'),
};

await build({
  entryPoints: [resolve(root, 'src/index.js')],
  outfile: resolve(root, 'index.js'),
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2020',
  inject: [shim('buffer-global.js')],
  legalComments: 'inline',
  banner: {
    js: '// 由 build.mjs 从 src/ 生成，请勿直接修改。',
  },
  plugins: [
    {
      name: 'node-builtins',
      setup(b) {
        b.onResolve({ filter: /^node:/ }, (args) => {
          const path = aliases[args.path];
          if (!path) throw new Error('没有为 ' + args.path + ' 提供 shim');
          return { path };
        });
      },
    },
  ],
});
