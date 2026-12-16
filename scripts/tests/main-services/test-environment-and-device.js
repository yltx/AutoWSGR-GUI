/**
 * Python、ADB 和 WebGPU 环境服务测试。
 *
 * 复用同一隔离临时目录，不读取或修改真实用户数据。
 */
const context = require('./test-context');
const {
  assert,
  EventEmitter,
  fs,
  os,
  path,
  PassThrough,
  yaml,
  AppPaths,
  AtomicFileStore,
  GuiSettingsStore,
  SafePathService,
  SecureFileService,
  WindowService,
  UserDataMigrationService,
  LegacyPlanMigration,
  TeamPlanCodec,
  TeamPlanRepository,
  TeamPlanService,
  CombatPlanCodec,
  CombatPlanRepository,
  RuntimePlanService,
  PlanManagementService,
  ShipLibraryService,
  ShipLibraryUpdater,
  AdbService,
  GuiConfigurationService,
  PythonEnvironmentService,
  temporaryDirectory,
} = context;
const {
  applyBackendRuntimeSettings,
  buildBackendBootstrap,
  buildBackendCapabilityProbe,
} = require(
  '../../../dist/electron/services/BackendRuntimeContract.js',
);
const {
  backendShipNamesPath,
  MANAGED_AUTOWSGR_REQUIREMENT,
  initPythonEnv,
} = require('../../../dist/electron/pythonEnv/index.js');

const {
  hasLegacyOcrPackages,
  hasPinnedManagedBackend,
  migrateManagedSite,
} = require('../../../dist/electron/pythonEnv/managedSite.js');

/** 旧依赖只在验证通过后移出搜索路径，验证或目录切换失败时保留原安装。 */
async function testManagedOcrMigration() {
  const app = path.join(temporaryDirectory, 'legacy-app');
  const root = path.join(app, 'python');
  const site = path.join(root, 'site-packages');
  const legacy = path.join(site, 'opencv_python-4.10.0.dist-info');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(site, 'user-module.py'), 'old');
  assert.equal(hasLegacyOcrPackages(site), true);
  assert.equal(hasPinnedManagedBackend(site), false);
  const migrate = prepare => migrateManagedSite(app, site, prepare, () => {});
  await assert.rejects(migrate(async stage => {
    fs.writeFileSync(path.join(stage, 'incomplete'), '');
    throw new Error('probe failed');
  }), /probe failed/);
  assert.deepEqual(fs.readdirSync(root), ['site-packages']);
  assert.equal(fs.existsSync(legacy), true);
  await assert.rejects(migrate(async stage => {
    // 模拟验证后无法将新目录移入目标位置。
    fs.rmdirSync(stage);
    return 'test';
  }), { code: 'ENOENT' });
  assert.equal(fs.existsSync(legacy), true);
  await assert.rejects(
    migrateManagedSite(app, root, async () => 'wrong', () => {}),
    /非 GUI 自管/,
  );
  const version = await migrate(async stage => {
    fs.mkdirSync(path.join(stage, 'opencv_python_headless-5.1.0.dist-info'));
    const dist = path.join(stage, 'autowsgr-2.3.1.dist-info');
    fs.mkdirSync(dist);
    const url = path.join(dist, 'direct_url.json');
    fs.writeFileSync(url, JSON.stringify({ url: 'file:///older-2.3.1.whl' }));
    assert.equal(hasPinnedManagedBackend(stage), false);
    fs.writeFileSync(url, JSON.stringify({ url: MANAGED_AUTOWSGR_REQUIREMENT }));
    assert.equal(hasPinnedManagedBackend(stage), true);
    return '2.3.1';
  });
  assert.equal(version, '2.3.1');
  assert.equal(hasLegacyOcrPackages(site), false);
  assert.equal(hasPinnedManagedBackend(site), true);
  const backup = fs.readdirSync(root).find(name => name.startsWith('site-packages.previous-'));
  assert.equal(fs.readFileSync(path.join(root, backup, 'user-module.py'), 'utf8'), 'old');
  for (const name of ['torch', 'torchvision', 'easyocr-1.7.2.dist-info']) {
    const entry = path.join(site, name);
    fs.mkdirSync(entry);
    assert.equal(hasLegacyOcrPackages(site), true);
    fs.rmdirSync(entry);
  }
}

/** 验证 managed 和 external 模式使用各自后端的舰名库。 */
function testBackendShipNamesPath() {
  const appRoot = path.join(temporaryDirectory, 'python-environment');
  const externalRoot = path.join(temporaryDirectory, 'external-backend');
  fs.mkdirSync(
    path.join(externalRoot, 'autowsgr', 'server'),
    { recursive: true },
  );
  fs.writeFileSync(
    path.join(externalRoot, 'autowsgr', 'server', 'main.py'),
    '',
  );

  let startupMode = 'managed';
  initPythonEnv({
    appRoot: () => appRoot,
    sendProgress: () => {},
    getConfiguredPythonPath: () => null,
    getUpdateMode: () => 'manual',
    getBackendStartupMode: () => startupMode,
    getBackendRepoPath: () => externalRoot,
    getTempDir: () => temporaryDirectory,
  });

  assert.equal(
    backendShipNamesPath('python.exe'),
    path.join(
      appRoot,
      'python',
      'site-packages',
      'autowsgr',
      'data',
      'shipnames.yaml',
    ),
  );

  startupMode = 'external';
  assert.equal(
    backendShipNamesPath('python.exe'),
    path.join(
      externalRoot,
      'autowsgr',
      'data',
      'shipnames.yaml',
    ),
  );
  startupMode = 'managed';
}

