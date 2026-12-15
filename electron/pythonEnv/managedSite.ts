/** 仅迁移 GUI 自管的旧 OCR 包目录，绝不卸载用户解释器中的包。 */
import * as fs from 'fs';
import * as path from 'path';
import { MANAGED_AUTOWSGR_REQUIREMENT } from './backendRequirement';

/** 多个后端提交共用版本号，按 pip 的来源记录核实实际安装的提交。 */
export function hasPinnedManagedBackend(site: string): boolean {
  if (!fs.existsSync(site)) return false;
  const entries = fs.readdirSync(site).filter(name => /^autowsgr-.*\.dist-info$/i.test(name));
  if (entries.length !== 1) return false;
  const source = path.join(site, entries[0], 'direct_url.json');
  try {
    return JSON.parse(fs.readFileSync(source, 'utf8')).url === MANAGED_AUTOWSGR_REQUIREMENT;
  } catch {
    // 旧包或损坏的安装记录不能证明来源，需要通过受控安装重新验证。
    return false;
  }
}

/** pip --target 不会移除旧包，两个 OpenCV 分发还会覆写同一份 cv2。 */
export function hasLegacyOcrPackages(site: string): boolean {
  if (!fs.existsSync(site)) return false;
  return fs.readdirSync(site).some(entry => (
    /^(?:easyocr|torch|torchvision)(?:$|-.*\.dist-info$)/i.test(entry)
    || /^opencv_(?:python|contrib_python(?:_headless)?)-.*\.dist-info$/i.test(entry)
  ));
}

/**
 * 新依赖装到同一文件系统的临时目录，验证后才换入。
 * 旧目录作为离线路径上的备份保留，避免按 RECORD 删除共享文件或用户自装包。
 */
export async function migrateManagedSite(
  appRoot: string,
  site: string,
  prepare: (stage: string) => Promise<string>,
  progress: (message: string) => void,
): Promise<string> {
  const root = path.join(appRoot, 'python');
  if (
    path.resolve(site) !== path.resolve(root, 'site-packages')
    || !fs.lstatSync(root).isDirectory()
    || !fs.lstatSync(site).isDirectory()
  ) {
    throw new Error('拒绝替换非 GUI 自管的 Python 目录');
  }
  const stage = fs.mkdtempSync(path.join(root, 'site-packages.new-'));
  const backup = path.join(root, path.basename(stage).replace('.new-', '.previous-'));
  try {
    const version = await prepare(stage);
    fs.renameSync(site, backup);
    try {
      fs.renameSync(stage, site);
    } catch (error) {
      fs.renameSync(backup, site);
      throw error;
    }
    progress('旧 Python 依赖已保留在 ' + backup);
    return version;
  } finally {
    fs.rmSync(stage, { force: true, recursive: true });
  }
}
