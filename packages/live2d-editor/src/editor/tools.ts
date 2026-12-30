/** Cubism 5.3 编辑工具枚举。 */
export type EditorTool =
  | 'select'
  | 'lasso'
  | 'brushSelect'
  | 'deformPath'
  | 'meshEdit'
  | 'glue'
  | 'annotate';

export interface ToolMeta {
  tool: EditorTool;
  title: string;
  hotkey: string;
  hint: string;
}

/** 严格按 Live2D Cubism Editor 5.3 官方工具槽位与默认键位定义。 */
export const TOOLS: readonly ToolMeta[] = [
  {
    tool: 'select',
    title: '箭头 / 选择',
    hotkey: 'A',
    hint: '点选网格或变形器；拖拽顶点/控制点；按住 X 切换独立绿框，Ctrl+拖拽弯曲变形器仅缩放容器。',
  },
  {
    tool: 'lasso',
    title: '套索选择',
    hotkey: 'L',
    hint: '圈选网格顶点或变形器控制点；Shift 追加选区，Alt 减选。',
  },
  {
    tool: 'brushSelect',
    title: '笔刷选择',
    hotkey: 'B',
    hint: '涂抹选区顶点；按住 B 拖动调整笔刷半径。',
  },
  {
    tool: 'deformPath',
    title: '变形路径',
    hotkey: 'P',
    hint: '沿弯曲发丝/衣摆铺设引导点，拖拽节点平滑弯曲网格。',
  },
  {
    tool: 'meshEdit',
    title: '网格编辑',
    hotkey: 'Ctrl+E',
    hint: '单击添加顶点，拖动顶点微调拓扑，Delete 删除顶点并重新剖分。',
  },
  {
    tool: 'glue',
    title: '胶水绑定',
    hotkey: 'G',
    hint: '选择两个网格接缝顶点并调整胶水权重实现无缝贴合。',
  },
  {
    tool: 'annotate',
    title: 'AI 红线标注',
    hotkey: 'M',
    hint: '在画布圈出需要 AI 修改的区域并附加意图说明，不改动模型数据。',
  },
];

export const TOOL_BY_ID = new Map<EditorTool, ToolMeta>(TOOLS.map((item) => [item.tool, item]));

export function toolHint(tool: EditorTool): string {
  return TOOL_BY_ID.get(tool)?.hint ?? '';
}
