/** 在固定后端的干净环境中实际执行启动探针、文字和舰卡识别，无需设备。 */
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  applyBackendRuntimeSettings,
  buildBackendCapabilityProbe,
} = require('../../dist/electron/services/BackendRuntimeContract.js');
const {
  buildResourceEnvironment,
  withResourcePythonBootstrap,
} = require('../../dist/electron/resourcePaths.js');
const {
  buildDependencyProbeLines,
} = require('../../dist/electron/pythonEnv/dependencies.js');
const {
  MANAGED_AUTOWSGR_REQUIREMENT,
} = require('../../dist/electron/pythonEnv/backendRequirement.js');

const { ConfigModel } = require('../../dist/src/model/ConfigModel.js');

const root = path.resolve(__dirname, '../..');
const repo = path.resolve(process.env.AUTOWSGR_REPO || path.join(root, '../AutoWSGR'));
const python = process.env.AUTOWSGR_PYTHON || path.join(
  repo, '.venv', ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']),
);
// 提供 site-packages 路径时使用已安装的包。源仓库仅为测试提供标注与截图。
const site = process.argv[2] ? path.resolve(process.argv[2]) : null;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'autowsgr-gui-runtime-'));
try {
  // 让真实后端读取 GUI 保存前后的旧配置。保留命令行舰卡加速和舰名配置。
  const source = [
    'emulator: {serial: probe, path: probe}',
    'ocr:',
    '  gpu: true',
    '  mirror: github',
    '  enhanced_ship_ocr: true',
    '  ship_name_match_confidence: 0.72',
    '  ship_name_aliases: {太太: 列克星敦}',
  ].join('\n');
  const model = new ConfigModel();
  model.loadFromYaml(source);
  fs.writeFileSync(path.join(temp, 'legacy.yaml'), source);
  fs.writeFileSync(path.join(temp, 'saved.yaml'), model.toYaml());

  const env = buildResourceEnvironment(
    applyBackendRuntimeSettings({
      ...process.env,
      AUTOWSGR_FASTOCR_USER_DIR: temp,
      PYTHONPATH: site || '',
    }, { wsgNccGpu: false, saveImages: false }),
    root,
  );
  delete env.AUTOWSGR_FASTOCR_MODEL_DIR;
  delete env.AUTOWSGR_FASTOCR_THRESHOLD;
  const script = withResourcePythonBootstrap([
    buildBackendCapabilityProbe({ backendRoot: site ? null : repo, localSite: site, useLocalSite: !!site }),
    'import json, numpy as np',
    'from PIL import Image',
    // 解释器已有依赖也不能让空的 managed 目录通过检查。
    'r = {}',
    ...buildDependencyProbeLines(temp),
    'assert not any(r.values()), r',
    'r = {}',
    ...buildDependencyProbeLines(site),
    'assert all(r.values()), r',
    'from importlib.util import find_spec',
    'assert all(find_spec(name) is None for name in ("torch", "torchvision", "easyocr"))',
    'packages = {d.metadata["Name"].lower().replace("_", "-") for d in metadata.distributions()}',
    'assert {p for p in packages if p.startswith("opencv-")} == {"opencv-python-headless"}',
    ...(site ? [
      'url = json.loads(metadata.distribution("autowsgr").read_text("direct_url.json"))["url"]',
      'assert url == ' + JSON.stringify(MANAGED_AUTOWSGR_REQUIREMENT) + ', url',
    ] : []),
    'from autowsgr.infra.config import ConfigManager',
    'ocr = ConfigManager.load("saved.yaml").ocr',
    'assert ocr == ConfigManager.load("legacy.yaml").ocr',
    'assert ocr.gpu and ocr.ship_name_match_confidence == 0.72',
    'assert ocr.ship_name_aliases == {"太太": "列克星敦"}',
    'assert not {"mirror", "enhanced_ship_ocr"}.intersection(ocr.model_dump())',
    'from autowsgr.vision import OCREngine',
    'from autowsgr.vision.api_dll import ApiDll',
    'from autowsgr.vision.ship_card_recognizer import load_default_ship_card_recognizer',
    'sys.path.append(' + JSON.stringify(repo) + ')',
    'from tools.benchmark_ocr import _samples',
    'from tests.images import FIXTURES',
    'samples = _samples()',
    'assert len(samples) == 18',
    'engine = OCREngine.create()',
    'for method in (engine.recognize_line, engine.recognize):',
    '    for expected, crop in samples:',
    '        actual = "".join(item.text for item in method(crop)).strip()',
    '        assert actual == expected, (method.__name__, expected, actual)',
    '    print(method.__name__, len(samples))',
    'glyphs = FIXTURES / "enemy_glyphs"',
    'images = [np.asarray(Image.open(glyphs / file).convert("L")) for file in',
    '          ("AP_2_115920_35.PNG", "CVL1.png", "enemy_crop_1_ASDG_导战_001803_187.png")]',
    'assert ApiDll().recognize_enemy(images).split() == ["AP", "CVL", "BBG"]',
    'portraits = Path(os.environ["AUTOWSGR_SHIP_LIBRARY"]) / "assets" / "portraits"',
    'cards = [np.asarray(Image.open(portraits / f"{key}.webp").convert("RGBA")) for key in (1, 10, 1002)]',
    'cards.append(np.zeros((405, 192, 3), dtype=np.uint8))',
    'ids = load_default_ship_card_recognizer(use_gpu=False).recognize(cards)',
    'assert [i.ship_id if i else None for i in ids] == [1, 10, 1002, None], ids',
    'print("WSG-NCC + Native OK")',
  ].join('\n'));
  const out = execFileSync(python, ['-X', 'utf8', '-c', script], {
    cwd: temp,
    env,
    encoding: 'utf8',
    timeout: 120000,
  });
  assert.match(out, /gui-runtime-env-v2/);
  assert.match(out, /WSG-NCC \+ Native OK/);
  console.log(out.trim());
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
