# Independently review against the frozen source

Return exactly two strings, `candidate` and `report`, each containing JSON.

The final candidate contains title, summary, bodyMarkdown, locale ("zh-CN"),
sourceIds and missingEvidence. Correct the draft when the source supports the
correction. Review the actual final title, summary, and each substantive body line.

The report contains schemaVersion (3), verdict ("pass", "fail" or "unknown"),
jurisdiction, rubric, reasons and claims. Rubric keys are accuracy, scope,
currentness, permission, readability, usefulness and duplicateScreening.
Use pass, fail or unknown for each. Duplicate screening covers repeated body units.

Each claim must supply exact claimText, sourceId, canonicalUrl, evidenceHash,
materialSha256, retrievedAt, jurisdiction, locator, segmentRefs, status and reason.
Copy every segmentId, segmentSha256, startOffset and endOffset verbatim from the
supplied index. Reference whole segments and provide no quotes. Use supported,
contradicted or insufficient for claim status and explain the evidence. A passing
report requires complete support, including jurisdiction, effective dates and
exceptions. Keep the candidate pending human acceptance.
