"""Single-source article index and technical evidence gate (isolated JSON stdin/stdout)."""
import base64
from datetime import datetime
import hashlib
import json
import re
import sys
import unicodedata
from urllib.parse import urlsplit

RUBRIC = ("accuracy", "scope", "currentness", "permission", "readability",
          "usefulness", "duplicateScreening")
SOURCE_FIELDS = ("sourceId", "canonicalUrl", "evidenceHash", "materialSha256",
                 "retrievedAt", "jurisdiction", "locator")
JS_SPACE = r"[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]"
TRIM = re.compile("^" + JS_SPACE + "+|" + JS_SPACE + "+$")


def require(condition, code):
    if not condition:
        raise ValueError(code)


def trim(text):
    return TRIM.sub("", text)


def nonblank(value):
    return isinstance(value, str) and bool(trim(value))


def sha(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def json_text(value, sort_keys=False):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=sort_keys)


def strict_json(text):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            require(key not in result and key not in ("__proto__", "constructor", "prototype"),
                    "invalid JSON key")
            result[key] = value
        return result

    def invalid_number(_value):
        raise ValueError("invalid JSON number")

    return json.loads(text, object_pairs_hook=unique, parse_constant=invalid_number)


def utf16_length(text):
    return len(text.encode("utf-16-le")) // 2


def source(inputs, now_ms):
    material = base64.b64decode(inputs["material"]["base64"], validate=True).decode("utf-8")
    records = strict_json(base64.b64decode(inputs["evidence"]["base64"], validate=True))
    require(isinstance(records, list) and len(records) == 1 and isinstance(records[0], dict),
            "expected one frozen source record")
    evidence = records[0]
    require(nonblank(material) and utf16_length(material) <= 65536, "invalid material")
    require(all(nonblank(evidence.get(key)) for key in SOURCE_FIELDS), "invalid source identity")
    require(evidence["materialSha256"] == sha(material) and
            re.fullmatch("[a-fA-F0-9]{64}", evidence["evidenceHash"]), "invalid source hash")
    require(evidence["permission"] in ("public_authorized", "licensed", "own"), "invalid permission")
    url = urlsplit(evidence["canonicalUrl"])
    require(url.scheme == "https" and url.hostname and url.username is None and url.password is None
            and not url.fragment and not re.search(r"[\\\x00-\x20]", evidence["canonicalUrl"]),
            "invalid source URL")
    _ = url.port
    retrieved = evidence["retrievedAt"]
    require(re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)", retrieved),
            "invalid retrieval time")
    age = now_ms - datetime.fromisoformat(retrieved.replace("Z", "+00:00")).timestamp() * 1000
    require(0 <= age <= 30 * 86400000, "stale or future source")
    return material, evidence


def segments(material, evidence):
    identity = {key: evidence[key] for key in ("sourceId", "canonicalUrl", "retrievedAt",
                                               "jurisdiction", "permission", "locator")}
    identity.update(rawSha=evidence["evidenceHash"], materialHash=evidence["materialSha256"])
    identity_hash = sha(json_text(identity, sort_keys=True))
    result = []
    encoded = material.encode("utf-16-le")
    previous_line_end = base = 0
    for line in re.finditer(r"[^\r\n]+", material):
        base += utf16_length(material[previous_line_end:line.start()])
        line_length = utf16_length(line[0])
        previous_line_end = line.end()
        start = base
        base += line_length
        if not trim(line[0]):
            continue
        while start < base:
            end = min(start + 1000, base)
            if end < base and 0xD8 <= encoded[2 * end - 1] <= 0xDB:
                end -= 1
            text = encoded[2 * start:2 * end].decode("utf-16-le")
            if trim(text):
                ref = dict(startOffset=start, endOffset=end, segmentSha256=sha(text))
                ref["segmentId"] = "seg-" + sha(json_text(dict(ref, identity=identity_hash), sort_keys=True))
                result.append(dict(ref, text=text))
                require(len(result) <= 256, "segment limit")
            start = end
    require(result, "source has no usable segments")
    return result


def normalized(text):
    return re.sub(JS_SPACE, "", "".join(ch for ch in text if not unicodedata.category(ch).startswith("P"))).lower()


def resolve_claim(claim, indexed, evidence, all_text):
    require(isinstance(claim, dict) and not {"quote", "hostQuote"}.intersection(claim), "model-supplied quote")
    require(nonblank(claim.get("claimText")) and claim["claimText"] in all_text and
            all(claim.get(key) == evidence[key] for key in SOURCE_FIELDS) and
            claim.get("status") == "supported" and nonblank(claim.get("reason")), "unsupported claim or source mismatch")
    refs = claim.get("segmentRefs")
    require(isinstance(refs, list) and 1 <= len(refs) <= 8, "missing segment reference")
    resolved = []
    seen = set()
    for ref in refs:
        require(isinstance(ref, dict) and isinstance(ref.get("segmentId"), str) and
                type(ref.get("startOffset")) is int and type(ref.get("endOffset")) is int,
                "malformed segment reference")
        segment = indexed.get(ref["segmentId"])
        require(segment and ref == {key: value for key, value in segment.items() if key != "text"}
                and ref["segmentId"] not in seen, "unknown, mismatched or duplicate segment reference")
        seen.add(ref["segmentId"])
        resolved.append(segment)
    require(any(utf16_length(segment["text"]) >= 12 for segment in resolved), "segment too short")
    return resolved



