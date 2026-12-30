/**
 * 编辑器顶栏与状态栏按钮的结构化帮助清单（名称、实时快捷键、简短用法说明）。
 * 统一从 hotkeys.ts 读取当前生效键位，确保重绑快捷键后 Tooltip 即时同步。
 */

import type { EditLevel, EditorTool } from '../store/types';
import { bindingOf, TOOL_KEY_ID } from './hotkeys';

export interface HelpEntry {
  title: string;
  shortcut?: string | string[];
  description: string;
}

const TOOL_DESCRIPTIONS: Record<EditorTool, { title: string; description: string }> = {
  select: {
    title: '箭头 / 选择',
    description: '点选网格或变形器并拖拽顶点/控制点；Ctrl+拖拽 Warp 仅缩放容器不移动图像。',
  },
  lasso: {
    title: '套索选择',
    description: '圈选顶点或 Warp 控制点（未选对象时框选网格）；Shift 加选，Alt 减选。',
  },
  brushSelect: {
    title: '笔刷选择',
    description: '按住左键连续涂抹选中顶点或 Warp 控制点；Shift 加选，Alt 减选，按住 B 拖动调半径。',
  },
  deformPath: {
    title: '变形路径',
    description: '沿发丝/衣摆铺点生成曲线；双击或回车提交，右键或 Esc 取消；拖拽节点平滑弯曲。',
  },
  meshEdit: {
    title: '网格编辑',
    description: '选中网格后单击内部 1→3 拆面或外部吸附边界加点，拖拽移动，Delete 删除顶点并重剖分。',
  },
  glue: {
    title: '胶水绑定',
    description: '依次点击相邻两个网格，自动配对 ≤24px 接缝顶点创建 Glue；可在工具详情调节权重与删除。',
  },
  annotate: {
    title: 'AI 红线标注',
    description: '在画布单击图钉或拖拽框选标记需 AI 修改区域，不改动模型数据。',
  },
};

const EDIT_LEVEL_META: Record<EditLevel, { title: string; description: string }> = {
  1: {
    title: '编辑层级 1（精细）',
    description: '适合五官微调：方向键微调 0.5px（Shift 5px），拾取容差更收紧。',
  },
  2: {
    title: '编辑层级 2（标准）',
    description: '日常建模默认层级：方向键微调 1px（Shift 10px），均衡拾取顶点与变形器。',
  },
  3: {
    title: '编辑层级 3（粗略）',
    description: '适合整体大形调整：隐藏单顶点圆点优先抓变形器，方向键微调 4px（Shift 20px）。',
  },
};

/** 读取指定编辑工具的实时悬停帮助。 */
export function getToolHelp(tool: EditorTool): HelpEntry {
  const meta = TOOL_DESCRIPTIONS[tool];
  return {
    title: meta.title,
    shortcut: bindingOf(TOOL_KEY_ID[tool]),
    description: meta.description,
  };
}

/** 读取编辑层级（1/2/3）的实时悬停帮助。 */
export function getEditLevelHelp(level: EditLevel): HelpEntry {
  const meta = EDIT_LEVEL_META[level];
  const keyId = level === 1 ? 'level1' : level === 2 ? 'level2' : 'level3';
  return {
    title: meta.title,
    shortcut: bindingOf(keyId),
    description: meta.description,
  };
}

