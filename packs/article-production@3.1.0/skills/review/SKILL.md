# Independently verify the exact draft against the complete compact source

Return exactly two strings: candidate and report. Candidate contains the original draft JSON object without rewriting, adding, removing or changing facts; if correction is needed, reject/flag for revision rather than silently rewriting.

Report is a JSON string with schemaVersion:4, projectionHash (copied from supplied source scope), verdict (pass/fail/unknown), jurisdiction, rubric, reasons, claims. Rubric keys: accuracy, scope, currentness, permission, readability, usefulness, duplicateScreening. Each is pass/fail/unknown. Reasons must explain the outcome. Claims must cover the exact candidate title, summary and every substantive body line with claimText, segmentAliases (exact distinct supplied aliases), status (supported/contradicted/insufficient), reason. No model-supplied source hash, offset, quote, or extra fields. Example of the type shape only:
{"claimText":"<exact candidate unit>","segmentAliases":["<alias from the source list>"],"status":"<supported or contradicted or insufficient>","reason":"<concise evidence rationale>"}

Review all source text independently; verify qualifications, jurisdiction, exceptions and dates. A passing report needs complete support of each candidate unit. If source lacks support, flag or reject; do not add facts. Do not invent aliases, cite unseen material, or skip substantive evidence. Content length follows the task, never truncate JSON or fabricate content. Keep output pending human acceptance.
