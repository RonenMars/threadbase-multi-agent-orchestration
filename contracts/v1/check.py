"""Contract v1 self-check. Run: /usr/bin/python3 -I check.py   (stdlib only; exit 0 means every check passed)

1. SHA256SUMS lists every file here except itself, and every digest matches.
2. Every JSON file parses; every schema uses only the keyword subset below.
3. Input schemas are strict (every `type: object` is closed or a map); output schemas never close an object.
   The rule is checked inside each file and is not followed through a `$ref` into another file.
4. Every examples/<name>.valid.json validates and every examples/<name>.invalid.json is refused.
"""
import hashlib
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
INPUTS = {"workflow-definition", "start-input", "run-config"}
OUTPUTS = {"artifact-ref", "task-result", "verdict", "progress-event", "run-manifest", "failure-class"}
KEYWORDS = {"$schema", "$id", "$ref", "$defs", "title", "description", "type", "const", "enum", "properties",
            "required", "additionalProperties", "propertyNames", "items", "minItems", "uniqueItems", "minimum",
            "maximum", "minLength", "maxLength", "pattern", "oneOf", "anyOf", "allOf", "not", "if", "then"}
EXPECT = {  # the one rule each invalid example breaks; any other refusal fails the check
    "artifact-ref": "$.artifactId: does not match",
    "failure-class": '"out_of_memory" is not an allowed value',
    "progress-event": "$: missing seq",
    "run-config": "$.repos.app: does not match",
    "run-manifest": '$.status: "paused" is not an allowed value',
    "start-input": "$: unknown field priority",
    "task-result": '$.status: "running" is not an allowed value',
    "verdict": "$.checks[1].mandatory: must equal false",
    "workflow-definition": "$.permissionProfiles.confined.env[2]: does not match",
}
PY = {"string": str, "boolean": bool, "object": dict, "array": list, "null": type(None)}


def load(rel):
    return json.loads((ROOT / rel).read_text(encoding="utf-8"))


def same(a, b):  # JSON equality: True is not 1
    return json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True)


def is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def is_type(v, t):
    if t == "integer":
        return isinstance(v, int) and not isinstance(v, bool)
    return is_num(v) if t == "number" else isinstance(v, PY[t])


def errors(s, v, doc, at="$"):
    """Validate value v against schema s (doc is the file s lives in). Returns a list of messages."""
    if "$ref" in s:
        ref = s["$ref"]
        if ref.startswith("#/$defs/"):
            return errors(doc["$defs"][ref[8:]], v, doc, at)
        other = load(ref)
        return errors(other, v, other, at)
    if "type" in s:
        types = s["type"] if isinstance(s["type"], list) else [s["type"]]
        if not any(is_type(v, t) for t in types):
            return [f"{at}: expected {'|'.join(types)}"]
    e = []
    if "const" in s and not same(v, s["const"]):
        e.append(f"{at}: must equal {json.dumps(s['const'])}")
    if "enum" in s and not any(same(v, x) for x in s["enum"]):
        e.append(f"{at}: {json.dumps(v)} is not an allowed value")
    if isinstance(v, str):
        if len(v) < s.get("minLength", 0) or len(v) > s.get("maxLength", len(v)):
            e.append(f"{at}: length out of range")
        # a final `$` must not accept a trailing newline (JSON Schema regexes are ECMA-262; Python's `$` does)
        if "pattern" in s and not re.search(re.sub(r"\$$", r"\\Z", s["pattern"]), v):
            e.append(f"{at}: does not match {s['pattern']}")
    if is_num(v) and (v < s.get("minimum", v) or v > s.get("maximum", v)):
        e.append(f"{at}: out of range")
    if isinstance(v, list):
        if len(v) < s.get("minItems", 0):
            e.append(f"{at}: too few items")
        if s.get("uniqueItems") and len({json.dumps(x, sort_keys=True) for x in v}) != len(v):
            e.append(f"{at}: duplicate items")
        if "items" in s:
            for i, x in enumerate(v):
                e += errors(s["items"], x, doc, f"{at}[{i}]")
    if isinstance(v, dict):
        props = s.get("properties", {})
        e += [f"{at}: missing {k}" for k in s.get("required", []) if k not in v]
        extra = s.get("additionalProperties")
        for k, x in v.items():
            if "propertyNames" in s:
                e += errors(s["propertyNames"], k, doc, f"{at}.<key {k}>")
            if k in props:
                e += errors(props[k], x, doc, f"{at}.{k}")
            elif extra is False:
                e.append(f"{at}: unknown field {k}")
            elif isinstance(extra, dict):
                e += errors(extra, x, doc, f"{at}.{k}")
    for sub in s.get("allOf", []):
        e += errors(sub, v, doc, at)
    if "anyOf" in s and all(errors(sub, v, doc, at) for sub in s["anyOf"]):
        e.append(f"{at}: matches no anyOf branch")
    if "oneOf" in s:
        hits = sum(1 for sub in s["oneOf"] if not errors(sub, v, doc, at))
        if hits != 1:
            e.append(f"{at}: matches {hits} oneOf branches, expected 1")
    if "not" in s and not errors(s["not"], v, doc, at):
        e.append(f"{at}: matches a refused shape")
    if "if" in s and not errors(s["if"], v, doc, at):
        e += errors(s.get("then", {}), v, doc, at)
    return e


