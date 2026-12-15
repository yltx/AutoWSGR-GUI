/**
 * 定义 GUI 与 AutoWSGR 后端之间的正式运行契约。
 *
 * FastOCR 始终使用 CPU。GUI 只控制 WSG-NCC 舰卡识别加速和截图保存。
 * 启动前检查当前后端来源、识别引擎和服务入口。
 */
import type { PythonEnvironment } from '../pythonEnv';
import {
  buildBackendRuntimeContractProbeLines,
} from '../pythonEnv/backendContractProbe';

export interface BackendRuntimeSettings {
  wsgNccGpu: boolean;
  saveImages: boolean;
}

export const BACKEND_RUNTIME_CONTRACT = 'gui-runtime-env-v2';

/** 旧设置 cuda 与 auto 都允许舰卡识别尝试 WebGPU，只有 cpu 显式关闭。 */
export function selectBackendWsgNccGpu(mode: unknown): boolean {
  return mode !== 'cpu';
}

function pythonLiteral(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'");
}

function pythonPathSetup(environment: PythonEnvironment): string[] {
  return [
    'import sys, os, site',
    ...(environment.useLocalSite
      ? [
          `sp = r'${pythonLiteral(environment.localSite)}'`,
          'sys.path.insert(0, sp)',
          'site.addsitedir(sp)',
        ]
      : []),
    ...(environment.backendRoot
      ? [
          `repo = r'${pythonLiteral(environment.backendRoot)}'`,
          'sys.path.insert(0, repo)',
        ]
      : []),
  ];
}

function sourceVerification(environment: PythonEnvironment): string[] {
  const expectedRoot = environment.backendRoot
    ?? environment.localSite;
  return [
    'from pathlib import Path',
    'import autowsgr',
    `_expected_root = Path(r'${pythonLiteral(expectedRoot)}').resolve()`,
    '_autowsgr_file = Path(autowsgr.__file__).resolve()',
    'if not _autowsgr_file.is_relative_to(_expected_root):',
    "    raise RuntimeError('GUI 后端来源错误: ' + str(_autowsgr_file))",
  ];
}

/** 将 GUI 运行设置写入后端已经公开支持的环境变量。 */
export function applyBackendRuntimeSettings(
  baseEnv: NodeJS.ProcessEnv,
  settings: BackendRuntimeSettings,
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    // 后端 resolve_ocr_gpu_enabled 沿用历史协议，cuda 表示允许 WSG-NCC 使用 WebGPU。
    AUTOWSGR_OCR_GPU_MODE: settings.wsgNccGpu ? 'cuda' : 'cpu',
    AUTOWSGR_SAVE_IMAGES: settings.saveImages ? 'true' : 'false',
  };
}

/** 生成启动前能力探测脚本；不满足契约时由 Python 明确报错。 */
export function buildBackendCapabilityProbe(
  environment: PythonEnvironment,
): string {
  return [
    ...pythonPathSetup(environment),
    ...sourceVerification(environment),
    ...buildBackendRuntimeContractProbeLines(),
    '_verify_gui_runtime_contract(load_ocr=True)',
    'from autowsgr.server.main import app as _backend_app',
    'import inspect as _inspect',
    'if not callable(_backend_app):',
    "    raise RuntimeError('AutoWSGR server app 不可调用')",
    '_app_call = getattr(_backend_app, "__call__", None)',
    'if not (_inspect.iscoroutinefunction(_backend_app) or _inspect.iscoroutinefunction(_app_call)):',
    "    raise RuntimeError('AutoWSGR server app 不是 ASGI 应用')",
    `print('[Contract] ${BACKEND_RUNTIME_CONTRACT}')`,
    "print('[Contract] autowsgr=' + str(_autowsgr_file))",
  ].join('\n');
}

/** 生成通过能力检查后使用的最小后端启动脚本。 */
export function buildBackendBootstrap(
  environment: PythonEnvironment,
  port: number,
): string {
  return [
    ...pythonPathSetup(environment),
    ...sourceVerification(environment),
    "print('[Bootstrap] autowsgr=' + str(_autowsgr_file))",
    "print('[Bootstrap] FastOCR=CPU, WSG-NCC WebGPU=' + str(os.environ.get('AUTOWSGR_OCR_GPU_MODE') == 'cuda'))",
    "print('[Bootstrap] save_backend_screenshots=' + os.environ.get('AUTOWSGR_SAVE_IMAGES', 'false'))",
    'import uvicorn',
    `uvicorn.run('autowsgr.server.main:app', host='127.0.0.1', port=${port})`,
  ].join('\n');
}
