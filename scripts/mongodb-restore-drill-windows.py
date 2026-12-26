import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time
import uuid

import psutil
from bson import ObjectId, json_util
from pymongo import MongoClient, ASCENDING, DESCENDING
from pymongo.errors import DuplicateKeyError, AutoReconnect

# Run only this self-contained synthetic drill. Never add real URI arguments.
if sys.argv[1:] != ["--fixture-only"] or not __debug__:
    raise SystemExit("Run with --fixture-only and assertions enabled")
# No credentials, config files, existing database names/ports or user files.
# These exact official binaries were discovered on this computer.
MONGOD = Path(r"C:\Program Files\MongoDB\Server\8.2\bin\mongod.exe")
DUMP = Path(r"C:\Program Files\MongoDB\Tools\100\bin\mongodump.exe")
RESTORE = Path(r"C:\Program Files\MongoDB\Tools\100\bin\mongorestore.exe")
WORKSPACE = Path.home().resolve()
nonce = uuid.uuid4().hex
root = WORKSPACE / ("JobCluster-drill-" + nonce)
assert not root.exists()
root.mkdir()
assert root.resolve() == root and root.parent == WORKSPACE
source_name = "jobcluster_dr_" + nonce[:16] + "_src"
target_name = "jobcluster_dr_" + nonce[:16] + "_dst"
children = []
ports = []
clients = []

def reserve_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    if port == 27017 or port in ports:
        raise RuntimeError("Unexpected port")
    ports.append(port)
    return port

def uri(port):
    assert port in ports and port != 27017
    return f"mongodb://127.0.0.1:{port}/?directConnection=true&serverSelectionTimeoutMS=3000"

def own_listener(proc, port):
    for _ in range(100):
        if proc.poll() is not None:
            raise RuntimeError("Disposable mongod exited before listening")
        try:
            conns = psutil.Process(proc.pid).net_connections(kind="tcp")
            if any(c.status == psutil.CONN_LISTEN and c.laddr.ip == "127.0.0.1"
                   and c.laddr.port == port for c in conns):
                # Reject any unexpected listener for the newly started process.
                assert all(c.laddr.ip == "127.0.0.1" and c.laddr.port == port
                           for c in conns if c.status == psutil.CONN_LISTEN)
                return
        except psutil.AccessDenied:
            raise RuntimeError("Cannot verify owned loopback listener")
        time.sleep(0.2)
    raise RuntimeError("Timed out waiting for disposable listener")

def start_mongo(label):
    port = reserve_port()
    dbpath = root / (label + "-db")
    dbpath.mkdir()
    logpath = root / (label + ".log")
    proc = subprocess.Popen([str(MONGOD), "--bind_ip", "127.0.0.1", "--port", str(port),
        "--dbpath", str(dbpath), "--logpath", str(logpath), "--noauth",
        "--setParameter", "diagnosticDataCollectionEnabled=false"],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW)
    children.append((proc, port))
    own_listener(proc, port)   # do not ever connect before ownership is proven
    client = MongoClient(uri(port), connectTimeoutMS=3000, socketTimeoutMS=10000)
    clients.append(client)
    client.admin.command("ping")
    return port, client

def tool(exe, *args):
    subprocess.run([str(exe), *args], check=True, timeout=90,
                   stdin=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)

def canonical(value):
    return json_util.dumps(value, json_options=json_util.CANONICAL_JSON_OPTIONS,
                           sort_keys=True, separators=(",", ":"))

def digest(value):
    return hashlib.sha256(canonical(value).encode("utf-8")).hexdigest()

A, B = "fixture-owner-a", "fixture-owner-b"
stamp = dt.datetime(2026, 1, 1, tzinfo=dt.timezone.utc)
def oid(n): return ObjectId(f"{n:024x}")
def job(n, owner, job_id):
    return {"_id":oid(n),"userId":owner,"jobId":job_id,"title":"Synthetic job " + str(n),
            "company":"Fixture company","location":"Fixture location","salary":"",
            "jobType":"","applyLink":"https://example.invalid/job","url":"https://example.invalid/job",
            "source":"fixture","savedAt":stamp+dt.timedelta(seconds=n),
            "createdAt":stamp+dt.timedelta(seconds=n),"updatedAt":stamp+dt.timedelta(seconds=n)}
def history(n, owner):
    return {"_id":oid(n),"userId":owner,"originalFilename":"synthetic.txt",
            "storedFilepath":"","analysisScore":70+n,"skills":["Synthetic skill"],
            "summary":"Synthetic summary","suggestions":[],"strengths":[],"weaknesses":[],
            "experience":"","education":"","fullJson":{"fixture":True},
            "createdAt":stamp+dt.timedelta(seconds=n),"updatedAt":stamp+dt.timedelta(seconds=n)}