def editorial_scope(raw):
    value = strict_json(raw)
    require(isinstance(value, dict) and set(value) == {"topic", "questions", "excludedTopics"} and
            nonblank(value["topic"]) and isinstance(value["questions"], list) and value["questions"] and
            isinstance(value["excludedTopics"], list) and value["excludedTopics"] and
            all(map(nonblank, value["excludedTopics"])), "invalid editorial scope")
    require(normalized(value["topic"]) and all(map(normalized,value["excludedTopics"])), "empty normalized scope")
    ids = []
    texts = []
    for question in value["questions"]:
        require(isinstance(question, dict) and set(question) == {"id", "question"} and
                isinstance(question["id"], str) and re.fullmatch(r"q[1-9][0-9]*", question["id"]) and
                nonblank(question["question"]) and normalized(question["question"]), "invalid editorial question")
        ids.append(question["id"])
        texts.append(normalized(question["question"]))
    require(len(ids) == len(set(ids)) == len(set(texts)) and
            len(set(map(normalized, value["excludedTopics"]))) == len(value["excludedTopics"]) and
            not set(texts).intersection(map(normalized, value["excludedTopics"])), "duplicate or contradictory editorial scope")
    canonical = strict_json(json_text(value, sort_keys=True))
    return canonical, sha(json_text(canonical, sort_keys=True)), set(ids)


def check_question_ids(values, ids):
    require(isinstance(values, list) and values and
            all(isinstance(value, str) and value in ids for value in values) and
            len(set(values)) == len(values), "unrecognized or duplicate editorial question")
    return set(values)


def projection(material, evidence, scope_raw):
    """All original eligible segments map bijectively to ordered short aliases.
    Full mapping remains in host tool output; only scope and text go to models."""
    editorial, scope_hash, _ = editorial_scope(scope_raw)
    original = segments(material, evidence)
    refs = []
    compact = []
    for ordinal, segment in enumerate(original, 1):
        alias = "s" + str(ordinal)
        refs.append(dict(alias=alias, **{key: value for key, value in segment.items() if key != "text"}))
        compact.append(dict(alias=alias, text=segment["text"]))
    proof = dict(projectionVersion=1, sourceIdentityHash=sha(json_text(evidence, sort_keys=True)),
                 materialSha256=evidence["materialSha256"], evidenceHash=evidence["evidenceHash"],
                 count=len(refs), refs=refs, scopeHash=scope_hash)
    projection_hash = sha(json_text(proof, sort_keys=True))
    proof["projectionHash"] = projection_hash
    scope = {key: evidence[key] for key in ("sourceId", "canonicalUrl", "retrievedAt", "jurisdiction", "permission")}
    scope["projectionHash"] = projection_hash
    scope["segmentCount"] = len(refs)
    scope["scopeHash"] = scope_hash
    scope["editorialScope"] = editorial
    require(len(refs) == len(original) == len({ref["alias"] for ref in refs}) ==
            len({ref["segmentId"] for ref in refs}), "invalid projection coverage")
    return dict(evidence=json_text(scope), segments=json_text(compact), projectionProof=json_text(proof)), {
        ref["alias"]: {key: value for key, value in ref.items() if key != "alias"} for ref in refs
    }, {segment["segmentId"]: segment for segment in original}, projection_hash


def checked_projection(inputs, now_ms):
    material, evidence = source(inputs, now_ms)
    view, aliases, indexed, projection_hash = projection(material, evidence, inputs["editorialScope"])
    require(inputs["compactEvidence"] == view["evidence"] and inputs["compactSegments"] == view["segments"] and
            inputs["projectionProof"] == view["projectionProof"], "projection bytes or coverage mismatch")
    return evidence, aliases, indexed, projection_hash


def bind_aliases(values, aliases, indexed):
    require(isinstance(values, list) and 1 <= len(values) <= 8 and
            all(isinstance(value, str) and value in aliases for value in values) and
            len(set(values)) == len(values), "unknown or duplicate compact alias")
    refs = [aliases[value] for value in values]
    require(any(utf16_length(indexed[ref["segmentId"]]["text"]) >= 12 for ref in refs), "segment too short")
    return refs


def checked_facts(raw, aliases, indexed, projection_hash, scope_raw):
    _, scope_hash, ids = editorial_scope(scope_raw)
    covered = set()
    item = strict_json(raw)
    require(isinstance(item, dict) and set(item) == {"projectionHash", "scopeHash", "facts", "missingEvidence"} and
            item["projectionHash"] == projection_hash and item["scopeHash"] == scope_hash and item["missingEvidence"] == [] and
            isinstance(item["facts"], list) and item["facts"], "invalid facts or unresolved evidence")
    seen = set()
    for fact in item["facts"]:
        require(isinstance(fact, dict) and set(fact) == {"statement", "segmentAliases", "questionIds"} and nonblank(fact["statement"]),
                "invalid fact")
        require(normalized(fact["statement"]) not in seen, "duplicate fact")
        seen.add(normalized(fact["statement"]))
        bind_aliases(fact["segmentAliases"], aliases, indexed)
        covered.update(check_question_ids(fact["questionIds"], ids))
    require(covered == ids, "unanswered editorial question")
    # No new article length limit. Technical Pack byte/route limits apply.
    return item


