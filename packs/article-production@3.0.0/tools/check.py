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


def check(inputs, now_ms):
    raw_candidate, raw_review = inputs["candidate"], inputs["report"]
    result = dict(status="fail", candidate=raw_candidate, report="")
    try:
        material, evidence = source(inputs, now_ms)
        indexed = {segment["segmentId"]: segment for segment in segments(material, evidence)}
        candidate = strict_json(raw_candidate)
        review = strict_json(raw_review)
        require(isinstance(candidate, dict) and set(candidate) ==
                {"title", "summary", "bodyMarkdown", "locale", "sourceIds", "missingEvidence"} and
                all(nonblank(candidate.get(key)) for key in ("title", "summary", "bodyMarkdown")) and
                candidate["locale"] == "zh-CN" and candidate["sourceIds"] == [evidence["sourceId"]] and
                candidate["missingEvidence"] == [], "invalid candidate")
        require(isinstance(review, dict) and set(review) ==
                {"schemaVersion", "verdict", "jurisdiction", "rubric", "reasons", "claims"} and
                review["schemaVersion"] == 3 and review["verdict"] == "pass" and
                review["jurisdiction"] == evidence["jurisdiction"] and isinstance(review["rubric"], dict) and
                all(review["rubric"].get(key) == "pass" for key in RUBRIC) and
                isinstance(review["reasons"], list) and review["reasons"] and all(map(nonblank, review["reasons"])) and
                isinstance(review["claims"], list) and 1 <= len(review["claims"]) <= 30, "invalid or nonpassing review")
        body = candidate["bodyMarkdown"]
        units = [re.sub("^#+" + JS_SPACE + "*", "", trim(line)) for line in body.split("\n")]
        units = list(filter(bool, units))
        require(len(set(map(normalized, units))) == len(units), "duplicate body unit")
        all_text = "\n".join((candidate["title"], candidate["summary"], body))
        resolved = [resolve_claim(claim, indexed, evidence, all_text) for claim in review["claims"]]
        coverage = {claim["claimText"] for claim in review["claims"]}
        require(coverage.issuperset([candidate["title"], candidate["summary"], *units]), "unreviewed candidate unit")
        result.update(status="pass",
                      report=json_text(dict(review, modelOriginalReview=raw_review, hostResolvedEvidence=resolved)))
    except (KeyError, ValueError, TypeError, RecursionError, OverflowError):
        result["report"] = json_text({"error": "article evidence gate rejected the candidate"})
    return result


def main():
    invocation = strict_json(sys.stdin.read())
    inputs, now_ms = invocation["inputs"], invocation["nowMs"]
    mode, = sys.argv[1:]
    if mode == "index":
        material, evidence = source(inputs, now_ms)
        output = {"evidence": json_text(evidence), "segments": json_text(segments(material, evidence))}
    elif mode == "validate":
        output = check(inputs, now_ms)
    else:
        raise ValueError("unknown tool mode")
    print(json_text(output))


if __name__ == "__main__":
    main()
