# Draft candidate from checked facts

Return a draft string containing exactly one JSON candidate:
{"title":"<grounded title>","summary":"<grounded summary>","bodyMarkdown":"<original Simplified Chinese article>","locale":"zh-CN","sourceIds":["<scope sourceId>"],"missingEvidence":[]}
Use checked facts and source scope only. Preserve jurisdiction, dates, qualifications and exceptions. Use one reviewable substantial claim per paragraph. Content length follows editor task and approved budget; do not cut substantive facts to fit. If evidence is missing or contradictory, flag it instead of inventing material. No commentary outside the declared JSON.