def check(inputs, now_ms):
    raw_candidate, raw_review = inputs["candidate"], inputs["report"]
    result = dict(status="fail", candidate=raw_candidate, report="")
    try:
        evidence, aliases, indexed, projection_hash = checked_projection(inputs, now_ms)
        checked_facts(inputs["facts"], aliases, indexed, projection_hash, inputs["editorialScope"])
        _, scope_hash, question_ids = editorial_scope(inputs["editorialScope"])
        candidate = strict_json(raw_candidate)
        draft = strict_json(inputs["draft"])
        compact_review = strict_json(raw_review)
        require(isinstance(candidate, dict) and set(candidate) ==
                {"title", "summary", "bodyMarkdown", "locale", "sourceIds", "missingEvidence"} and
                all(nonblank(candidate.get(key)) for key in ("title", "summary", "bodyMarkdown")) and
                candidate["locale"] == "zh-CN" and candidate["sourceIds"] == [evidence["sourceId"]] and
                candidate["missingEvidence"] == [] and candidate == draft, "invalid or rewritten candidate")
        require(isinstance(compact_review, dict) and set(compact_review) ==
                {"schemaVersion", "projectionHash", "scopeHash", "verdict", "jurisdiction", "rubric", "reasons", "claims"} and
                compact_review["schemaVersion"] == 5 and compact_review["projectionHash"] == projection_hash and
                compact_review["scopeHash"] == scope_hash and
                compact_review["verdict"] == "pass" and compact_review["jurisdiction"] == evidence["jurisdiction"] and
                isinstance(compact_review["rubric"], dict) and set(compact_review["rubric"]) == set(RUBRIC) and
                all(compact_review["rubric"].get(key) == "pass" for key in RUBRIC) and
                isinstance(compact_review["reasons"], list) and compact_review["reasons"] and
                all(map(nonblank, compact_review["reasons"])) and
                isinstance(compact_review["claims"], list) and bool(compact_review["claims"]),
                "invalid or nonpassing review")
        body = candidate["bodyMarkdown"]
        units = [re.sub("^#+" + JS_SPACE + "*", "", trim(line)) for line in body.split("\n")]
        units = list(filter(bool, units))
        require(len(set(map(normalized, units))) == len(units), "duplicate body unit")
        all_text = "\n".join((candidate["title"], candidate["summary"], body))
        expanded = []
        answered = set()
        for claim in compact_review["claims"]:
            require(isinstance(claim, dict) and set(claim) ==
                    {"claimText", "segmentAliases", "status", "reason", "questionIds", "relevance"}, "invalid compact claim")
            require(claim["relevance"] == "in_scope", "out of scope or uncertain claim")
            covered = check_question_ids(claim["questionIds"], question_ids)
            if claim["claimText"] in units: answered.update(covered)
            refs = bind_aliases(claim["segmentAliases"], aliases, indexed)
            expanded.append(dict(claimText=claim["claimText"], status=claim["status"], reason=claim["reason"],
                                 segmentRefs=refs, **{key: evidence[key] for key in SOURCE_FIELDS}))
        require(answered == question_ids, "body does not address every approved question")
        coverage = {claim["claimText"] for claim in expanded}
        require(len(coverage) == len(expanded) and coverage == {candidate["title"], candidate["summary"], *units},
                "missing, duplicate or extra candidate claim")
        resolved = [resolve_claim(claim, indexed, evidence, all_text) for claim in expanded]
        report = {key: compact_review[key] for key in ("verdict", "jurisdiction", "rubric", "reasons")}
        report.update(schemaVersion=3, claims=expanded, modelOriginalReview=raw_review,
                      hostResolvedEvidence=resolved, compactProjectionHash=projection_hash, editorialScopeHash=scope_hash)
        result.update(status="pass", report=json_text(report))
    except (KeyError, ValueError, TypeError, RecursionError, OverflowError):
        result["report"] = json_text({"error": "article compact-evidence gate rejected the candidate"})
    return result


def main():
    invocation = strict_json(sys.stdin.read())
    inputs, now_ms = invocation["inputs"], invocation["nowMs"]
    mode, = sys.argv[1:]
    if mode == "index":
        material, evidence = source(inputs, now_ms)
        output = projection(material, evidence, inputs["editorialScope"])[0]
    elif mode == "facts":
        _, aliases, indexed, projection_hash = checked_projection(inputs, now_ms)
        checked_facts(inputs["facts"], aliases, indexed, projection_hash, inputs["editorialScope"])
        output = {"facts": inputs["facts"]}
    elif mode == "validate":
        output = check(inputs, now_ms)
    else:
        raise ValueError("unknown tool mode")
    print(json_text(output))


if __name__ == "__main__":
    main()
