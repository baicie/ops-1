"""U6 static exercises. Entry point: zeus-local.py --rollback or --platform-only."""
import gzip
import hashlib
from html.parser import HTMLParser
import http.client
import io
import json
import os
from pathlib import Path
import re
import select
import shutil
import stat
import subprocess
import time

APPS = {"admin": "platform-console", "app": "ops-web"}
DEEP = {"admin": "/admin/overview", "app": "/app/observability?state=attention"}
MIB = 1024 * 1024
MAX_FILE = 16 * MIB
ASSET = re.compile(r"[A-Za-z0-9_.-]{1,100}-[A-Za-z0-9_-]{8,32}\.(?:css|js)")


def check(condition):
    if not condition:
        raise RuntimeError("rollback check failed")


def sha(data):
    return hashlib.sha256(data).hexdigest()


class Entry(HTMLParser):
    """Only local Vite modules and stylesheets are supported by this rehearsal."""
    def __init__(self):
        super().__init__()
        self.modules = []
        self.styles = []
        self.preloads = []

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        check(tag != "base" and len(values) == len(attrs))
        if tag == "script":
            check(values.get("type") == "module")
            self.modules.append(values["src"])
        if tag == "link":
            rel = values.get("rel")
            if rel == "stylesheet":
                self.styles.append(values["href"])
            elif rel == "modulepreload":
                self.preloads.append(values["href"])
            else:
                check(rel == "icon" and values["href"] == "/favicon.svg")


def input_files(root):
    check(not root.is_symlink() and root.is_dir())
    assets = root / "assets"
    check(not assets.is_symlink() and assets.is_dir())
    for path in root.iterdir():
        check(path == assets or path.name == "index.html")
    index = root / "index.html"
    check(not index.is_symlink() and index.is_file())
    yield index
    for path in assets.iterdir():
        check(ASSET.fullmatch(path.name) and not path.is_symlink() and path.is_file())
        yield path


def bounded_file(path, limit):
    before = path.lstat()
    check(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and 0 < before.st_size <= limit)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as src:
        opened = os.fstat(src.fileno())
        check((before.st_dev, before.st_ino, before.st_size) == (opened.st_dev, opened.st_ino, opened.st_size))
        data = src.read(before.st_size + 1)
    check(len(data) == before.st_size)
    return data


def source_path(path, pin, *excluded):
    check(isinstance(path, Path) and path.is_absolute() and not path.is_symlink() and path.is_dir())
    check(isinstance(pin, str) and re.fullmatch(r"[a-f0-9]{64}", pin))
    source = path.resolve(strict=True)
    for other in excluded:
        other = other.resolve()
        check(not source.is_relative_to(other) and not other.is_relative_to(source))
    return source


def releases(args, root, scratch):
    """Require two explicit, independently pinned Zeus releases outside the repository."""
    first = source_path(args.previous_dir, args.previous_sha256, root, scratch)
    second = source_path(args.current_dir, args.current_sha256, root, scratch, first)
    check(args.previous_sha256 != args.current_sha256)
    return [("a", first, args.previous_sha256), ("b", second, args.current_sha256)]


def dist(site, build, app):
    return site.root / build / "apps" / APPS[app] / "dist"


def raw_entry(item):
    return {**item, "bytes": item["bytes"]["raw"]}