/** 验证 Python 校验、检查和安装入口的原有返回语义。 */
async function testPythonEnvironmentService() {
  const state = {
    exists: false,
    version: 'Python 3.13.5',
    allowed: true,
    pythonPath: null,
    versionError: null,
  };
  const calls = {
    check: 0,
    install: [],
    portable: 0,
  };
  const service = new PythonEnvironmentService({
    fileExists: () => state.exists,
    readVersion: async () => {
      if (state.versionError) throw state.versionError;
      return state.version;
    },
    isAllowedVersion: () => state.allowed,
    findPython: async () => state.pythonPath,
    checkEnvironment: async () => {
      calls.check += 1;
      return { ready: true, pythonCmd: 'python.exe' };
    },
    installDependencies: async pythonPath => {
      calls.install.push(pythonPath);
      return { success: true, output: 'installed' };
    },
    installPortablePython: async () => {
      calls.portable += 1;
      return { success: true };
    },
  });

  assert.deepEqual(await service.validate(''), {
    valid: false,
    version: null,
    error: '路径为空',
  });
  assert.deepEqual(await service.validate('missing.exe'), {
    valid: false,
    version: null,
    error: '文件不存在',
  });

  state.exists = true;
  assert.deepEqual(await service.validate('python.exe'), {
    valid: true,
    version: 'Python 3.13.5',
  });
  state.allowed = false;
  assert.deepEqual(await service.validate('python.exe'), {
    valid: false,
    version: 'Python 3.13.5',
    error: '版本不兼容: Python 3.13.5（需要 3.12 或 3.13）',
  });
  state.versionError = new Error('cannot execute');
  assert.deepEqual(await service.validate('python.exe'), {
    valid: false,
    version: null,
    error: '执行失败: cannot execute',
  });

  assert.deepEqual(await service.check(), {
    ready: true,
    pythonCmd: 'python.exe',
  });
  assert.equal(calls.check, 1);

  assert.deepEqual(await service.installDependencies(), {
    success: false,
    output: '找不到 Python',
  });
  state.pythonPath = 'C:\\Python313\\python.exe';
  assert.deepEqual(await service.installDependencies(), {
    success: true,
    output: 'installed',
  });
  assert.deepEqual(calls.install, ['C:\\Python313\\python.exe']);

  assert.deepEqual(await service.installPortablePython(), {
    success: true,
  });
  assert.equal(calls.portable, 1);
}

