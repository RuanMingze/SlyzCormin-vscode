/*
 * bundle-tools.mjs - 把宿主工具链复制进扩展的 bin 目录
 * ------------------------------------------------------------
 * SlyzCormin 是个"薄壳"扩展，真正的编译器与文件系统都在 SaylterOS
 * 仓库里。让每个新用户先 clone 那个仓库、装 MSYS2、跑一遍 build.ps1，
 * 只为了得到一个 190KB 的编译器，这个安装体验是不能接受的。
 *
 * 所以这里把三个产物随扩展一起发布：
 *   slyz3c.exe      编译器 + 语言服务器
 *   slyzhost.exe    宿主后端（SlyzFS 读写 + 本机运行）
 *   slyzfs2.slys    SlyzFS v2 本体（Slyz 语言写成的裸机模块）
 *
 * 合计约 700KB，代价可以忽略，换来的是"装上就能用"。
 *
 * 用法：
 *   node scripts/bundle-tools.mjs --repo D:\Desktop\Ruanftrix\SaylterOS
 *   SAYLTEROS_ROOT=D:\... node scripts/bundle-tools.mjs
 *
 * 产物会落在 bin/win32-x64/，并附带一份 MANIFEST.txt 记录来源提交，
 * 方便日后追问"这个二进制是哪版编的"。
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const value = argv[i + 1];
    if (value !== undefined && !value.startsWith('--')) {
      out[key] = value;
      i++;
    } else {
      out[key] = 'true';
    }
  }
  return out;
}

const args = parseArgs(process.argv);
const repoRoot =
  args.repo ??
  process.env.SAYLTEROS_ROOT ??
  path.resolve(projectRoot, '..', 'SaylterOS');

const artifacts = [
  { name: 'slyz3c.exe', source: path.join(repoRoot, 'build', 'slyz3c.exe') },
  { name: 'slyzhost.exe', source: path.join(repoRoot, 'build', 'slyzhost.exe') },
  { name: 'slyzfs2.slys', source: path.join(repoRoot, 'build', 'slyzfs2.slys') }
];

function readGitHead(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      windowsHide: true
    }).trim();
  } catch {
    return 'unknown';
  }
}

/* ============================================================
 * 能力探测
 * ------------------------------------------------------------
 * 这一步是被真事故逼出来的：build/ 里曾经躺着一个 LSP 之前的
 * slyz3c.exe，文件名对、体积也正常，于是被打进了包。用户装完
 * 语言服务一片空白，而构建脚本什么都没报。
 *
 * 结论：不能靠"文件存在"判断产物可用。必须实际问一句"你会不会
 * 这个功能"。slyz3c 无参数时把 usage 打到 stderr 并退出 2，
 * 所以这里同时收 stdout 与 stderr。
 * ============================================================ */

function probeCompiler(exe) {
  const result = spawnSync(exe, [], { encoding: 'utf8', windowsHide: true });
  const text = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (!text.includes('slyz3c lsp')) {
    return '这个 slyz3c 不认识 lsp 子命令（大概是 LSP 实现之前的旧产物）。请在 SaylterOS 里重新编译。';
  }
  return '';
}

function probeHostTool(exe) {
  const result = spawnSync(exe, ['version'], { encoding: 'utf8', windowsHide: true });
  const text = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (!text.includes('"ok": true')) {
    return `slyzhost version 没有返回正常结果（退出码 ${result.status}）：${text.slice(0, 160)}`;
  }
  if (!text.includes('SlyzFS v2')) {
    return '这个 slyzhost 不是 SlyzFS v2 版本（可能还链着已废弃的 v0.1 实现）。';
  }
  return '';
}

const probes = {
  'slyz3c.exe': probeCompiler,
  'slyzhost.exe': probeHostTool
};

async function main() {
  console.log('收集宿主工具链');
  console.log('========================================');
  console.log(`源仓库：${repoRoot}`);

  const missing = artifacts.filter((item) => !existsSync(item.source));
  if (missing.length > 0) {
    console.error('\n缺少以下产物，请先在 SaylterOS 仓库里跑 build.ps1：');
    for (const item of missing) {
      console.error(`  · ${item.source}`);
    }
    return 1;
  }

  const targetDir = path.join(projectRoot, 'bin', 'win32-x64');
  await fs.mkdir(targetDir, { recursive: true });

  const lines = [];
  let totalBytes = 0;
  let broken = 0;

  for (const item of artifacts) {
    const destination = path.join(targetDir, item.name);
    await fs.copyFile(item.source, destination);
    const stat = await fs.stat(destination);
    totalBytes += stat.size;
    lines.push(`${item.name}\t${stat.size} bytes`);

    /* 复制之后对**包里的那份**做能力探测，而不是对源文件：
     * 万一复制过程中被杀软截断，这里就能立刻发现。 */
    const probe = probes[item.name];
    if (probe !== undefined) {
      const problem = probe(destination);
      if (problem.length > 0) {
        console.error(`  [BROKEN] ${item.name}: ${problem}`);
        broken++;
        continue;
      }
    }

    console.log(`  [OK] ${item.name} (${stat.size} bytes)`);
  }

  const head = readGitHead(repoRoot);
  const manifest = [
    '# SlyzCormin 自带的宿主工具链',
    '#',
    '# 这些文件由 scripts/bundle-tools.mjs 从 SaylterOS 仓库复制而来，',
    '# 不要手工编辑。更新方式：在 SaylterOS 里重建，然后重新跑一次',
    '#   node scripts/bundle-tools.mjs --repo <SaylterOS 路径>',
    '',
    `source_repo: ${repoRoot}`,
    `source_commit: ${head}`,
    `bundled_at: ${new Date().toISOString()}`,
    '',
    ...lines
  ].join('\n');

  await fs.writeFile(path.join(targetDir, 'MANIFEST.txt'), manifest + '\n', 'utf8');

  console.log('========================================');
  console.log(`  写入 ${targetDir}`);
  console.log(`  合计 ${(totalBytes / 1024).toFixed(1)} KB，来源提交 ${head.slice(0, 12)}`);

  if (broken > 0) {
    console.error('');
    console.error('有产物未通过能力探测，拒绝完成打包。');
    console.error('请在 SaylterOS 仓库里重新跑 build.ps1，再重试。');
    return 1;
  }
  return 0;
}

main().then((code) => {
  process.exitCode = code;
});
