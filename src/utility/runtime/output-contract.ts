/** 不支持原生 outputSchema 的会话/CLI 车道：把完整 JSON Schema 契约拼进 prompt，宿主仍用 zod 校验结果。 */
export function appendOutputContractPrompt(text: string, schema: Record<string, unknown>): string {
  return [
    text,
    '',
    '[OUTPUT CONTRACT]',
    '只输出一个 JSON 对象（不要 Markdown 代码块、不要解释），必须符合以下 JSON Schema：',
    JSON.stringify(schema)
  ].join('\n')
}