/** 验证 ADB 命令参数、设备解析和状态确认保持不变。 */
async function testAdbService() {
  const projectRoot = path.join(temporaryDirectory, 'adb-project');
  const userData = path.join(temporaryDirectory, 'adb-user-data');
  const appPaths = new AppPaths({
    moduleDirectory: path.join(projectRoot, 'dist', 'electron'),
    isPackaged: () => false,
    getPath: name => name === 'exe'
      ? path.join(projectRoot, 'AutoWSGR.exe')
      : userData,
    getResourcesPath: () => path.join(projectRoot, 'resources'),
  });
  const responses = [];
  const calls = [];
  const service = new AdbService(appPaths, {
    execute: async (executable, args, options) => {
      calls.push({ executable, args, options });
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response;
    },
  });

  assert.equal(service.executable(), 'adb');
  assert.equal(
    await service.stopServer(),
    false,
    '没有内置 ADB 时不得调用系统 adb kill-server',
  );
  assert.equal(calls.length, 0);
  const bundledAdb = path.join(projectRoot, 'adb', 'adb.exe');
  fs.mkdirSync(path.dirname(bundledAdb), { recursive: true });
  fs.writeFileSync(bundledAdb, 'adb', 'utf8');
  assert.equal(service.executable(), bundledAdb);

  responses.push({
    stdout: [
      'List of devices attached',
      '127.0.0.1:16384\tdevice',
      'emulator-5554',
      '',
    ].join('\r\n'),
    stderr: '',
  });
  assert.deepEqual(await service.listDevices(), [
    { serial: '127.0.0.1:16384', status: 'device' },
    { serial: 'emulator-5554', status: 'unknown' },
  ]);
  assert.deepEqual(calls[0], {
    executable: bundledAdb,
    args: ['devices'],
    options: {
      windowsHide: true,
      timeout: 5000,
      encoding: 'utf8',
    },
  });

  assert.deepEqual(
    await service.runDeviceCommand('connect', 'bad address!'),
    {
      success: false,
      serial: 'bad address!',
      status: 'invalid',
      message: 'ADB 地址格式不正确',
    },
  );
  assert.equal(calls.length, 1);

  responses.push(
    { stdout: 'connected', stderr: '' },
    {
      stdout: [
        'List of devices attached',
        '127.0.0.1:16384\tdevice',
        '',
      ].join('\n'),
      stderr: '',
    },
  );
  assert.deepEqual(
    await service.runDeviceCommand(
      'connect',
      ' 127.0.0.1:16384 ',
    ),
    {
      success: true,
      serial: '127.0.0.1:16384',
      status: 'device',
      message: 'connected',
    },
  );
  assert.deepEqual(calls[1].args, [
    'connect',
    '127.0.0.1:16384',
  ]);
  assert.equal(calls[1].options.timeout, 10000);

  responses.push(
    { stdout: '', stderr: '' },
    {
      stdout: 'List of devices attached\n',
      stderr: '',
    },
  );
  assert.deepEqual(
    await service.runDeviceCommand(
      'disconnect',
      '127.0.0.1:16384',
    ),
    {
      success: true,
      serial: '127.0.0.1:16384',
      status: 'disconnected',
      message: '操作成功',
    },
  );

  const commandError = new Error('command failed');
  commandError.stdout = 'stdout details';
  commandError.stderr = 'stderr details';
  responses.push(commandError);
  assert.deepEqual(
    await service.runDeviceCommand(
      'connect',
      '127.0.0.1:16384',
    ),
    {
      success: false,
      serial: '127.0.0.1:16384',
      status: 'error',
      message: 'stderr details',
    },
  );

  responses.push({ stdout: '', stderr: '' });
  assert.equal(
    await service.stopServer(),
    false,
    '系统 ADB 运行时不得关闭 server',
  );
  assert.equal(calls.at(-1).executable, 'powershell.exe');
  assert.match(calls.at(-1).args.at(-1), /Get-CimInstance Win32_Process/);
  assert.match(calls.at(-1).args.at(-1), /adb-project[\\/]adb[\\/]adb\.exe/);

  responses.push(
    { stdout: '1', stderr: '' },
    { stdout: '', stderr: '' },
  );
  assert.equal(
    await service.stopServer(),
    true,
    '只有 GUI 目录内置 ADB 运行时才允许关闭 server',
  );
  assert.deepEqual(calls.at(-1), {
    executable: bundledAdb,
    args: ['kill-server'],
    options: {
      windowsHide: true,
      timeout: 5000,
      encoding: 'utf8',
    },
  });
}

async function testWebGpuEnvironment() {
  const contractEnvironment = {
    pythonCmd: 'python.exe',
    startupMode: 'external',
    backendRoot: temporaryDirectory,
    localSite: path.join(temporaryDirectory, 'site-packages'),
    useLocalSite: false,
    installTarget: null,
    identity: 'external:test',
  };
  const runtimeSettings = applyBackendRuntimeSettings(
    { PYTHONPATH: 'shared-python-path' },
    { wsgNccGpu: false, saveImages: false },
  );
  assert.equal(runtimeSettings.PYTHONPATH, 'shared-python-path');
  assert.equal(runtimeSettings.AUTOWSGR_OCR_GPU_MODE, 'cpu');
  assert.equal(runtimeSettings.AUTOWSGR_WSG_NCC_GPU, undefined);
  assert.equal(runtimeSettings.AUTOWSGR_SAVE_IMAGES, 'false');
  const capabilityProbe = buildBackendCapabilityProbe(
    contractEnvironment,
  );
  assert.match(capabilityProbe, /gui-runtime-env-v2/);
  assert.match(capabilityProbe, /AUTOWSGR_SAVE_IMAGES/);
  assert.match(capabilityProbe, /AUTOWSGR_OCR_GPU_MODE/);
  const backendBootstrap = buildBackendBootstrap(
    contractEnvironment,
    16710,
  );
  assert.match(backendBootstrap, /FastOCR=CPU, WSG-NCC WebGPU/);
  assert.match(backendBootstrap, /port=16710/);
  assert.doesNotMatch(backendBootstrap, /__func__|_patched_|_image_dir/);

  const noPython = new PythonEnvironmentService({ findPython: async () => null });
  assert.deepEqual(await noPython.checkWebGpu(), {
    available: false,
    error: '找不到 Python',
  });

  const detect = probeWebGpu => new PythonEnvironmentService({
    findPython: async () => 'selected-python',
    probeWebGpu,
  }).checkWebGpu();
  assert.deepEqual(await detect(async python => {
    assert.equal(python, 'selected-python');
    return 'Test GPU';
  }), { available: true, device: 'Test GPU' });
  for (const reason of ['没有可用适配器', '仅检测到软件适配器', '加载失败']) {
    assert.deepEqual(await detect(async () => {
      throw new Error('Traceback\n' + reason);
    }), { available: false, error: reason });
  }
}

module.exports = {
  testBackendShipNamesPath,
  testManagedOcrMigration,
  testPythonEnvironmentService,
  testAdbService,
  testWebGpuEnvironment,
};
