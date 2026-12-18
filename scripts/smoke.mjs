/*
 * smoke.mjs - 后端契约冒烟测试
 * ------------------------------------------------------------
 * 这个脚本不启动 VS Code，只验证扩展所依赖的两个外部工具在真实参数下
 * 的行为是否与扩展的假设一致：
 *
 *   1. slyzhost fs 的 JSON 形状（ok / volumes / entries / error）
 *   2. slyzhost run 的流式输出与退出码语义
 *   3. slyz3c compile 的产物能被执行
 *
 * 之所以值得单独写：扩展里所有磁盘与运行逻辑都是"拼命令行 + 解析 JSON"，
 * 一旦某一侧改了字段名，编辑器里表现为"面板一片空白"，很难定位。
 *
 * 用法：
 *   node scripts/smoke.mjs --repo D:\Desktop\Ruanftrix\SaylterOS
 *   SAYLTEROS_ROOT=D:\... node scripts/smoke.mjs
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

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
  path.resolve(process.cwd(), '..', 'SaylterOS');

const paths = {
  slyz3c: path.join(repoRoot, 'build', 'slyz3c.exe'),
  slyzhost: path.join(repoRoot, 'build', 'slyzhost.exe'),
  module: path.join(repoRoot, 'build', 'slyzfs2.slys'),
  sample: path.join(repoRoot, 'samples', 'hello3.slyz3')
};

let passed = 0;
let failed = 0;

function check(name, condition, detail) {
  if (condition) {
    passed++;
    console.log(`  [PASS] ${name}`);
  } else {
    failed++;
    console.log(`  [FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function run(exe, argv, cwd) {
  return new Promise((resolve) => {
    execFile(
      exe,
      argv,
      { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
        resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' });
      }
    );
  });
}

async function parseJson(result, label) {
  const text = result.stdout.trim();
  if (text.length === 0) {
    throw new Error(`${label}: 没有 stdout（退出码 ${result.code}）${result.stderr.trim()}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${label}: stdout 不是合法 JSON：${text.slice(0, 200)}`);
  }
}

async function main() {
  console.log('SlyzCormin 后端契约冒烟测试');
  console.log('========================================');

  check('slyzhost.exe 存在', existsSync(paths.slyzhost), paths.slyzhost);
  check('slyz3c.exe 存在', existsSync(paths.slyz3c), paths.slyz3c);
  check('slyzfs2.slys 存在', existsSync(paths.module), paths.module);
  if (failed > 0) {
    console.log('\n缺少构建产物，请先在 SaylterOS 仓库里跑 build.ps1。');
    return 1;
  }

  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slyzcormin-smoke-'));
  const imagePath = path.join(workDir, 'smoke.img');
  const base = ['fs'];
  const common = ['--image', imagePath, '--module', paths.module];

  try {
    /* ---------- 卷命令 ---------- */
    const format = await run(paths.slyzhost, [...base, 'format', ...common, '--yes', '--sectors', '65536']);
    const formatJson = await parseJson(format, 'format');
    check('format 返回 ok', formatJson.ok === true, JSON.stringify(formatJson).slice(0, 200));
    check(
      'format 建出三个卷',
      Array.isArray(formatJson.volumes) && formatJson.volumes.length === 3,
      String(formatJson.volumes?.length)
    );

    const volumes = await run(paths.slyzhost, [...base, 'volumes', ...common]);
    const volumesJson = await parseJson(volumes, 'volumes');
    check('volumes 返回 ok', volumesJson.ok === true);
    check('volumes 挂载数为 3', volumesJson.mounted === 3, String(volumesJson.mounted));

    const cVolume = volumesJson.volumes?.find((item) => item.letter === 'C');
    check('C: 卷已挂载', cVolume?.mounted === true);
    check(
      'C: 卷有可用容量',
      typeof cVolume?.total_bytes === 'number' && cVolume.total_bytes > 0,
      String(cVolume?.total_bytes)
    );

    /* ---------- 目录与文件 ---------- */
    const mkdir = await run(paths.slyzhost, [...base, 'mkdir', ...common, '--path', 'smoke']);
    check('mkdir 成功', (await parseJson(mkdir, 'mkdir')).ok === true);

    const payload = 'SlyzCormin smoke payload 你好';
    const write = await run(paths.slyzhost, [
      ...base, 'write', ...common, '--path', 'smoke\\note.txt', '--text', payload
    ]);
    const writeJson = await parseJson(write, 'write');
    check('write 成功', writeJson.ok === true, JSON.stringify(writeJson).slice(0, 200));
    check(
      'write 字节数与内容一致',
      writeJson.bytes === Buffer.byteLength(payload, 'utf8'),
      `${writeJson.bytes} vs ${Buffer.byteLength(payload, 'utf8')}`
    );

    const list = await run(paths.slyzhost, [...base, 'list', ...common, '--path', 'smoke']);
    const listJson = await parseJson(list, 'list');
    check('list 找到 note.txt', Array.isArray(listJson.entries) && listJson.entries.length === 1);
    check('list 条目的名字正确', listJson.entries?.[0]?.name === 'note.txt');
    check('list 条目的类型是 file', listJson.entries?.[0]?.type === 'file');

    const readRaw = await run(paths.slyzhost, [
      ...base, 'read', ...common, '--path', 'smoke\\note.txt'
    ]);
    check('read 原样返回内容', readRaw.stdout === payload, JSON.stringify(readRaw.stdout.slice(0, 40)));

    const rename = await run(paths.slyzhost, [
      ...base, 'rename', ...common, '--path', 'smoke\\note.txt', '--to', 'smoke\\note2.txt'
    ]);
    check('rename 成功', (await parseJson(rename, 'rename')).ok === true);

    const remove = await run(paths.slyzhost, [
      ...base, 'remove', ...common, '--path', 'smoke\\note2.txt'
    ]);
    check('remove 成功', (await parseJson(remove, 'remove')).ok === true);

    const rmdir = await run(paths.slyzhost, [...base, 'rmdir', ...common, '--path', 'smoke']);
    check('rmdir 成功', (await parseJson(rmdir, 'rmdir')).ok === true);

    /* ---------- 错误路径 ---------- */
    const missing = await run(paths.slyzhost, [
      ...base, 'list', ...common, '--path', 'no-such-dir'
    ]);
    const missingJson = await parseJson(missing, 'list-missing');
    check('不存在的路径返回 ok:false', missingJson.ok === false);
    check(
      '错误对象带 error 字段',
      typeof missingJson.error === 'string' && missingJson.error.length > 0
    );

    /* ---------- 编译与运行 ---------- */
    if (existsSync(paths.sample)) {
      const outPath = path.join(workDir, 'hello.slyz');
      const compile = await run(paths.slyz3c, ['compile', paths.sample, '-o', outPath]);
      check('slyz3c 编译样例成功', compile.code === 0, compile.stderr.trim().slice(0, 200));
      check('编译产物存在', existsSync(outPath));

      if (existsSync(outPath)) {
        const executed = await run(paths.slyzhost, ['run', '--file', outPath, '--workroot', workDir]);
        check('run 退出码为 0', executed.code === 0, `code=${executed.code}`);
        check(
          'run 输出包含问候语',
          executed.stdout.includes('Hello, SLYZ v3!'),
          JSON.stringify(executed.stdout.slice(0, 120))
        );
      }
    } else {
      console.log(`  [SKIP] 找不到样例 ${paths.sample}`);
    }
  } catch (error) {
    failed++;
    console.log(`  [FAIL] 异常：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }

  console.log('========================================');
  console.log(`  PASS: ${passed}   FAIL: ${failed}`);
  return failed > 0 ? 1 : 0;
}

main().then((code) => {
  process.exitCode = code;
});
