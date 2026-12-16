/** 提供后端舰种代码、标签、映射和契约校验。 */
import {
  BACKEND_FLEET_SHIP_TYPE_CODES,
  BACKEND_FLEET_SHIP_TYPE_LABELS,
} from './backendFleetShipTypes.generated';

export {
  BACKEND_FLEET_SHIP_TYPE_CODES,
  BACKEND_FLEET_SHIP_TYPE_LABELS,
} from './backendFleetShipTypes.generated';

/** GUI 显示和 YAML 校验共用的后端舰种代码。 */
export const TYPE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  ...BACKEND_FLEET_SHIP_TYPE_LABELS,
  ss_or_ssg: '潜艇/导潜',
});

export const FLEET_SHIP_TYPE_CODES = Object.freeze([
  ...BACKEND_FLEET_SHIP_TYPE_CODES,
  'ss_or_ssg',
]);

const CANONICAL_FLEET_SHIP_TYPES = new Set(FLEET_SHIP_TYPE_CODES);

/** 舰船资料库的显示优先级；后端新增类型会自动追加。 */
const SHIP_TYPE_FILTER_PRIORITY: readonly string[] = Object.freeze([
  'ap',
  'av',
  'cv',
  'bb',
  'bbg',
  'bbv',
  'bc',
  'bm',
  'ca',
  'cav',
  'cl',
  'clt',
  'cvl',
  'dd',
  'asdg',
  'kp',
  'ssg',
  'sc',
  'ss',
  'aadg',
  'cg',
  'cbg',
  'bg',
]);

function displayOrder(priority: readonly string[]): readonly string[] {
  return Object.freeze([
    ...priority.filter(code => BACKEND_FLEET_SHIP_TYPE_CODES.includes(code)),
    ...BACKEND_FLEET_SHIP_TYPE_CODES.filter(code => !priority.includes(code)),
  ]);
}

export const SHIP_TYPE_FILTER_ORDER = displayOrder(SHIP_TYPE_FILTER_PRIORITY);

/** 仅控制显示顺序。按游戏解装面板逐行排列，舰种和标签仍来自主仓。 */
export const DESTROY_FILTER_LABELS = Object.freeze(displayOrder([
  'cv', 'cvl', 'av', 'bb', 'bbv',
  'bc', 'ca', 'cav', 'clt', 'cl',
  'bm', 'dd', 'ssg', 'ss', 'sc',
  'ap', 'asdg', 'aadg', 'kp', 'cg',
  'cbg', 'bbg', 'bg',
]).map(code => BACKEND_FLEET_SHIP_TYPE_LABELS[code]));

/** 规范大小写并校验后端 canonical code。 */
export function normalizeFleetShipTypeCode(
  value: string,
): string | null {
  const code = value.trim().toLowerCase();
  return CANONICAL_FLEET_SHIP_TYPES.has(code) ? code : null;
}

export function shipTypeLabel(code: string): string {
  const canonical = normalizeFleetShipTypeCode(code);
  return canonical ? TYPE_LABELS[canonical] : code;
}
