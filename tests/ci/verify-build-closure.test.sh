#!/usr/bin/env bash
# The counterfactuals for `scripts/ci/verify-build-closure.sh`.
#
# The script's value is that an INCOMPLETE closure fails. Each case below is a way a
# plausible-looking manifest can be unusable, driven against a stub fixture so no
# network and no Maven run is needed.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/scripts/ci/verify-build-closure.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fails=0
check() {
  local label="$1" want="$2" got="$3"
  if [ "$want" = "$got" ]; then printf 'ok   %s\n' "$label"
  else printf 'FAIL %s: want %s got %s\n' "$label" "$want" "$got"; fails=$((fails+1)); fi
}

POM_SHA="$(sha256sum "$ROOT/plugins/hello-java/pom.xml" 2>/dev/null | cut -d' ' -f1 || shasum -a 256 "$ROOT/plugins/hello-java/pom.xml" | cut -d' ' -f1)"

good() {
  cat > "$TMP/m.txt" <<MANIFEST
# TASK-52 build dependency closure
# fingerprint pom=$POM_SHA maven=3.9.16 jdk=21 os=Linux/x64 profiles=none args=-B
# fields: sha256  size  coordinate  origin  path
aaa  1  org.springframework.boot:spring-boot-starter-parent:pom:3.3.5  central  p/parent/3.3.5/parent-3.3.5.pom
bbb  1  org.apache.maven.plugins:maven-compiler-plugin:jar:3.13.0  central  c/compiler/3.13.0/compiler.jar
ccc  1  org.apache.maven.plugins:maven-jar-plugin:jar:3.4.2  central  j/jar/3.4.2/jar.jar
ddd  1  org.apache.maven.plugins:maven-resources-plugin:jar:3.3.1  central  r/res/3.3.1/res.jar
eee  1  org.springframework.boot:spring-boot-maven-plugin:jar:3.3.5  central  s/sbm/3.3.5/sbm.jar
MANIFEST
}

# 1. a complete closure passes
good
bash "$SCRIPT" "$TMP/m.txt" >/dev/null 2>&1
check "a complete closure passes" 0 "$?"

# 2. THE ONE THAT MATTERS: no parent POM -> a cold build cannot even load the project
grep -v 'spring-boot-starter-parent' "$TMP/m.txt" > "$TMP/m2.txt"
bash "$SCRIPT" "$TMP/m2.txt" >/dev/null 2>&1
check "a closure without the parent POM fails" 1 "$?"

# 3. build plugins missing -> this is the runtime manifest, not a closure
good
grep -vE 'maven-(compiler|jar|resources)-plugin|spring-boot-maven-plugin' "$TMP/m.txt" > "$TMP/m3.txt"
bash "$SCRIPT" "$TMP/m3.txt" >/dev/null 2>&1
check "a closure without build plugins fails" 1 "$?"

# 4. a download failure marker -> restoring it hides a real fetch
good
printf 'fff  1  x:y:jar:1  central  x/y/1/y-1.0.jar.lastUpdated\n' >> "$TMP/m.txt"
bash "$SCRIPT" "$TMP/m.txt" >/dev/null 2>&1
check "a failure marker in the manifest fails" 1 "$?"

# 5. POM changed -> the closure describes a different project
good
sed 's/pom=[0-9a-f]*/pom=0000000000000000000000000000000000000000000000000000000000000000/' "$TMP/m.txt" > "$TMP/m5.txt"
bash "$SCRIPT" "$TMP/m5.txt" >/dev/null 2>&1
check "a stale POM fingerprint fails" 1 "$?"

# 6. --verify with a repository missing an artifact
good
mkdir -p "$TMP/repo"
bash "$SCRIPT" "$TMP/m.txt" --verify "$TMP/repo" >/dev/null 2>&1
check "--verify reports missing artifacts" 1 "$?"

# 7. --verify with the artifacts present and correct
good
mkdir -p "$TMP/repo2"
python3 - "$TMP/m.txt" "$TMP/repo2" <<'PY'
import hashlib, pathlib, sys
manifest, repo = sys.argv[1], pathlib.Path(sys.argv[2])
lines = []
for line in pathlib.Path(manifest).read_text().splitlines():
    if line.startswith('#') or not line.strip():
        lines.append(line); continue
    f = line.split()
    rel = f[-1]
    target = repo / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(b'x')
    digest = hashlib.sha256(b'x').hexdigest()
    lines.append(f'{digest}  {len(b"x")}  {f[2]}  {f[3]}  {rel}')
pathlib.Path(manifest).write_text('\n'.join(lines) + '\n')
PY
bash "$SCRIPT" "$TMP/m.txt" --verify "$TMP/repo2" >/dev/null 2>&1
check "--verify passes when every hash matches" 0 "$?"

# 8. --verify with a TAMPERED artifact
good
mkdir -p "$TMP/repo3"
python3 - "$TMP/m.txt" "$TMP/repo3" <<'PY'
import hashlib, pathlib, sys
manifest, repo = sys.argv[1], pathlib.Path(sys.argv[2])
lines = []
for line in pathlib.Path(manifest).read_text().splitlines():
    if line.startswith('#') or not line.strip():
        lines.append(line); continue
    f = line.split(); rel = f[-1]
    target = repo / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(b'tampered' if rel.endswith('sbm.jar') else b'x')
    body = b'tampered' if rel.endswith('sbm.jar') else b'x'
    lines.append(f'{hashlib.sha256(body).hexdigest()}  {len(body)}  {f[2]}  {f[3]}  {rel}')
pathlib.Path(manifest).write_text('\n'.join(lines) + '\n')
PY
# Rewrite one recorded hash to disagree with the file on disk.
sed -i.bak 's/^[0-9a-f]\{64\}  \([0-9]*\)  \(.*spring-boot-maven-plugin.*\)/0000000000000000000000000000000000000000000000000000000000000000  \1  \2/' "$TMP/m.txt"
rm -f "$TMP/m.txt.bak"
bash "$SCRIPT" "$TMP/m.txt" --verify "$TMP/repo3" >/dev/null 2>&1
check "--verify reports a tampered artifact" 1 "$?"

printf 'build-closure selftest: %d failure(s)\n' "$fails"
if [ "$fails" -gt 0 ]; then exit 1; fi
exit 0