def verify_release(site, root, build, expected, target, bundles):
    # Re-parse the private bytes. Even a correctly pinned old report or a
    # forged claim about the renderer must not be sufficient to start a site.
    audit = subprocess.run(["node", str(root / "tests/ci/zeus-bundle.mjs"),
                            "--root", str(site.root / build), "--target", target, "--json"],
                           cwd=root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, timeout=90)
    check(audit.returncode == 0 and 0 < len(audit.stdout) <= 4 * MIB)
    observed = json.loads(audit.stdout)
    for document in (expected, observed):
        check(document["format"] == "opsweave-zeus-bundle-v1" and document["target"] == target)
        check(document["issues"] == [] and set(document["apps"]) == {APPS[app] for app in bundles})
        check(document["lockSha256"] == observed["lockSha256"])
        for app, bundle in bundles.items():
            row = document["apps"][APPS[app]]
            check(row["issues"] == [] and row["unresolvedDynamic"] == 0)
            measured = observed["apps"][APPS[app]]
            check(row["locked"] == measured["locked"] and row["entries"] == measured["entries"])
            check(len(row["files"]) + 1 == len(bundle["files"]) and row["html"]["sha256"] == bundle["html"])
            # Encoding sizes may vary between Node versions, but raw byte
            # counts, import edges and renderer flags must match exactly.
            check(row["html"]["bytes"]["raw"] == measured["html"]["bytes"]["raw"])
            check([raw_entry(item) for item in row["files"]] == [raw_entry(item) for item in measured["files"]])
            files = {f"/{app}/" + item["name"]: item["sha256"] for item in row["files"]}
            check({**files, f"/{app}/index.html": bundle["html"]} == bundle["files"])
            bundle["vite"] = row["locked"]["vite"]
            bundle["lock"] = observed["lockSha256"]


def require_distinct(bundles):
    check(set(bundles["a"]) == set(bundles["b"]) and bundles["a"])
    for app in bundles["a"]:
        a, b = bundles["a"][app], bundles["b"][app]
        check(a["html"] != b["html"] and a["files"][a["module"]] != b["files"][b["module"]])
        check(a["module"] not in b["files"] and b["module"] not in a["files"])
        for common in a["files"].keys() & b["files"].keys():
            if common != f"/{app}/index.html":
                check(a["files"][common] == b["files"][common])


def snapshot(site, root, report, *, console_only=False):
    records = releases(site.args, root, site.root)
    bundles = snapshot_records(site, root, report, records, console_only=console_only)
    require_distinct(bundles)
    return bundles


def snapshot_baseline(site, root, report, release, pin, *, console_only=False):
    """Single-build development evidence only. Never use as a two-release rehearsal."""
    source = source_path(release, pin, root, site.root)
    check(source == release)
    return snapshot_records(site, root, report, [("a", source, pin)], console_only=console_only)


def snapshot_records(site, root, report, records, *, console_only=False):
    bundles = {}
    apps = {"admin": APPS["admin"]} if console_only else APPS
    target = "platform" if console_only else "runtime"
    total = count = 0
    initial = len(records) == 1
    for build, release, pin in records:
        check(not (site.root / build).exists() and not (site.root / build).is_symlink())
        check({item.name for item in release.iterdir()} == {"zeus-bundle.json", "pnpm-lock.yaml", *apps.values()})
        data = bounded_file(release / "zeus-bundle.json", 4 * MIB)
        check(sha(data) == pin)
        expected = json.loads(data)
        lock = bounded_file(release / "pnpm-lock.yaml", 4 * MIB)
        check(expected["lockSha256"] == sha(lock))
        (site.root / build).mkdir(mode=0o700)
        with (site.root / build / "pnpm-lock.yaml").open("xb") as dest:
            dest.write(lock)
        bundles[build] = {}
        for app, name in apps.items():
            source = release / name
            dest = dist(site, build, app)
            (dest / "assets").mkdir(parents=True)
            files = {}
            for path in input_files(source):
                count += 1
                check(count <= 256)
                data = bounded_file(path, min(MAX_FILE, 64 * MIB - total))
                total += len(data)
                relative = path.relative_to(source).as_posix()
                output = dest / relative
                with output.open("xb") as out:
                    out.write(data)
                output.chmod(0o400)
                files[f"/{app}/{relative}"] = sha(data)
            html = f"/{app}/index.html"
            entry = Entry()
            entry.feed((dest / "index.html").read_text())
            entry.close()
            check(len(entry.modules) == len(entry.styles) == 1)
            module, style = entry.modules[0], entry.styles[0]
            check(module.endswith(".js") and style.endswith(".css"))
            check(all(key in files for key in [module, style, *entry.preloads]))
            tree = sha(json.dumps(files, sort_keys=True, separators=(",", ":")).encode())
            bundles[build][app] = dict(files=files, module=module, style=style, html=files[html], tree=tree)
        verify_release(site, root, build, expected, target, bundles[build])
        for app, bundle in bundles[build].items():
            report("baseline-snapshot" if initial else "rollback-snapshot", build=build, app=app,
                   tree=bundle["tree"], files=bundle["files"], reportSha256=pin)
    report("baseline-pinned" if initial else "rollback-pinned", fileCount=count, bytes=total)
    return bundles