def walk(s, name, at, out):
    """Schema lint: keyword subset, strict inputs, tolerant outputs."""
    if not isinstance(s, dict):
        out.append(f"{name} {at}: schema is not an object")
        return
    for k in s:
        if k not in KEYWORDS:
            out.append(f"{name} {at}: keyword {k} is outside the subset")
    if "$ref" in s and set(s) - {"$ref", "title", "description"}:
        out.append(f"{name} {at}: $ref with sibling keywords")
    for t in ([s["type"]] if isinstance(s.get("type"), str) else s.get("type", [])):
        if t not in PY and t not in ("integer", "number"):
            out.append(f"{name} {at}: unknown type {t}")
    if "pattern" in s:
        try:
            re.compile(s["pattern"])
        except re.error as err:
            out.append(f"{name} {at}: bad pattern ({err})")
    extra = s.get("additionalProperties")
    if name in INPUTS and s.get("type") == "object" and not (extra is False or isinstance(extra, dict)):
        out.append(f"{name} {at}: input object is neither closed nor a map")
    if name in OUTPUTS and extra is False:
        out.append(f"{name} {at}: output schema closes an object")
    for k in ("properties", "$defs"):
        for key, sub in s.get(k, {}).items():
            walk(sub, name, f"{at}/{k}/{key}", out)
    for k in ("items", "propertyNames", "not", "if", "then"):
        if k in s:
            walk(s[k], name, f"{at}/{k}", out)
    if isinstance(extra, dict):
        walk(extra, name, f"{at}/additionalProperties", out)
    for k in ("oneOf", "anyOf", "allOf"):
        for i, sub in enumerate(s.get(k, [])):
            walk(sub, name, f"{at}/{k}/{i}", out)


def main():
    problems, names = [], sorted(INPUTS | OUTPUTS)

    listed = {}
    for line in (ROOT / "SHA256SUMS").read_text(encoding="utf-8").splitlines():
        digest, rel = line.split(None, 1)
        listed[rel.lstrip("*").removeprefix("./")] = digest
    actual = {p.relative_to(ROOT).as_posix() for p in ROOT.rglob("*")
              if p.is_file() and p.name != "SHA256SUMS" and "__pycache__" not in p.parts}
    problems += [f"SHA256SUMS: not listed: {r}" for r in sorted(actual - set(listed))]
    problems += [f"SHA256SUMS: listed but missing: {r}" for r in sorted(set(listed) - actual)]
    problems += [f"SHA256SUMS: digest mismatch: {r}" for r in sorted(actual & set(listed))
                 if hashlib.sha256((ROOT / r).read_bytes()).hexdigest() != listed[r]]
    print(f"sums: {len(listed)} listed, {len(actual)} files present")

    for p in sorted(ROOT.rglob("*.json")):
        try:
            json.loads(p.read_text(encoding="utf-8"))
        except ValueError as err:
            problems.append(f"{p.relative_to(ROOT)}: does not parse ({err})")
    expected = {f"{n}.schema.json" for n in names}
    found = {p.name for p in ROOT.glob("*.schema.json")}
    problems += [f"schema set differs: {sorted(expected ^ found)}"] if expected != found else []
    if problems:
        return finish(problems)

    for n in names:
        schema, lint = load(f"{n}.schema.json"), []
        if schema.get("$schema") != "https://json-schema.org/draft/2020-12/schema":
            lint.append(f"{n}: $schema is not 2020-12")
        if schema.get("$id") != f"https://threadbase.sh/contracts/v1/{n}.schema.json":
            lint.append(f"{n}: unexpected $id")
        walk(schema, n, "#", lint)
        good = errors(schema, load(f"examples/{n}.valid.json"), schema)
        bad = errors(schema, load(f"examples/{n}.invalid.json"), schema)
        lint += [f"{n}: valid example refused: {m}" for m in good]
        if not bad:
            lint.append(f"{n}: invalid example accepted")
        elif len(bad) != 1 or EXPECT[n] not in bad[0]:
            lint.append(f"{n}: invalid example refused for another reason than {EXPECT[n]!r}: {bad}")
        kind = "input, strict" if n in INPUTS else "output, tolerant"
        print(f"{'FAIL' if lint else 'ok  '} {n} ({kind}); invalid example refused with: {bad[:1]}")
        problems += lint
    return finish(problems)


def finish(problems):
    for m in problems:
        print(f"PROBLEM {m}")
    print(f"RESULT: {'FAIL' if problems else 'PASS'} ({len(problems)} problems)")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
