/**
 * 管理 Python 后端的环境、进程和日志。
 */
import * as path from 'path';
import * as fs from 'fs';
import {
  execFile,
  execSync,
  spawn,
  ChildProcess,
} from 'child_process';
import {
  buildPythonProcessEnv,
  ensurePthFile,
  ensureSslCertForPython,
  findPython,
  resolvePythonEnvironment,
} from '../pythonEnv';
import {
  applyBackendRuntimeSettings,
  buildBackendBootstrap,
  buildBackendCapabilityProbe,
  selectBackendWsgNccGpu,
} from './BackendRuntimeContract';
import { shutdownBackendProcess } from './BackendShutdownService';
import {
  buildResourceEnvironment,
  SHIP_LIBRARY_ENV,
  STRENGTHEN_DATA_ENV,
  WSG_NCC_DATA_ENV,
  shipLibraryRoot,
  strengthenDataPath,
  wsgNccDataRoot,
  wsgNccPythonRoot,
  withResourcePythonBootstrap,
} from '../resourcePaths';

export interface BackendContext {
  appRoot: () => string;
  userDataRoot: () => string;
  resourceRoot: () => string;
  BACKEND_PORT: number;
  sendToRenderer: (channel: string, ...args: unknown[]) => boolean;
}

let ctx: BackendContext;
let backendProcess: ChildProcess | null = null;
let backendStopPromise: Promise<void> | null = null;

/** 注入 Electron 运行时能力。 */
export function initBackend(context: BackendContext): void {
  ctx = context;
}

/** 返回当前后端进程；未启动或已退出时返回 null。 */
export function getBackendProcess(): ChildProcess | null {
  return backendProcess;
}