def verify_files(site, build, bundles, kernel, digest):
    check(digest(site.args.kernel) == kernel)
    for app, bundle in bundles[build].items():
        root = dist(site, build, app)
        files = {f"/{app}/{path.relative_to(root)}": digest(path) for path in input_files(root)}
        check(files == bundle["files"])


def probe(site, path, **headers):
    check(site.kernel.poll() is None)
    conn = http.client.HTTPConnection("127.0.0.1", site.port, timeout=5)
    try:
        conn.request("GET", path, headers=headers)
        reply = conn.getresponse()
        body = reply.read(MAX_FILE + 65537)
        check(len(body) <= MAX_FILE + 65536)
        return reply.status, reply.headers, body
    finally:
        conn.close()


def static_checks(site, build, bundles, tags):
    missing = verified = 0
    for app, bundle in bundles[build].items():
        files = bundle["files"]
        other = {} if set(bundles) == {"a"} else bundles["b" if build == "a" else "a"][app]["files"]
        for path in (other.keys() - files.keys()) | {f"/{app}/assets/absent-u6-check.{ext}" for ext in ("js", "css")}:
            status, headers, body = probe(site, path)
            check(status == 404 and headers.get_content_type() != "text/html" and b"<html" not in body.lower())
            missing += 1
        paths = {f"/{app}": bundle["html"], DEEP[app]: bundle["html"]}
        if app == "app":
            paths["/app/home"] = bundle["html"]
        paths.update({key: value for key, value in files.items() if "/assets/" in key})
        for path, expected in paths.items():
            # Require a new shell even if the previous browser sent its old validator.
            prior = {"If-None-Match": tags[path]} if path in tags else {}
            status, headers, body = probe(site, path, **prior)
            check(status == 200 and sha(body) == expected)
            media = headers.get_content_type()
            if path.endswith(".js"):
                check(media in ("text/javascript", "application/javascript"))
            elif path.endswith(".css"):
                check(media == "text/css")
            else:
                check(media == "text/html" and headers.get("cache-control") == "no-cache")
                tags[path] = headers.get("etag")
            tag = headers.get("etag")
            check(tag and headers.get("cache-control"))
            status, cached, empty = probe(site, path, **{"If-None-Match": tag})
            check(status == 304 and not empty and cached.get("cache-control") == headers.get("cache-control"))
            if len(body) > 256:
                status, compressed, raw = probe(site, path, **{"Accept-Encoding": "gzip"})
                check(status == 200 and compressed.get("content-encoding") == "gzip")
                with gzip.GzipFile(fileobj=io.BytesIO(raw)) as stream:
                    check(stream.read(len(body) + 1) == body)
            verified += 1
    return dict(staticReads=verified, missing404=missing)


def budget(root):
    # The four snapshots have a hard cap. Also stop between phases on PG,
    # browser profile or log growth. The latter is a check, not a disk quota.
    total = 0
    for folder, _, files in os.walk(root):
        for name in files:
            try:
                total += (Path(folder) / name).lstat().st_size
            except FileNotFoundError:
                pass  # Chromium/PG may rotate a file between list and stat.
        check(total <= 512 * MIB)
    check(shutil.disk_usage(root).free >= 256 * MIB)
    return total


