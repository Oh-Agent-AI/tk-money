// ==================== 项目 Bot 的内置意图分类 ====================
//
// 内置规则只做保守判断：拿不准的一律当目标，交给计划路径。
// 绑定外部 Agent 时，意图由模型判断（见 bot/conversation.ts），这里只是回退方案。

export type BotIntent = 'goal' | 'status_question' | 'chat' | 'control'

export type BotControlCommand = 'pause' | 'resume'

export type BotIntentClassifier = (text: string) => BotIntent

// 问进展的说法。「进展」「如何」必须在内：Bot 自我介绍里举的例子就是「现在进展如何」。
const STATUS_QUESTION_RE =
  /进展|进度|状态|怎么样|怎样|如何|为何|为什么|情况|报告|汇报|\?|？/i

// 暂停 / 恢复只认明确的一句话指令，含糊的（“算了”“别做了”）不算控制，
// 避免一句话被误当成暂停后整个项目停摆。
const PAUSE_RE = /^(先暂停|暂停|暂停吧|暂停执行|先停一下|停一下|停下|先停下|停吧|帮我暂停|pause)[!！?？.。,，~\s]*$/i
const RESUME_RE = /^(继续|继续吧|继续执行|继续推进|继续干|继续跑|接着执行|接着推进|接着跑|恢复执行|恢复|resume)[!！?？.。,，~\s]*$/i

// 打招呼和常见闲聊：只在整句话就是这一句时命中（去掉标点后全等），
// “你好，帮我做个计划”这种不会被误判成闲聊。
const CHAT_EXACT_RE =
  /^(你好|您好|你好呀|您好呀|hi|hello|hey|嗨|哈喽|哈罗|在吗|在么|在不在|感谢|感谢感谢|多谢|谢了|谢谢|谢谢啦|好的|好|好嘞|行|中|嗯|嗯嗯|哦|噢|ok|okay|hiya|辛苦了|你是谁|你是|你叫什么|怎么用|怎么玩|怎么开始|使用说明|帮助|help|你能做什么|你能干什么|你会什么|你会啥|你都会什么|你能帮我做什么)[!！?？.。,，~\s]*$/i

// 问候语开头的短句也算闲聊，比如“你好呀”“在吗？”
const CHAT_GREETING_PREFIX_RE =
  /^(你好|您好|hi|hello|hey|嗨|哈喽|哈罗)[!！?？.。,，~\s]*(呀|啊|哈|嘛|么|吗)?[!！?？.。,，~\s]*$/i

// 少于 4 个字符时，只有像目标的话才往下走：带动作动词，或“数字 + 量词/币种”。
const GOAL_LIKE_RE =
  /做|生成|拍|发|规划|制定|拆解|选品|剪辑|起号|养号|带货|涨粉|发布|投流|上链接|条|个|款|美元|美金|\d/i

/** 明确要求暂停或继续时返回对应指令，其余（含糊、含别的意思）返回 null */
export function classifyControl(text: string): BotControlCommand | null {
  const normalized = text.trim()
  if (PAUSE_RE.test(normalized)) return 'pause'
  if (RESUME_RE.test(normalized)) return 'resume'
  return null
}

/** 这句话像不像一个可执行的目标（用于“过短输入”的分流） */
function looksLikeGoal(text: string): boolean {
  return GOAL_LIKE_RE.test(text)
}

export function classifyIntent(text: string): BotIntent {
  if (classifyControl(text)) {
    return 'control'
  }

  const normalized = text.trim()
  if (CHAT_EXACT_RE.test(normalized) || CHAT_GREETING_PREFIX_RE.test(normalized)) {
    return 'chat'
  }

  // 少于 4 个字符、又不像目标的话：先反问，不出计划（spec §6.3）
  if ([...normalized].length < 4 && !looksLikeGoal(normalized)) {
    return 'chat'
  }

  return STATUS_QUESTION_RE.test(text) ? 'status_question' : 'goal'
}
