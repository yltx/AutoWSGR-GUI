/**
 * 校验 Python 并编排环境检查和依赖安装。
 */
import { exec, execFile } from 'child_process';
import * as fs from 'fs';
import { promisify } from 'util';
import type { WebGpuStatus } from '../../src/types/ipc';
import type { EnvCheckResult } from '../pythonEnv';
import {
  buildPythonProcessEnv,
  resolvePythonEnvironment,
} from '../pythonEnv/environment';
import {
  buildResourceEnvironment,
  withResourcePythonBootstrap,
} from '../resourcePaths';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

/** 与随 GUI 分发的 WSG-NCC 复用设备初始化，不把软件适配器报成硬件。 */
const webGpuProbe = withResourcePythonBootstrap([
  'from cascade_ncc._gpu import default_device',
  'info = default_device().adapter_info',
  "if info.get('adapter_type', '').lower() == 'cpu':",
  "    raise RuntimeError('仅检测到软件适配器')",
  "print(info.get('device') or info.get('description') or 'WebGPU')",
].join('\n'));

export interface PythonValidationResult {
  valid: boolean;
  version: string | null;
  error?: string;
}

export interface PythonEnvironmentDependencies {
  fileExists(filePath: string): boolean;
  readVersion(pythonPath: string): Promise<string>;
  isAllowedVersion(version: string): boolean;
  probeWebGpu(pythonPath: string): Promise<string>;
  findPython(): Promise<string | null>;
  checkEnvironment(): Promise<EnvCheckResult>;
  installDependencies(
    pythonPath: string,
  ): Promise<{ success: boolean; output: string }>;
  installPortablePython(): Promise<{ success: boolean }>;
}

/** 统一 Python 校验、环境检查和安装入口。 */
export class PythonEnvironmentService {
  constructor(
    private readonly dependencies: PythonEnvironmentDependencies,
  ) {}

  /** 构造保持原文件检查、命令格式和超时的系统依赖。 */
  static createDependencies(
    dependencies: Omit<
      PythonEnvironmentDependencies,
      'fileExists' | 'readVersion' | 'probeWebGpu'
    > & { resourceRoot(): string },
  ): PythonEnvironmentDependencies {
    return {
      ...dependencies,
      fileExists: filePath => fs.existsSync(filePath),
      probeWebGpu: async pythonPath => {
        const environment = resolvePythonEnvironment(pythonPath);
        const { stdout } = await execFileAsync(
          pythonPath,
          ['-X', 'utf8', '-c', webGpuProbe],
          {
            env: buildResourceEnvironment(
              buildPythonProcessEnv(environment),
              dependencies.resourceRoot(),
            ),
            timeout: 15000,
            windowsHide: true,
          },
        );
        return stdout.trim();
      },
      readVersion: async pythonPath => {
        const { stdout } = await execAsync(
          `"${pythonPath}" --version`,
          {
            windowsHide: true,
            timeout: 10000,
          },
        );
        return stdout.trim();
      },
    };
  }

  /** 校验指定解释器是否存在且版本兼容。 */
  async validate(
    pythonPath: string,
  ): Promise<PythonValidationResult> {
    if (!pythonPath) {
      return {
        valid: false,
        version: null,
        error: '路径为空',
      };
    }
    if (!this.dependencies.fileExists(pythonPath)) {
      return {
        valid: false,
        version: null,
        error: '文件不存在',
      };
    }
    try {
      const version = await this.dependencies.readVersion(pythonPath);
      if (!this.dependencies.isAllowedVersion(version)) {
        return {
          valid: false,
          version,
          error: `版本不兼容: ${version}（需要 3.12 或 3.13）`,
        };
      }
      return { valid: true, version };
    } catch (error) {
      return {
        valid: false,
        version: null,
        error: `执行失败: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }

  /** 按需检测，不因缺少可用显卡而阻止后端启动。 */
  async checkWebGpu(): Promise<WebGpuStatus> {
    try {
      const python = await this.dependencies.findPython();
      if (!python) return { available: false, error: '找不到 Python' };
      const device = await this.dependencies.probeWebGpu(python);
      return { available: true, device };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        available: false,
        error: message.trim().split('\n').pop() || 'WebGPU 设备初始化失败',
      };
    }
  }

  /** 执行现有 Python 环境检查流程。 */
  check(): Promise<EnvCheckResult> {
    return this.dependencies.checkEnvironment();
  }

  /** 查找 Python 后安装后端依赖。 */
  async installDependencies(): Promise<{
    success: boolean;
    output: string;
  }> {
    const pythonPath = await this.dependencies.findPython();
    if (!pythonPath) {
      return { success: false, output: '找不到 Python' };
    }
    return this.dependencies.installDependencies(pythonPath);
  }

  /** 安装或初始化现有便携 Python。 */
  installPortablePython(): Promise<{ success: boolean }> {
    return this.dependencies.installPortablePython();
  }
}
