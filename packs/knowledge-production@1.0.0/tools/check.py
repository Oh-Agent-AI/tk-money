import base64, hashlib, json, re, sys, unicodedata
from datetime import datetime, timezone, date
from urllib.parse import urlsplit
NORMALIZER = "knowledge-nfc-lines-v1"

def require(ok):
    if not ok: raise ValueError("knowledge evidence rejected")
def strict_json(raw):
    def hook(pairs):
        result={}
        for k,v in pairs:
            require(k not in result and k not in ("__proto__","constructor","prototype"))
            result[k]=v
        return result
    def invalid(_): raise ValueError("non-finite")
    return json.loads(raw, object_pairs_hook=hook, parse_constant=invalid)
def text(v,limit):
    return isinstance(v,str) and v.strip()==v and 0<len(v)<=limit and "\0" not in v
def sha(v):
    return hashlib.sha256(v if isinstance(v,bytes) else v.encode("utf-8")).hexdigest()
def iso(v):
    try:return isinstance(v,str) and date.fromisoformat(v).isoformat()==v
    except Exception:return False
def utf16(v):
    return v.encode("utf-16-le")
def make_segments(normalized):
    rows=[]
    for line in normalized.split("\n"):
        if not line.strip():continue
        b=utf16(line);pos=0
        while pos<len(b):
            end=min(pos+1600,len(b))
            if end<len(b) and 0xD800<=int.from_bytes(b[end-2:end],"little")<=0xDBFF:end-=2
            part=b[pos:end].decode("utf-16-le")
            if part.strip():rows.append({"id":"s"+str(len(rows)),"text":part,"utf16Length":len(utf16(part))//2,"sha256":sha(part)})
            pos=end
    require(0<len(rows)<=128)
    return rows
def source(inputs,now_ms):
    raw=base64.b64decode(inputs["material"]["base64"],validate=True)
    require(len(raw)<=128*1024)
    s=strict_json(raw.decode("utf-8"))
    require(isinstance(s,dict) and set(s)=={"sourceVersionId","canonicalUrl","title","publisher","publishedAt","checkedAt","reviewDueAt","effectiveUntil","region","license","attribution","authorizationId","text"})
    require(all(text(s[k],n) for k,n in {"sourceVersionId":96,"canonicalUrl":2000,"title":180,"publisher":160,"region":80,"attribution":400,"authorizationId":96}.items()))
    require(isinstance(s["text"],str) and len(utf16(s["text"]))<=131072 and "\0" not in s["text"])
    require(s["license"] in ("CC0-1.0","CC-BY-4.0","OGL-3.0","owned","explicit-permission"))
    url=urlsplit(s["canonicalUrl"])
    require(url.scheme=="https" and url.hostname and "." in url.hostname and url.username is None and url.password is None and not url.port and not url.fragment and not url.hostname.endswith((".local",".internal",".localhost",".home.arpa",".test",".invalid")) and not re.search(r"^[0-9]+\.",url.hostname))
    now=datetime.fromtimestamp(now_ms/1000,timezone.utc).date().isoformat()
    require(all(iso(s[k]) for k in ("publishedAt","checkedAt","reviewDueAt")) and s["publishedAt"]<=s["checkedAt"]<=now<=s["reviewDueAt"])
    require(not s["effectiveUntil"] or iso(s["effectiveUntil"]) and s["checkedAt"]<s["effectiveUntil"] and now<s["effectiveUntil"])
    norm=unicodedata.normalize("NFC",s["text"].replace("\r\n","\n").replace("\r","\n")).strip()
    return {**{k:v for k,v in s.items() if k!="text"},"materialHash":sha(raw),"normalizedHash":sha(norm),"normalizerVersion":NORMALIZER},make_segments(norm)
def dump(v):return json.dumps(v,ensure_ascii=False,separators=(",",":"))
def check(inputs,now_ms):
    candidate=inputs["candidate"]
    try:
        meta,segments=source(inputs,now_ms)
        c=strict_json(candidate);report=strict_json(inputs["report"])
        require(isinstance(c,dict) and set(c)=={"schemaVersion","sourceVersionId","materialHash","normalizedHash","facts","qa","tags"} and c["schemaVersion"]==1)
        require(all(c[k]==meta[k] for k in ("sourceVersionId","materialHash","normalizedHash")))
        require(isinstance(c["facts"],list) and 1<=len(c["facts"])<=24)
        segs={row["id"]:row["text"] for row in segments};seen=set()
        for f in c["facts"]:
            require(isinstance(f,dict) and set(f)=={"text","segmentId","startUtf16","endUtf16","quoteHash","kind"} and text(f["text"],1000) and f["kind"] in ("fact","condition","exception"))
            require(type(f["startUtf16"]) is int and type(f["endUtf16"]) is int)
            b=utf16(segs[f["segmentId"]]);start=f["startUtf16"]*2;end=f["endUtf16"]*2
            require(0<=start<end<=len(b))
            quote=b[start:end].decode("utf-16-le")
            require(quote==f["text"] and sha(quote)==f["quoteHash"] and quote not in seen)
            seen.add(quote)
        require(isinstance(c["qa"],list) and 1<=len(c["qa"])<=12 and all(isinstance(q,dict) and set(q)=={"question","answerFactIndex"} and text(q["question"],240) and type(q["answerFactIndex"]) is int and 0<=q["answerFactIndex"]<len(c["facts"]) for q in c["qa"]))
        require(isinstance(c["tags"],list) and len(c["tags"])<=12 and all(text(t,40) for t in c["tags"]))
        require(isinstance(report,dict) and set(report)=={"verdict","reviewedFactIndexes","reason"} and report["verdict"]=="pass" and report["reviewedFactIndexes"]==list(range(len(c["facts"]))) and text(report["reason"],2000))
        return {"status":"pass","candidate":candidate,"report":inputs["report"]}
    except (ValueError,KeyError,TypeError,UnicodeError,OverflowError):
        return {"status":"fail","candidate":candidate,"report":dump({"error":"knowledge evidence gate rejected"})}
def main():
    invocation=strict_json(sys.stdin.read());inputs=invocation["inputs"];now=invocation["nowMs"]
    mode,=sys.argv[1:]
    if mode=="index":
        meta,segments=source(inputs,now)
        result={"evidence":dump(meta),"segments":dump(segments)}
    elif mode=="validate":result=check(inputs,now)
    else:raise ValueError("mode")
    print(dump(result))
if __name__=="__main__":main()
