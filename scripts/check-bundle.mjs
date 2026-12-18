/*
 * check-bundle.mjs - 打包前的工具链自检
 * ------------------------------------------------------------
 * 这个脚本存在的唯一理由：防止打出一个"装上就报错"的 vsix。
 *
 * 扩展的语言服务、SlyzFS 面板、本机运行面板全部依赖 bin/win32-x64
 * 下的三个文件。少任何一个，用户装完就是一片空白 + 一条找不到工具的
 * 提示——这正是最初版本犯过的错。所以把检查前移到打包环节，
 * 缺东西就直接失败，而不是让用户去发现。
 */

import { existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');
const bundleDir = path.join(projectRoot, 'bin', 'win32-x64');

/* 每个文件给一个最小合理体积：0 字节的空壳和文件缺失一样致命，
 * 但 existsSync 会让它蒙混过关。 */
const required = [
  { name: 'slyz3c.exe', minBytes: 100 * 1024 },
  { name: 'slyzhost.exe', minBytes: 200 * 1024 },
  { name: 'slyzfs2.slys', minBytes: 20 * 1024 }
];

let broken = 0;

for (const item of required) {
  const target = path.join(bundleDir, item.name);
  if (!existsSync(target)) {
    console.error(`  [MISSING] ${item.name}`);
    broken++;
    continue;
  }
  const size = statSync(target).size;
  if (size < item.minBytes) {
    console.error(`  [TOO SMALL] ${item.name} (${size} bytes < ${item.minBytes})`);
    broken++;
    continue;
  }
  console.log(`  [OK] ${item.name} (${size} bytes)`);
}

if (broken > 0) {
  console.error('');
  console.error('工具链不完整，拒绝打包。先执行：');
  console.error('  node scripts/bundle-tools.mjs --repo <SaylterOS 仓库路径>');
  console.error('');
  console.error('（需要在 SaylterOS 里先跑过 build.ps1 生成 build/ 下的产物）');
  process.exitCode = 1;
} else {
  /* 体积够大不代表功能对：曾经有一个 LSP 之前的 slyz3c.exe 就是
   * 大小正常、名字正确，装进包里却根本没有 lsp 子命令。
   * 这里再问一句，答不上来就不许打包。 */
  const compiler = path.join(bundleDir, 'slyz3c.exe');
  const probe = spawnSync(compiler, [], { encoding: 'utf8', windowsHide: true });
  const text = `${probe.stdout ?? ''}${probe.stderr ?? ''}`;
  if (!text.includes('slyz3c lsp')) {
    console.error('  [BROKEN] slyz3c.exe 不认识 lsp 子命令，语言服务无法启动');
    console.error('  请在 SaylterOS 里重新编译 slyz3c（build.ps1 会同时编 slyz3_lsp.c）');
    process.exitCode = 1;
  } else {
    console.log('  工具链完整且功能齐全，可以打包');
  }
}