function readGuiSettings(): Record<string, unknown> {
  try {
    const settingsPath = path.join(
      ctx.userDataRoot(),
      'gui_settings.json',
    );
    if (!fs.existsSync(settingsPath)) return {};
    return JSON.parse(
      fs.readFileSync(settingsPath, 'utf-8'),
    ) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** 启动前验证后端来源、服务入口和正式运行设置契约。 */
function verifyBackendRuntimeContract(
  pythonCommand: string,
  environment: ReturnType<typeof resolvePythonEnvironment>,
  cwd: string,
  processEnv: NodeJS.ProcessEnv,
): Promise<void> {
  const probe = withResourcePythonBootstrap(
    buildBackendCapabilityProbe(environment),
  );
  return new Promise((resolve, reject) => {
    execFile(
      pythonCommand,
      ['-X', 'utf8', '-c', probe],
      {
        cwd,
        windowsHide: true,
        timeout: 30000,
        encoding: 'utf8',
        env: processEnv,
      },
      (error, stdout, stderr) => {
        if (!error) {
          const message = String(stdout).trim();
          if (message) console.log(`[Backend] ${message}`);
          resolve();
          return;
        }
        const detail = String(stderr || stdout || error.message)
          .trim()
          .slice(-2000);
        reject(new Error(
          `后端版本或能力不兼容，已阻止启动：${detail || error.message}`,
        ));
      },
    );
  });
}

/** 运行 setup.bat 安装环境。 */
export function runSetupScript(): Promise<{
  success: boolean;
  output: string;
}> {
  return new Promise((resolve) => {
    let setupPath = path.join(ctx.resourceRoot(), 'setup.bat');
    if (!fs.existsSync(setupPath)) {
      setupPath = path.join(ctx.appRoot(), 'setup.bat');
    }
    if (!fs.existsSync(setupPath)) {
      resolve({ success: false, output: '找不到 setup.bat' });
      return;
    }

    const proc = spawn('cmd.exe', ['/c', setupPath], {
      cwd: ctx.appRoot(),
      windowsHide: false,
      stdio: 'pipe',
    });

    let output = '';
    proc.stdout?.on('data', (data: Buffer) => {
      const text = data.toString();
      output += text;
      ctx.sendToRenderer('setup-log', text);
    });
    proc.stderr?.on('data', (data: Buffer) => {
      const text = data.toString();
      output += text;
      ctx.sendToRenderer('setup-log', text);
    });
    proc.on('close', (code) => {
      resolve({ success: code === 0, output: output.slice(-1000) });
    });
    proc.on('error', (error) => {
      resolve({ success: false, output: error.message });
    });
  });
}

/** 使用当前唯一 Python 环境启动 AutoWSGR 后端。 */
export async function startBackend(): Promise<void> {
  const pythonCmd = await findPython();
  if (!pythonCmd) {
    throw new Error('找不到兼容的 Python（需要 3.12 或 3.13）');
  }
  const environment = resolvePythonEnvironment(pythonCmd);
  if (environment.useLocalSite) ensurePthFile();

  const certFile = await ensureSslCertForPython(pythonCmd);
  if (certFile) console.log(`[Backend] TLS cert: ${certFile}`);
  else {
    console.warn(
      '[Backend] WARNING 未检测到 TLS 根证书，HTTPS 请求可能失败',
    );
  }

  const cwd = ctx.appRoot();
  const localBackendRepo = environment.backendRoot;
  const settings = readGuiSettings();
  const wsgNccGpu = selectBackendWsgNccGpu(settings.ocr_gpu_mode);
  const saveBackendScreenshots = settings.save_backend_screenshots === true;
  const bootstrap = withResourcePythonBootstrap(buildBackendBootstrap(
    environment,
    ctx.BACKEND_PORT,
  ));
  if (localBackendRepo) {
    console.log(`[Backend] 使用本地后端仓库: ${localBackendRepo}`);
    ctx.sendToRenderer(
      'backend-log',
      `[GUI] 使用本地后端仓库: ${localBackendRepo}`,
    );
  } else {
    ctx.sendToRenderer(
      'backend-log',
      '[GUI] 未启用本地后端仓库覆盖，使用 site-packages 中的 autowsgr',
    );
  }
  ctx.sendToRenderer(
    'backend-log',
    '[GUI] 通用文字识别使用内置 FastOCR（PP-OCRv6-small，CPU）',
  );
  ctx.sendToRenderer(
    'backend-log',
    `[GUI] 保存识别异常截图: ${saveBackendScreenshots ? '开启' : '关闭'}`,
  );

  const adbDir = path.join(ctx.appRoot(), 'adb');
  const pythonEnv = buildPythonProcessEnv(environment);
  const envPath = pythonEnv.PATH || pythonEnv.Path || '';
  const pathWithAdb = fs.existsSync(adbDir)
    ? `${adbDir}${path.delimiter}${envPath}`
    : envPath;
  const runtimeEnv = {
    ...pythonEnv,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PATH: pathWithAdb,
  };
  ctx.sendToRenderer(
    'backend-log',
    `[GUI] WSG-NCC WebGPU: ${wsgNccGpu ? '尝试启用（不可用时自动回退 CPU）' : '关闭'}`,
  );
  const resourceEnv = buildResourceEnvironment(
    runtimeEnv,
    ctx.resourceRoot(),
  );
  console.log(
    `[Backend] ${SHIP_LIBRARY_ENV}=${shipLibraryRoot(ctx.resourceRoot())}`,
  );
  console.log(
    `[Backend] ${STRENGTHEN_DATA_ENV}=${strengthenDataPath(ctx.resourceRoot())}`,
  );
  console.log(
    `[Backend] ${WSG_NCC_DATA_ENV}=${wsgNccDataRoot(ctx.resourceRoot())}`,
  );
  console.log(
    `[Backend] WSG-NCC Python runtime=${wsgNccPythonRoot(ctx.resourceRoot())}`,
  );
  const backendEnv = applyBackendRuntimeSettings(
    resourceEnv,
    {
      wsgNccGpu,
      saveImages: saveBackendScreenshots,
    },
  );

  await verifyBackendRuntimeContract(
    pythonCmd,
    environment,
    cwd,
    backendEnv,
  );
  ctx.sendToRenderer(
    'backend-log',
    '[GUI] 后端运行契约验证通过',
  );

  // MuMu 多开实例不会自动被 ADB 发现，因此启动前主动连接。
  try {
    const cfgPath = path.join(ctx.userDataRoot(), 'usersettings.yaml');
    if (fs.existsSync(cfgPath)) {
      const cfgText = fs.readFileSync(cfgPath, 'utf-8');
      const serialMatch = cfgText.match(/serial:\s*(\S+)/);
      if (serialMatch) {
        const serial = serialMatch[1];
        const adbExe = path.join(adbDir, 'adb.exe');
        const adbCmd = fs.existsSync(adbExe) ? adbExe : 'adb';
        execSync(`"${adbCmd}" connect ${serial}`, {
          windowsHide: true,
          timeout: 5000,
          stdio: 'pipe',
        });
        console.log(`[Backend] ADB connect ${serial} 完成`);
      }
    }
  } catch (error: unknown) {
    const message = error instanceof Error
      ? error.message
      : String(error);
    console.warn(`[Backend] ADB connect 失败 (非致命): ${message}`);
  }

  const spawnedProcess = spawn(
    pythonCmd,
    ['-X', 'utf8', '-c', bootstrap],
    {
      cwd,
      windowsHide: true,
      stdio: 'pipe',
      env: backendEnv,
    },
  );
  backendProcess = spawnedProcess;

  const CYAN = '\x1b[36m';
  const RED = '\x1b[31m';
  const YELLOW = '\x1b[33m';
  const GREEN = '\x1b[32m';
  const DIM = '\x1b[2m';
  const RESET = '\x1b[0m';

  const colorLine = (line: string): string => {
    if (/\bERROR\b/i.test(line)) return `${RED}${line}${RESET}`;
    if (/\bWARNING\b/i.test(line)) return `${YELLOW}${line}${RESET}`;
    if (/\bINFO\b/i.test(line)) return `${GREEN}${line}${RESET}`;
    if (/\bDEBUG\b/i.test(line)) return `${DIM}${line}${RESET}`;
    return `${CYAN}${line}${RESET}`;
  };

  const LOGURU_LINE_RE = /^\d{2}:\d{2}:\d{2}\.\d{3}\s*\|/;
  let skipMultiline = false;

  const handleOutput = (data: Buffer) => {
    for (const line of data.toString('utf-8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      console.log(`${CYAN}[Backend]${RESET} ${colorLine(trimmed)}`);

      const isNewEntry = LOGURU_LINE_RE.test(trimmed);
      if (isNewEntry) {
        skipMultiline = /\bDEBUG\b/i.test(trimmed);
      }
      if (skipMultiline) continue;
      if (
        /"(?:GET|POST|PUT|DELETE|PATCH|OPTIONS|HEAD)\s+\//.test(trimmed)
      ) {
        continue;
      }
      ctx.sendToRenderer('backend-log', trimmed);
    }
  };
  spawnedProcess.stdout?.on('data', handleOutput);
  spawnedProcess.stderr?.on('data', handleOutput);
  spawnedProcess.on('error', (error) => {
    console.error('[Backend] 启动失败:', error.message);
    if (backendProcess === spawnedProcess) backendProcess = null;
  });
  spawnedProcess.on('close', (code) => {
    console.log(`[Backend] 进程退出, code=${code}`);
    if (backendProcess === spawnedProcess) backendProcess = null;
  });
}

/** 停止后端任务和完整进程树，并等待操作系统确认进程退出。 */
export async function stopBackend(): Promise<void> {
  if (backendStopPromise) return backendStopPromise;
  const activeProcess = backendProcess;
  if (!activeProcess) return;
  if (
    activeProcess.exitCode !== null
    || activeProcess.signalCode !== null
  ) {
    if (backendProcess === activeProcess) backendProcess = null;
    return;
  }

  backendStopPromise = shutdownBackendProcess(
    activeProcess,
    { backendPort: ctx.BACKEND_PORT },
  ).finally(() => {
    if (
      backendProcess === activeProcess
      && (
        activeProcess.exitCode !== null
        || activeProcess.signalCode !== null
      )
    ) {
      backendProcess = null;
    }
    backendStopPromise = null;
  });
  return backendStopPromise;
}