def state(site, bootstrap):
    # The single initial grant is a disposable fixture, never a product mutation.
    seed = """
        INSERT INTO kernel.application_grants(application_id,user_id)
          SELECT 'opsweave.ops',id FROM kernel.users WHERE email='manager@example.invalid'
          ON CONFLICT DO NOTHING;
    """ if bootstrap else ""
    row = site.sql(f"""
        DO $$ BEGIN
          IF current_setting('data_directory') <> '{site.root}/pg'
             OR current_setting('listen_addresses') <> '' OR inet_server_addr() IS NOT NULL
          THEN RAISE EXCEPTION 'Not the private fixture'; END IF;
        END $$;
        {seed}
        SELECT u.id,pg_postmaster_start_time(),
          (SELECT count(*) FROM kernel.nodes),
          (SELECT count(*) FROM kernel.plugin_packages),
          (SELECT count(*) FROM kernel.pipeline_jobs)
        FROM kernel.users u JOIN kernel.application_grants g ON u.id=g.user_id
        WHERE u.email='manager@example.invalid' AND NOT u.disabled AND u.role='admin'
          AND g.application_id='opsweave.ops';
    """)
    check(re.fullmatch(r"[a-f0-9-]{36}\|[^|\n]+\|0\|0\|0", row))
    return row


def create_viewer(site):
    # state() has checked the private PG and original admin. Only permit
    # this extra fixture on a clean installation, before any browser login.
    check(site.sql("""
        SELECT count(*), count(*) FILTER (WHERE id='00000000-0000-4000-8000-0000000000a1'
                 AND role='viewer' AND email='automation@opsweave.invalid' AND password_hash='!'),
               (SELECT count(*) FROM kernel.sessions),
               (SELECT count(*) FROM kernel.audit_events WHERE event_type IN ('user.created','user.updated'))
          FROM kernel.users;
    """) == "2|1|0|0")
    site.login("manager")
    account = site.api("manager", "/api/v1/users", method="POST",
                       data={**site.users["viewer"], "displayName": "Temporary viewer", "role": "viewer"})
    site.login("viewer")
    check(account["id"] == site.users["viewer"]["userId"] != site.users["manager"]["userId"])
    return account["id"]


def viewer_version(site, disabled):
    # Compare xmin within this single short-lived PG only, never across
    # databases. Count all changes as well as those by the expected actor.
    row = site.sql("""
        WITH changes AS (
            SELECT e.event_type, e.details->>'disabled' AS disabled
              FROM kernel.audit_events e
              JOIN kernel.users a ON e.actor_id = a.id::text
              JOIN kernel.users u ON e.subject_id = u.id::text
             WHERE e.actor_type='USER' AND e.subject_type='user' AND e.result='CONFIRMED'
               AND a.role='admin' AND a.email='manager@example.invalid' AND NOT a.disabled
               AND u.email='viewer@example.invalid'
        )
        SELECT id, xmin::text, disabled, (SELECT count(*) FROM kernel.users),
               (SELECT count(*) FROM kernel.audit_events WHERE event_type IN ('user.created','user.updated')),
               (SELECT count(*) FROM changes WHERE event_type='user.created'),
               (SELECT count(*) FROM changes WHERE event_type='user.updated' AND disabled='true')
          FROM kernel.users WHERE email='viewer@example.invalid' AND role='viewer'
           AND display_name='Temporary viewer';
    """).split("|")
    check(len(row) == 7 and row[0] == site.users["viewer"]["userId"] and row[1].isdecimal())
    check(row[2:] == (["t", "3", "2", "1", "1"] if disabled else ["f", "3", "1", "1", "0"]))
    # Reuse the original cookie, including after the second restart.
    reply = site.api("viewer", "/api/v1/auth/me", status=401 if disabled else 200)
    if not disabled:
        check(reply["user"]["id"] == row[0] and reply["user"]["role"] == "viewer")
    return row[1]


def platform_checks(site, report, stale=False):
    # A public missing-feature response distinguishes the intended binary
    # from a full product that just happens to have no Ops assets mounted.
    status, headers, body = probe(site, "/api/v1/telemetry/events")
    check(status == 404 and headers.get_content_type() == "application/json"
          and json.loads(body)["code"] == "BUSINESS_ROUTE_NOT_BUILT")
    paths = ("/app", "/app/", "/app/index.html", "/app/home", DEEP["app"],
             "/app/incidents", "/app/assets/legacy.js")
    for path in paths:
        status, headers, body = probe(site, path)
        check(status == 404 and headers.get_content_type() != "text/html"
              and b"<html" not in body.lower() and b"legacy-ops-marker" not in body)
    check(probe(site, "/api/v1/incidents")[0] == 401)
    report("platform-boundary", staleMount=stale, missingOps=len(paths),
           publicBusiness404=True, anonymousIncident401=True)


