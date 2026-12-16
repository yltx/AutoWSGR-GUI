import { BACKEND_FLEET_SHIP_TYPE_LABELS } from '../../src/shared/backendFleetShipTypes.generated';

/**
 * 生成 AutoWSGR GUI 运行契约的隔离行为探针。
 *
 * 探针只在短生命周期的 Python 检查进程中替换外部依赖，验证
 * Launcher 公共方法是否真正消费 GUI 环境变量，不修改实际后端进程。
 */
export function buildBackendRuntimeContractProbeLines(
  functionName = '_verify_gui_runtime_contract',
): string[] {
  return [
    'class _GuiBackendIncompatible(RuntimeError):',
    '    pass',
    `def ${functionName}(*, load_ocr=False):`,
    '    import os',
    '    from unittest.mock import patch',
    '    from autowsgr.contracts.vessel_types import fleet_vessel_type_contract',
    '    _vessels = fleet_vessel_type_contract()',
    '    _labels = {row["code"]: row["label"] for row in _vessels["ship_types"]}',
    `    if _vessels["schema_version"] != 2 or _labels != ${JSON.stringify(BACKEND_FLEET_SHIP_TYPE_LABELS)}:`,
    "        raise _GuiBackendIncompatible('AutoWSGR 舰种表与 GUI 不一致，请更新后端')",
    '    from autowsgr.infra import resolve_ocr_gpu_enabled',
    '    from autowsgr.infra.config import EmulatorConfig, OCRConfig, UserConfig',
    // 旧版也有 FastOCREngine，但导入 Launcher 已会加载旧依赖。先按公开配置契约拒绝。
    "    if 'enhanced_ship_ocr' in OCRConfig.model_fields:",
    "        raise _GuiBackendIncompatible('请将 AutoWSGR 更新到默认使用内置 FastOCR 的版本')",
    '    from autowsgr.scheduler.launcher import Launcher',
    '    from autowsgr.vision import FastOCREngine',
    // 禁止探针自动搜索模拟器，Linux 和 macOS 也可脱离设备验证。
    "    config = UserConfig(emulator=EmulatorConfig(serial='probe', path='probe'))",
    '    save_values = []',
    '    def capture_logger(*args, **kwargs):',
    "        save_values.append(kwargs.get('save_images'))",
    '    with patch.dict(os.environ), patch(',
    "        'autowsgr.scheduler.launcher.ConfigManager.load', return_value=config,",
    '    ), patch(',
    "        'autowsgr.scheduler.launcher.setup_logger', side_effect=capture_logger,",
    '    ):',
    "        for flag in ('true', 'false'):",
    "            os.environ['AUTOWSGR_SAVE_IMAGES'] = flag",
    '            Launcher().load_config()',
    '        if save_values != [True, False]:',
    "            raise _GuiBackendIncompatible('AUTOWSGR_SAVE_IMAGES 行为不兼容')",
    "        for mode, expected in [('cuda', True), ('cpu', False)]:",
    "            os.environ['AUTOWSGR_OCR_GPU_MODE'] = mode",
    '            if resolve_ocr_gpu_enabled(not expected) is not expected:',
    "                raise _GuiBackendIncompatible('WSG-NCC 舰卡加速设置不兼容')",
    // 仅在启动前的隔离进程加载模型，依赖扫描和更新检查不重复初始化。
    '    if load_ocr:',
    '        launcher = Launcher()',
    '        launcher.set_config(config)',
    '        if not isinstance(launcher.create_ocr(), FastOCREngine):',
    "            raise _GuiBackendIncompatible('后端未启用 FastOCR')",
  ];
}