/** 读取顶栏常用动作的实时悬停帮助。 */
export function getToolbarHelp(
  kind:
    | 'independentBox'
    | 'undo'
    | 'redo'
    | 'quickWarp'
    | 'quickRotation'
    | 'leftDock'
    | 'rightDock'
    | 'focusMode'
    | 'shortcuts'
    | 'export'
    | 'stageDecompose'
    | 'modeModeling'
    | 'modeAnimation',
  extra?: { detail?: string; shortcut?: string | string[] },
): HelpEntry {
  switch (kind) {
    case 'independentBox':
      return {
        title: '独立绿色变换框',
        shortcut: bindingOf('toggleIndependentBox'),
        description: '为选中网格/变形器叠加 8 缩放柄 + 旋转柄（Shift 等比缩放，Alt 居中缩放）。',
      };
    case 'undo':
      return {
        title: '撤销',
        shortcut: bindingOf('undo'),
        description: extra?.detail ? `撤销上一步：${extra.detail}` : '撤销最近一次工程修改。',
      };
    case 'redo':
      return {
        title: '重做',
        shortcut: bindingOf('redo'),
        description: extra?.detail ? `恢复：${extra.detail}` : '恢复最近一次已撤销的修改。',
      };
    case 'quickWarp':
      return {
        title: '新建父级弯曲变形器',
        description: '为当前选中对象包一层 2×2 WarpDeformer（保持静止世界坐标不变）。',
      };
    case 'quickRotation':
      return {
        title: '新建父级旋转变形器',
        description: '为当前选中对象包一层 RotationDeformer（适合关节/摆件旋转）。',
      };
    case 'leftDock':
      return {
        title: '左侧面板',
        description: '显示或收起部件 / 变形器层级与参数面板，释放更多画布空间。',
      };
    case 'rightDock':
      return {
        title: '属性面板',
        description: '显示或收起检查器与工具详情（笔刷、胶水、物理、红线标注）。',
      };
    case 'focusMode':
      return {
        title: '专注画布',
        shortcut: bindingOf('toggleFocusMode'),
        description: '一键隐藏或恢复左右侧栏面板（弹窗打开时保留 Tab 焦点切换）。',
      };
    case 'shortcuts':
      return {
        title: '快捷键表',
        shortcut: bindingOf('shortcuts'),
        description: '查看或重绑 Live2D 编辑器及画布/右键快捷操作。',
      };
    case 'export':
      return {
        title: '导出 Cubism 5.3',
        description: '导出原生 .cmo3 / .can3 / .moc3 运行包，或在此快速导出 WebM 透明预览 / MOV 透明母版 / MP4 分享视频。',
      };
    case 'stageDecompose':
      return {
        title: '图层与修图',
        shortcut: extra?.shortcut,
        description: extra?.detail ?? '切换至图层拆修、擦除污渍与补底工作区（与建模/动画实时直连）。',
      };
    case 'modeModeling':
      return {
        title: '建模模式',
        description: '编辑网格拓扑、变形器层级、参数关键形与物理绑定。',
      };
    case 'modeAnimation':
      return {
        title: '动画模式',
        description: '展开底部时间轴编辑关键帧曲线（Space 播放/暂停）。',
      };
  }
}

/** 读取状态栏右侧视口开关的实时帮助。 */
export function getStatusHelp(
  kind:
    | 'mesh'
    | 'warpCage'
    | 'rotationArm'
    | 'clipping'
    | 'physics'
    | 'hideGizmosWhilePlaying'
    | 'fitCanvas'
    | 'grid'
    | 'origin'
    | 'backdrop'
    | 'fps',
): HelpEntry {
  switch (kind) {
    case 'mesh':
      return {
        title: '显示全部网格线框',
        description: '在暂停/建模状态下叠加所有可见网格的三角网线框，便于排查拓扑与拉伸。',
      };
    case 'warpCage':
      return {
        title: '显示全部弯曲笼',
        description: '显示所有 WarpDeformer 的控制格线，方便观察层级包围关系。',
      };
    case 'rotationArm':
      return {
        title: '显示全部旋转臂',
        description: '显示所有 RotationDeformer 的枢轴与角度手柄，点击枢轴可直接选中。',
      };
    case 'clipping':
      return {
        title: '裁剪蒙版开关',
        description: '开启或临时关闭 WebGL 裁剪蒙版，用于调试被遮挡图层或溢出边缘。',
      };
    case 'physics':
      return {
        title: '实时物理预览',
        description: '在画布中实时模拟摆动物理（开启时会自动同步启用物理引擎）。',
      };
    case 'hideGizmosWhilePlaying':
      return {
        title: '播放时控制柄显隐',
        description: '切换动画播放时是否自动隐藏线框与变形器手柄以预览成片效果。',
      };
    case 'fitCanvas':
      return {
        title: '适应画布',
        shortcut: [bindingOf('fitCanvas'), '0'],
        description: '自动缩放并居中整张画布；按 F 可单独聚焦当前选中对象。',
      };
    case 'grid':
      return {
        title: '网格标尺',
        description: '显示或隐藏世界坐标参考网格。',
      };
    case 'origin':
      return {
        title: '画布原点',
        description: '显示或隐藏画布中心十字原点标记。',
      };
    case 'backdrop':
      return {
        title: '画布背景切换',
        description: '在深色、棋盘格（透明）、浅色背景间循环切换，便于核查边缘溢色。',
      };
    case 'fps':
      return {
        title: '渲染帧率',
        description: '静止时按需渲染处于待机态，仅在动画播放或物理模拟期间连续刷新。',
      };
  }
}
