/**
 * 通过依赖注入检查并更新 autowsgr。
 */
import * as path from 'path';
import * as fs from 'fs';
import { exec, execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { MANAGED_AUTOWSGR_REQUIREMENT } from './backendRequirement';
import {
  buildBackendRuntimeContractProbeLines,
} from './backendContractProbe';
import {
  BACKEND_RUNTIME_REQUIREMENTS,
  buildDependencyProbeLines,
  buildDistributionLookupLines,
} from './dependencies';
import { hasLegacyOcrPackages, hasPinnedManagedBackend, migrateManagedSite } from './managedSite';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
const BACKEND_BUILD_REQUIREMENTS = ['hatchling>=1.27', 'hatch-vcs'];

export interface AutoUpdateDeps {
  sendProgress: (msg: string) => void;
  getTempDir: () => string;
  appRoot: () => string;
  localSitePackages: () => string;
  pipEnv: () => NodeJS.ProcessEnv;
  ensurePip: (pythonCmd: string) => Promise<boolean>;
}

/** 生成依赖安装参数，调用方只传入检查后确认需要处理的包。 */
export function buildBackendRuntimeInstallArgs(
  targetDir: string,
  requirements: readonly string[] = BACKEND_RUNTIME_REQUIREMENTS,
): string[] {
  return [
    '-m', 'pip', 'install',
    '--upgrade',
    '--target', targetDir,
    '--no-deps',
    '-i', 'https://pypi.tuna.tsinghua.edu.cn/simple',
    ...requirements,
  ];
}

/** 元数据探测失败时才使用 pip 自身的完整依赖解析。 */
function buildRequirementFallbackArgs(
  targetDir: string,
  requirements: readonly string[],
): string[] {
  return [
    '-m', 'pip', 'install',
    '--upgrade',
    '--upgrade-strategy', 'only-if-needed',
    '--target', targetDir,
    '-i', 'https://pypi.tuna.tsinghua.edu.cn/simple',
    ...requirements,
  ];
}

/** 生成依赖版本探测脚本，递归检查传递依赖和 extras。 */
export function buildRequirementProbeScript(
  targetDir: string,
  requirements: readonly string[],
  includeBackendRequirements = false,
): string {
  return [
    'import json',
    'from importlib import metadata',
    'from pip._vendor.packaging.requirements import Requirement',
    ...buildDistributionLookupLines(targetDir),
    `roots = ${JSON.stringify(requirements)}`,
    ...(includeBackendRequirements
      ? [
          'try:',
          '    roots.extend(_distribution("autowsgr").requires or [])',
          'except metadata.PackageNotFoundError:',
          '    pass',
        ]
      : []),
    'unsatisfied = []',
    'visited = set()',
    'def applies(requirement, active_extras):',
    '    if requirement.marker is None:',
    '        return True',
    '    environments = [{"extra": ""}]',
    '    environments.extend({"extra": extra} for extra in active_extras)',
    '    return any(requirement.marker.evaluate(env) for env in environments)',
    'def install_text(requirement):',
    '    extras = ""',
    '    if requirement.extras:',
    '        extras = "[" + ",".join(sorted(requirement.extras)) + "]"',
    '    if requirement.url:',
    '        return f"{requirement.name}{extras} @ {requirement.url}"',
    '    return f"{requirement.name}{extras}{requirement.specifier}"',
    'pending = [(raw, set()) for raw in roots]',
    'while pending:',
    '    raw, active_extras = pending.pop()',
    '    requirement = Requirement(raw)',
    '    if not applies(requirement, active_extras):',
    '        continue',
    '    key = (',
    '        requirement.name.lower(),',
    '        str(requirement.specifier),',
    '        requirement.url or "",',
    '        tuple(sorted(requirement.extras)),',
    '    )',
    '    if key in visited:',
    '        continue',
    '    visited.add(key)',
    '    try:',
    '        installed = _distribution(requirement.name)',
    '    except metadata.PackageNotFoundError:',
    '        unsatisfied.append(install_text(requirement))',
    '        continue',
    '    if requirement.specifier and not requirement.specifier.contains(',
    '        installed.version, prereleases=True',
    '    ):',
    '        unsatisfied.append(install_text(requirement))',
    '        continue',
    '    for child in installed.requires or []:',
    '        pending.append((child, set(requirement.extras)))',
    'print(json.dumps(list(dict.fromkeys(unsatisfied))))',
  ].join('\n');
}

/** 返回真正缺失或版本不兼容的依赖，探测失败时返回 null。 */
async function findUnsatisfiedRequirements(
  pythonCmd: string,
  deps: AutoUpdateDeps,
  requirements: readonly string[],
  includeBackendRequirements = false,
): Promise<string[] | null> {
  const scriptPath = path.join(
    deps.getTempDir(),
    `autowsgr_requirement_probe_${Date.now()}.py`,
  );
  try {
    fs.writeFileSync(
      scriptPath,
      buildRequirementProbeScript(
        deps.localSitePackages(),
        requirements,
        includeBackendRequirements,
      ),
      'utf-8',
    );
    const { stdout } = await execAsync(
      `"${pythonCmd}" "${scriptPath}"`,
      { windowsHide: true, timeout: 30000, env: deps.pipEnv() },
    );
    const result: unknown = JSON.parse(stdout.trim());
    return Array.isArray(result)
      ? result.filter((item): item is string => typeof item === 'string')
      : null;
  } catch {
    return null;
  } finally {
    try { fs.unlinkSync(scriptPath); } catch { /* 忽略清理失败。 */ }
  }
}

/** 执行 pip 并将输出转发到安装日志。 */
async function runPip(
  pythonCmd: string,
  args: string[],
  deps: AutoUpdateDeps,
): Promise<number> {
  return new Promise<number>((resolve) => {
    const proc = spawn(pythonCmd, args, {
      cwd: deps.appRoot(),
      windowsHide: true,
      stdio: 'pipe',
      env: deps.pipEnv(),
    });
    proc.stdout?.on('data', (data: Buffer) => {
      for (const line of data.toString().split('\n')) {
        if (line.trim()) deps.sendProgress(line.trim());
      }
    });
    proc.stderr?.on('data', (data: Buffer) => {
      for (const line of data.toString().split('\n')) {
        if (line.trim()) deps.sendProgress(line.trim());
      }
    });
    proc.on('close', code => resolve(code ?? 1));
    proc.on('error', () => resolve(1));
  });
}

type RequirementEnsureResult = 'ready' | 'probe-failed' | 'install-failed';

/** 分轮补齐依赖，每轮只安装探测器确认不满足的包。 */
async function ensureRequirements(
  pythonCmd: string,
  deps: AutoUpdateDeps,
  requirements: readonly string[],
  includeBackendRequirements = false,
): Promise<RequirementEnsureResult> {
  const targetDir = deps.localSitePackages();
  for (let round = 0; round < 16; round += 1) {
    const missing = await findUnsatisfiedRequirements(
      pythonCmd,
      deps,
      requirements,
      includeBackendRequirements,
    );
    if (missing === null) return 'probe-failed';
    if (missing.length === 0) return 'ready';

    deps.sendProgress(`正在安装必要依赖: ${missing.join(', ')}`);
    const code = await runPip(
      pythonCmd,
      buildBackendRuntimeInstallArgs(targetDir, missing),
      deps,
    );
    if (code !== 0) return 'install-failed';
  }
  return 'install-failed';
}

/** 生成 managed 后端更新参数，确保自动更新不会改装 PyPI 裸包。 */
export function buildManagedAutowsgrUpdateArgs(
  targetDir: string,
  forceInstall = false,
): string[] {
  return [
    '-m', 'pip', 'install',
    '--upgrade',
    ...(forceInstall ? ['--force-reinstall'] : []),
    '--target', targetDir,
    '--no-build-isolation',
    '--no-deps',
    '-i', 'https://pypi.tuna.tsinghua.edu.cn/simple',
    MANAGED_AUTOWSGR_REQUIREMENT,
  ];
}

/** 全量解析时也要安装 GUI 自己的依赖，WSG-NCC 不随后端 wheel 分发。 */
function buildManagedDependencyRepairArgs(targetDir: string): string[] {
  return [
    '-m', 'pip', 'install',
    '--upgrade',
    '--target', targetDir,
    // 传递依赖可能只有 sdist，应允许它们使用各自声明的构建环境。
    '-i', 'https://pypi.tuna.tsinghua.edu.cn/simple',
    ...BACKEND_RUNTIME_REQUIREMENTS,
    MANAGED_AUTOWSGR_REQUIREMENT,
  ];
}

interface ManagedProbe {
  version: string | null;
  missing: string[];
  ready: boolean;
}

/** 在独立进程复核实际加载的代码和依赖，不允许旧目录替临时目录补包。 */
async function probeManagedSite(
  pythonCmd: string,
  deps: AutoUpdateDeps,
  target: string,
): Promise<ManagedProbe> {
  const staging = target !== deps.localSitePackages();
  const script = [
    'import json, sys, site',
    'from pathlib import Path',
    'target = Path(' + JSON.stringify(target) + ').resolve()',
    'old = Path(' + JSON.stringify(deps.localSitePackages()) + ').resolve()',
    'sys.path = [p for p in sys.path if p and Path(p).resolve() != old]',
    'sys.path.insert(0, str(target))',
    'site.addsitedir(str(target))',
    'r = {}',
    ...buildDependencyProbeLines(target),
    'missing = [c["packageName"] for c in checks if not r[c["key"]]]',
    ...buildBackendRuntimeContractProbeLines(),
    'version, ready = None, False',
    'try:',
    '    import autowsgr',
    '    root = Path(autowsgr.__file__).resolve().parent',
    '    if root.is_relative_to(target):',
    '        version = autowsgr.__version__',
    '        _verify_gui_runtime_contract(load_ocr=' + (staging ? 'True' : 'False') + ')',
    '        ready = (root / "data" / "map" / "event" / "20260930").is_dir()',
    'except Exception as exc:',
    '    print(str(exc), file=sys.stderr)',
    'print(json.dumps({"version": version, "missing": missing, "ready": ready}))',
  ].join('\n');
  const { stdout, stderr } = await execFileAsync(
    pythonCmd,
    [...(staging ? ['-I', '-S'] : []), '-X', 'utf8', '-c', script],
    { windowsHide: true, timeout: 30000, env: deps.pipEnv() },
  );
  const result: ManagedProbe = JSON.parse(stdout.trim());
  if (!hasPinnedManagedBackend(target)) {
    deps.sendProgress('AutoWSGR 安装来源与发行清单不一致');
    result.ready = false;
  }
  if (!result.ready && stderr.trim()) deps.sendProgress(stderr.trim());
  return result;
}

/** 确保 managed 环境使用 GUI 明确支持的后端版本。 */
export async function autoUpdateAutowsgr(
  pythonCmd: string,
  deps: AutoUpdateDeps,
  forceInstall = false,
): Promise<string | null> {
  try {
    const targetDir = deps.localSitePackages();
    const migrate = hasLegacyOcrPackages(targetDir);
    if (!forceInstall && !migrate && hasPinnedManagedBackend(targetDir)) {
      const current = await probeManagedSite(pythonCmd, deps, targetDir);
      if (current.ready && current.version && !current.missing.length) {
        return current.version;
      }
    }
    deps.sendProgress('正在安装 GUI 固定提交的 AutoWSGR…');
    fs.mkdirSync(targetDir, { recursive: true });
    if (!(await deps.ensurePip(pythonCmd))) throw new Error('pip 不可用');

    // 旧环境只读。迁移所需的构建工具随完整依赖安装到临时目录。
    if (migrate) {
      deps.sendProgress('检测到旧 OCR 环境，正在隔离安装并验证 FastOCR…');
      return await migrateManagedSite(deps.appRoot(), targetDir, async stage => {
        const code = await runPip(pythonCmd, [
          ...buildManagedDependencyRepairArgs(stage),
          'pip', 'setuptools', ...BACKEND_BUILD_REQUIREMENTS,
        ], deps);
        if (code !== 0) throw new Error('新环境安装失败，原依赖已保留');
        const result = await probeManagedSite(pythonCmd, deps, stage);
        if (!result.ready || !result.version || result.missing.length) {
          throw new Error('新环境验证失败，原依赖已保留 ' + result.missing.join(', '));
        }
        return result.version;
      }, deps.sendProgress);
    }

    const build = await ensureRequirements(pythonCmd, deps, BACKEND_BUILD_REQUIREMENTS);
    if (
      build === 'install-failed'
      || (build === 'probe-failed' && await runPip(
        pythonCmd,
        buildRequirementFallbackArgs(targetDir, BACKEND_BUILD_REQUIREMENTS),
        deps,
      ) !== 0)
    ) {
      throw new Error('后端构建依赖安装失败');
    }

    const code = await runPip(
      pythonCmd,
      buildManagedAutowsgrUpdateArgs(targetDir, forceInstall),
      deps,
    );
    if (code !== 0) throw new Error('后端安装失败');

    const runtime = await ensureRequirements(
      pythonCmd,
      deps,
      BACKEND_RUNTIME_REQUIREMENTS,
      true,
    );
    if (
      runtime === 'install-failed'
      || (runtime === 'probe-failed' && await runPip(
        pythonCmd, buildManagedDependencyRepairArgs(targetDir), deps,
      ) !== 0)
    ) {
      throw new Error('后端运行依赖安装失败');
    }

    let result = await probeManagedSite(pythonCmd, deps, targetDir);
    if (result.missing.length) {
      deps.sendProgress('正在修复损坏的依赖 ' + result.missing.join(', '));
      const repair = await runPip(pythonCmd, [
        ...buildBackendRuntimeInstallArgs(targetDir, result.missing),
        '--force-reinstall',
      ], deps);
      if (repair !== 0) throw new Error('依赖修复失败');
      result = await probeManagedSite(pythonCmd, deps, targetDir);
    }
    if (!result.ready || !result.version || result.missing.length) {
      throw new Error('后端资源、运行契约或依赖未通过复核 ' + result.missing.join(', '));
    }
    deps.sendProgress('已验证 AutoWSGR ' + result.version + ' ✓');
    return result.version;
  } catch (error) {
    deps.sendProgress('WARNING 更新未完成 ' + (error instanceof Error ? error.message : String(error)));
    return null;
  }
}