def browser_phase(browser, request, bundles, report):
    browser.stdin.write(json.dumps(request).encode() + b"\n")
    browser.stdin.flush()
    if not select.select([browser.stdout], [], [], 120)[0]:
        report("rollback-browser-failed", stage="timeout")
        raise TimeoutError("browser phase timed out")
    response = browser.stdout.readline(512).decode()
    phase = request["phase"]
    prefix = "verified " + phase + " "
    if not response.startswith(prefix) or not response.endswith("\n"):
        response = response.strip()
        stage = re.fullmatch(r"failed ([a-z-]{1,40})", response)
        report("rollback-browser-failed", stage=stage[1] if stage else "protocol")
        raise RuntimeError("browser verification failed")
    recovered = json.loads(response[len(prefix):])
    expected = set() if phase == "initial" else set(request["assets"])
    check(isinstance(recovered, dict) and set(recovered) == expected)
    if set(bundles) == {"a"}:
        check(phase in ("initial", "restore") and request["build"] == "a")
        check(request["assets"] == bundles["a"])
        for app, path in recovered.items():
            check(path == bundles["a"][app]["module"])
        return recovered
    previous = bundles["a" if phase == "upgrade" else "b"]
    for app, path in recovered.items():
        old = previous[app]
        check(isinstance(path, str) and path.startswith(f"/{app}/assets/") and path.endswith(".js"))
        check(path in old["files"] and path not in request["assets"][app]["files"])
    return recovered


def close_browser(browser):
    # Closing a buffered pipe can retry the write that failed during upgrade.
    try:
        try:
            browser.stdin.close()
        finally:
            browser.stdout.close()
    finally:
        if browser.poll() is None:
            try:
                browser.wait(timeout=10)
            except subprocess.TimeoutExpired:
                browser.terminate()
                try:
                    browser.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    browser.kill()
                    browser.wait(timeout=5)