def seed(db):
    assert db.list_collection_names() == []
    db.savedjobs.create_index([("userId", ASCENDING)])
    db.savedjobs.create_index([("userId", ASCENDING), ("jobId", ASCENDING)], unique=True)
    db.resumehistories.create_index([("userId", ASCENDING)])
    db.resumehistories.create_index([("userId", ASCENDING), ("createdAt", DESCENDING)])
    db.savedjobs.insert_many([job(1,A,"shared-job"),job(2,A,"owner-a-only"),job(3,B,"shared-job")])
    db.resumehistories.insert_many([history(11,A),history(12,A),history(13,B)])

def manifest(db):
    assert sorted(db.list_collection_names()) == ["resumehistories", "savedjobs"]
    all_rows = {}
    indexes = {}
    for name in ("savedjobs","resumehistories"):
        collection = db[name]
        all_rows[name] = list(collection.find({}).sort("_id",ASCENDING))
        indexes[name] = sorted([{"name":x["name"],"key":list(x["key"].items()),
                                  "unique":bool(x.get("unique",False))}
                                 for x in collection.list_indexes()], key=lambda x:x["name"])
    counts = {name:len(rows) for name,rows in all_rows.items()}
    assert counts == {"savedjobs":3,"resumehistories":3}
    owner_counts = {}
    for owner in (A,B):
        owner_counts[owner] = {"savedjobs":db.savedjobs.count_documents({"userId":owner}),
                               "resumehistories":db.resumehistories.count_documents({"userId":owner})}
        assert owner_counts[owner] == {"savedjobs":2 if owner==A else 1,
                                       "resumehistories":2 if owner==A else 1}
        assert db.savedjobs.find_one({"userId":owner,"jobId":"shared-job"})["userId"] == owner
    assert db.savedjobs.find_one({"userId":B,"jobId":"owner-a-only"}) is None
    assert db.resumehistories.find_one({"_id":oid(13),"userId":A}) is None
    assert db.resumehistories.find_one({"_id":oid(11),"userId":B}) is None
    assert [x["_id"] for x in db.resumehistories.find({"userId":A}).sort("createdAt",DESCENDING)] == [oid(12),oid(11)]
    assert any(x["unique"] and x["key"] == [("userId",1),("jobId",1)] for x in indexes["savedjobs"])
    assert any(x["key"] == [("userId",1),("createdAt",-1)] for x in indexes["resumehistories"])
    return {"counts":counts,"owner_counts":owner_counts,"indexes":indexes,"content_sha256":digest(all_rows)}

result = None
try:
    start = time.perf_counter()
    src_port, src_client = start_mongo("source")
    dst_port, dst_client = start_mongo("restore")
    src = src_client[source_name]
    dst = dst_client[target_name]
    assert dst.list_collection_names() == []
    seed(src)
    before = manifest(src)
    archive = root / "synthetic.archive.gz"
    dump_start = time.perf_counter()
    tool(DUMP, "--uri=" + uri(src_port), "--db=" + source_name, "--archive=" + str(archive), "--gzip")
    dump_seconds = time.perf_counter() - dump_start
    assert archive.is_file() and archive.stat().st_size > 0
    archive_digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    restore_start = time.perf_counter()
    tool(RESTORE, "--uri=" + uri(dst_port), "--archive=" + str(archive), "--gzip",
         "--nsInclude=" + source_name + ".*", "--nsFrom=" + source_name + ".*",
         "--nsTo=" + target_name + ".*", "--stopOnError")
    restore_seconds = time.perf_counter() - restore_start
    after = manifest(dst)
    assert after == before
    assert src_client[target_name].list_collection_names() == []
    assert dst_client[source_name].list_collection_names() == []
    # Verify the restored unique compound index actually enforces owner/job uniqueness.
    try:
        dst.savedjobs.insert_one(job(99,A,"shared-job"))
    except DuplicateKeyError:
        pass
    else:
        raise AssertionError("Restored compound unique index did not reject duplicate")
    assert manifest(dst) == before
    assert hashlib.sha256(archive.read_bytes()).hexdigest() == archive_digest
    result = {"status":"PASS","source_and_target_distinct_instances":src_port!=dst_port,
              "source_readback_equals_restore":True,"owner_scoped_queries":True,
              "duplicate_index_enforced":True,"manifest":before,
              "archive_sha256":archive_digest,"archive_bytes":archive.stat().st_size,
              "dump_seconds":round(dump_seconds,3),"restore_seconds":round(restore_seconds,3),
              "elapsed_seconds":round(time.perf_counter()-start,3),
              "mongod_version":src_client.server_info()["version"]}
finally:
    for client in clients:
        client.close()
    for proc, port in reversed(children):
        if proc.poll() is None:
            proc.terminate()  # own isolated child only; no existing mongod touched
            try: proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=15)
    assert all(proc.poll() is not None for proc,_ in children)
    actual = root.resolve()
    assert actual == root and actual.parent == WORKSPACE and actual.name == "JobCluster-drill-" + nonce
    shutil.rmtree(actual)  # only checked unique fixture scratch directory
    assert not root.exists()
    print("CLEANUP: own disposable processes stopped; exact fixture scratch removed")
if result is not None:
    result["cleanup_verified"] = True
    print("RESULT " + json.dumps(result, sort_keys=True, separators=(",", ":")))
