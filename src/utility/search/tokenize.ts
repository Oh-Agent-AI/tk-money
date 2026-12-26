// ==================== 会话上下文检索的分词（规格 V0.3 §6.2） ====================
//
// 索引表用 FTS5 默认分词（unicode61 对中文无效），入库与查询两端先用本函数把中文切成词。
// 主线是「二元词组」：每个中文连续段切成相邻两字一组，无依赖、可离线重建；对词典外的
// 行业词（达人、挂车）与「长词包含短词」（玩具厂里查玩具）天然可用，这是评测集选型的前提。
// 适配点：setContextTokenizer 可换实现（jieba 等外部方案只在评测里临时加载，不进仓库依赖）；
// 换方案时 CONTEXT_TOKENIZER_ID 变化，contextIndexVersion 键随之变化，触发全量重建（§6.8）。

/** 中文连续段：CJK 统一表意文字基本区。标点、字母数字不在此列，原样保留。 */
const CJK_SEGMENT = /[\u4e00-\u9fff]+/g
/** 同一个字符集的非全局副本：只判断「有没有中文」，不消费 lastIndex。 */
const CJK_DETECT = /[\u4e00-\u9fff]/

/** 当前分词方案的标识；存进 app_settings 的 contextIndexVersion（§6.8），方案变了就要重建 */
export const CONTEXT_TOKENIZER_ID = 'bigram-v1'

export interface ContextTokenizer {
  /** 方案标识；与 CONTEXT_TOKENIZER_ID 同一种格式 */
  id: string
  /** 把文本切成以空格连接的词；不含中文的输入原样返回（§6.2 的约定） */
  tokenize(text: string): string
}

/** 相邻两字一组；单字段（只一个汉字）原样保留。 */
function bigramSegment(segment: string): string {
  const chars = Array.from(segment)
  if (chars.length === 1) return chars[0]!
  const terms: string[] = []
  for (let i = 0; i < chars.length - 1; i += 1) {
    terms.push(chars[i]! + chars[i + 1]!)
  }
  return terms.join(' ')
}

/** 主线分词器：二元词组，无依赖。 */
const BIGRAM_TOKENIZER: ContextTokenizer = {
  id: CONTEXT_TOKENIZER_ID,
  tokenize(text: string): string {
    if (!CJK_DETECT.test(text)) return text
    return text.replace(CJK_SEGMENT, (segment) => bigramSegment(segment))
  }
}

let activeTokenizer: ContextTokenizer = BIGRAM_TOKENIZER

/** 入库与查询两端必须用同一个分词器；取当前生效的那一个。 */
export function getContextTokenizer(): ContextTokenizer {
  return activeTokenizer
}

/**
 * 适配点：换分词实现。主线代码从不调用它；评测脚本用它临时装载 jieba 候选
 * （§6.2/§12.3），装回时传 BIGRAM_TOKENIZER 或直接传 undefined 复位。
 */
export function setContextTokenizer(tokenizer: ContextTokenizer | undefined): void {
  activeTokenizer = tokenizer ?? BIGRAM_TOKENIZER
}

/** 入库侧分词：写进索引 text 列的就是它的输出（I1 用例钉这一点）。 */
export function tokenize(text: string): string {
  return activeTokenizer.tokenize(text)
}

/**
 * 查询侧切词：与入库侧同一份中文切法。中文段出二元词组（一组一个词，词间是 AND）；
 * 非中文段整段一个短语词（unicode61 会按标点切开再比对相邻序列，product_intro.txt
 * 这类文件名因此查得到）。中英粘在一起的一段（SKU-2048库存、iPhone15手机壳）两半都算词，
 * 否则型号会被丢掉、只剩中文在约束；纯标点不算词。返回的是未加引号的原始词，MATCH 表达式由调用方拼装。
 */
export function contextQueryTerms(query: string): string[] {
  const terms: string[] = []
  const normalized = query.trim()
  if (!normalized) return terms
  for (const segment of normalized.split(/\s+/)) {
    const cjkRuns = segment.match(CJK_SEGMENT)
    if (!cjkRuns) {
      terms.push(segment)
      continue
    }
    for (const run of segment.split(CJK_SEGMENT)) {
      if (run && /[A-Za-z0-9]/.test(run)) terms.push(run)
    }
    for (const run of cjkRuns) {
      const chars = Array.from(run)
      if (chars.length === 1) {
        terms.push(run)
        continue
      }
      for (let i = 0; i < chars.length - 1; i += 1) {
        terms.push(chars[i]! + chars[i + 1]!)
      }
    }
  }
  return [...new Set(terms)]
}