def run(site, local, browsers):
    report, digest = local["report"], local["digest"]
    check(site.root.parent == Path("/tmp").resolve() and re.fullmatch(r"ow-zeus-\w{8}", site.root.name))
    check(site.root.stat().st_mode & 0o077 == 0 and site.url == f"http://127.0.0.1:{site.port}")
    check(shutil.disk_usage(site.root).free >= 768 * MIB)
    kernel = digest(site.args.kernel)
    platform = site.args.platform_only
    write = site.args.rollback_write
    check(not write or (site.args.rollback and not platform))
    scope = "private-static-viewer-write" if write else "private-static-read-only"
    report("rollback-local", kernel=kernel, scope=scope, platformOnly=platform)
    bundles = snapshot(site, local["ROOT"], report, console_only=platform)
    site.init_db()
    (site.root / "origin").write_text(site.url)
    db, tags = None, {}

    def mount(build, bootstrap=False):
        nonlocal db
        budget(site.root)
        verify_files(site, build, bundles, kernel, digest)
        site.args.console_dist = dist(site, build, "admin")
        site.args.ops_web_dist = None if platform else dist(site, build, "app")
        site.start("off", bootstrap=bootstrap)
        if platform:
            platform_checks(site, report)
        current = state(site, bootstrap)
        if bootstrap:
            db = current
        check(current == db)
        return static_checks(site, build, bundles, tags)

    phase = "initial"
    command = ["node", str(Path(__file__).with_suffix(".mjs"))]
    if write:
        command.append("--rollback-write")
    if platform:
        command.append("--platform-only")
        if site.args.platform_shots:
            (site.root / "screens").mkdir(mode=0o700)
            command.append("--screens")
    browser = subprocess.Popen(
        command, cwd=site.root,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        env=dict(site.env, PLAYWRIGHT_BROWSERS_PATH=str(browsers.resolve())))
    try:
        for phase, build in (("initial", "a"), ("upgrade", "b"), ("restore", "a")):
            start = time.monotonic()
            report("rollback-trigger", phase=phase, build=build)
            checks = mount(build, phase == "initial")
            ready = int((time.monotonic() - start) * 1000)
            request = dict(phase=phase, build=build, assets=bundles[build])
            if phase == "initial":
                # Site.login augments the in-memory test user with userId.
                request.update(origin=site.url, user=site.users["manager"].copy(), uid=db.split("|")[0])
                if write:
                    request["viewerId"] = create_viewer(site)
                    version = viewer_version(site, False)
            elif write:
                check(viewer_version(site, phase == "restore") == version)
            recovered = browser_phase(browser, request, bundles, report)
            if phase == "restore":
                browser.stdin.close()
                check(browser.wait(timeout=15) == 0)
            check(site.kernel.poll() is None and state(site, False) == db)
            verify_files(site, build, bundles, kernel, digest)
            if write:
                disabled = phase != "initial"
                observed = viewer_version(site, disabled)
                check((observed != version) == (phase == "upgrade"))
                version = observed
                report("rollback-viewer", phase=phase, disabled=disabled, originalSession=401 if disabled else 200,
                       confirmedCreates=1, confirmedDisables=int(disabled), versionChanged=phase == "upgrade")
            elapsed = int((time.monotonic() - start) * 1000)
            report("rollback-verified", phase=phase, build=build, staticReadyMs=ready,
                   verifiedMs=elapsed, oldTabs=0 if phase == "initial" else len(bundles[build]),
                   recoveredModule404s=recovered, businessWrites=int(write and phase != "restore"),
                   temporaryBytes=budget(site.root), **checks)
            check(elapsed <= 900_000)
    except BaseException:
        # Preserve the trigger even if cleanup or the secondary check also fails.
        try:
            close_browser(browser)
        except Exception as error:
            report("rollback-browser-cleanup-failed", error=type(error).__name__)
        if phase == "upgrade":
            # Do not turn a failed B into a passing test. Recheck the pinned A
            # before remounting it, with no browser traffic and no second login.
            report("rollback-abort", recovery="static-only")
            tags.clear()
            try:
                checks = mount("a")
            except Exception as error:
                report("rollback-abort-restore-failed", error=type(error).__name__)
            else:
                report("rollback-abort-restored", scope="static-only", **checks)
        raise
    else:
        close_browser(browser)
    if platform:
        # Only a marked, disposable fixture may be used here, never an external bundle.
        stale = site.root / "legacy-ops"
        (stale / "assets").mkdir(parents=True)
        (stale / "index.html").write_bytes(b"<html>legacy-ops-marker</html>")
        (stale / "assets/legacy.js").write_bytes(b"/*legacy-ops-marker*/")
        site.args.ops_web_dist = stale
        site.start("off")
        platform_checks(site, report, stale=True)
        check(state(site, False) == db)
        verify_files(site, "a", bundles, kernel, digest)
        status, _, body = probe(site, DEEP["admin"])
        check(status == 200 and sha(body) == bundles["a"]["admin"]["html"])
        if site.args.platform_shots:
            screens = site.root / "screens"
            names = {f"{build}-{width}-{theme}-{lang}.png" for build in ("a", "b")
                     for width in (390, 1024, 1440) for theme in ("light", "dark") for lang in ("en", "zh-CN")}
            check(not screens.is_symlink() and {p.name for p in screens.iterdir()} == names)
            budget(site.root)
            site.args.platform_shots.mkdir(mode=0o700)
            for name in sorted(names):
                path = screens / name
                check(path.is_file() and not path.is_symlink() and 0 < path.stat().st_size <= 4 * MIB)
                with path.open("rb") as src, (site.args.platform_shots / name).open("xb") as dest:
                    shutil.copyfileobj(src, dest)
            report("platform-screens", screenshots=len(names))
        report("passed", scope="platform-only static A-B-A, private loopback, no OCI",
               oldTabs=2, temporaryBytes=budget(site.root))
    elif write:
        report("passed", scope="dual static A-B-A, temporary viewer, private loopback, no OCI",
               oldTabs=4, businessWrites=2, droppedReplies=1, automaticResubmissions=0)
    else:
        report("passed", scope="dual static A-B-A, private loopback, no OCI", oldTabs=4)
