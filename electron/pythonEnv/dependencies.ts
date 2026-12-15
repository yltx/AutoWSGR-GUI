import { BACKEND_DISTRIBUTION } from './backendRequirement';

/** setup、GUI 以及跨仓 CI 都按同一份发行清单补齐运行依赖。 */
export const BACKEND_RUNTIME_REQUIREMENTS = BACKEND_DISTRIBUTION.runtimeRequirements;

function requirement(name: string): string {
  const spec = BACKEND_RUNTIME_REQUIREMENTS.find(
    value => value.split(/[<>=]/, 1)[0] === name,
  );
  if (!spec) throw new Error('后端发行清单缺少依赖 ' + name);
  return spec;
}

/** GUI Python 运行时必须可导入的模块。 */
export const PYTHON_DEPENDENCY_SPECS = Object.freeze([
  {
    key: 'uvicorn',
    importName: 'uvicorn',
    packageName: 'uvicorn',
  },
  {
    key: 'fastapi',
    importName: 'fastapi',
    packageName: 'fastapi',
  },
  {
    key: 'packaging',
    importName: 'packaging.requirements',
    packageName: requirement('packaging'),
  },
  {
    key: 'opencv',
    importName: 'cv2',
    packageName: requirement('opencv-python-headless'),
  },
  {
    key: 'native',
    importName: 'autowsgr_native.recognition',
    packageName: requirement('autowsgr-native'),
  },
  {
    key: 'requests',
    importName: 'requests',
    packageName: requirement('requests'),
  },
  {
    key: 'beautifulSoup',
    importName: 'bs4',
    packageName: requirement('beautifulsoup4'),
  },
  {
    key: 'maafw',
    importName: 'maa',
    packageName: requirement('maafw'),
  },
  {
    key: 'cffi',
    importName: '_cffi_backend',
    packageName: requirement('cffi'),
  },
  {
    key: 'rendercanvas',
    importName: 'rendercanvas',
    packageName: requirement('rendercanvas'),
  },
  {
    key: 'wgpu',
    importName: 'wgpu.backends.wgpu_native',
    packageName: requirement('wgpu'),
  },
] as const);

/** managed 只统计目标目录的包，避免由系统解释器替 GUI 补齐缺失依赖。 */
export function buildDistributionLookupLines(site: string | null): string[] {
  if (!site) return ['_distribution = metadata.distribution'];
  return [
    'def _distribution(name):',
    '    matches = metadata.distributions(name=name, path=[' + JSON.stringify(site) + '])',
    '    dist = next(matches, None)',
    '    if dist is None:',
    '        raise metadata.PackageNotFoundError(name)',
    '    return dist',
  ];
}

/** 安装、修复和启动共用同一检查，识别仅剩 dist-info 或空 cv2 包的环境。 */
export function buildDependencyProbeLines(site: string | null): string[] {
  return [
    'from importlib import import_module, metadata',
    ...buildDistributionLookupLines(site),
    'checks = ' + JSON.stringify(PYTHON_DEPENDENCY_SPECS),
    'for check in checks:',
    '    key = check["key"]',
    '    try:',
    '        from packaging.requirements import Requirement',
    '        requirement = Requirement(check["packageName"])',
    '        installed = _distribution(requirement.name).version',
    '        module = import_module(check["importName"])',
    '        ready = requirement.specifier.contains(installed, prereleases=True)',
    '        if key == "opencv":',
    '            ready = ready and callable(getattr(module, "cvtColor", None))',
    '        elif key == "native":',
    '            ready = ready and callable(getattr(module, "GlyphMatcher", None))',
    '        r[key] = ready',
    '    except Exception:',
    '        r[key] = False',
  ];
}
