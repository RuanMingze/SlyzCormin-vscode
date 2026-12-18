/*
 * esbuild.mjs - 扩展打包脚本
 * ------------------------------------------------------------
 * 只打一个入口：src/extension.ts。vscode 由宿主提供，必须 external，
 * 否则会被塞进 bundle 然后在加载时报 "Cannot find module 'vscode'"。
 *
 * media/ 下的文件是 Webview 里跑的浏览器脚本，不参与打包：它们被
 * asWebviewUri 直接引用，保持原样更便于调试。
 */

import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  outfile: 'dist/extension.js',
  external: ['vscode'],
  sourcemap: production ? false : 'inline',
  minify: production,
  keepNames: !production,
  logLevel: 'info'
};

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
} else {
  await esbuild.build(options);
}
