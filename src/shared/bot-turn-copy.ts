/**
 * 管家回合的界面文案（spec 管家动作化 §5.3 / §6.4 / §8.4）：
 * 回合模式（动作 / 信封 / 一次性调用）的标签与悬停说明，以及格式修复进行中的状态文案。
 * 同一份文案各处引用，不抄第二份；模式本身是宿主给出的事实
 * （RuntimeInfo.botTurnMode，utility 侧由 bot/turn-mode.ts 预测），渲染层只显示、不推断。
 */

/** 管家回合的模式：动作（挂上宿主工具）/ 信封（JSON 由宿主解析）/ 一次性调用 */
export type BotTurnMode = 'action' | 'envelope' | 'oneshot'

/** 模式到短标签；Agent 选择器里的徽标文字 */
export const BOT_TURN_MODE_LABELS: Record<BotTurnMode, string> = {
  action: '动作模式',
  envelope: '信封模式',
  oneshot: '一次性调用'
}

/** 模式到悬停说明；解释这个模式到底意味着什么 */
export const BOT_TURN_MODE_HINTS: Record<BotTurnMode, string> = {
  action:
    '管家和这个 Agent 的对话走常驻会话，宿主工具交给了它：需要做事时它直接调用，回复是自然语言。挂不上工具的那一回合自动改走信封模式。',
  envelope: '管家让这个 Agent 把决定写成一段 JSON，由宿主解析后执行。',
  oneshot: '每条消息启动一次 Agent 的命令行，没有常驻会话，也不带宿主工具。'
}

/** 修复进行中的界面状态文案（spec 5.3）：修复那一次发送在界面上与普通回合区分开 */
export const REPAIRING_FORMAT_TEXT = '正在让 Agent 修正格式'
