import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { queueFilePath } from './state-paths.js';
import { digest, privateRecord, savePrivate } from './verification-queue.js';

/**
 * Inspect the tree that supplied the executable, even for a transition.
 *
 * @param {string} repo
 * @param {string} sha
 */
export async function integratedVerification(repo, sha) {
  if (!/^[a-f0-9]{40}$/.test(sha)) {
    throw new Error('unconfirmed verification base');
  }
  const result = await promisify(execFile)(
    'git',
    [
      '--no-replace-objects',
      'grep',
      '-l',
      '-E',
      'verification[-_]resources',
      sha,
      '--',
      'repo-ops/',
      'scripts/'
    ],
    {
      cwd: repo,
      encoding: 'utf8',
      timeout: 10000,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }
    }
  ).catch((error) => {
    if (error.code === 1 && !error.stderr) {
      return null;
    }
    throw error;
  });
  if (result?.stderr) {
    throw new Error('verification integration unreadable');
  }
  return result !== null;
}

/** @param {string} repo */
function repositoryKey(repo) {
  const common = execFileSync(
    'git',
    [
      '--no-replace-objects',
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir'
    ],
    { cwd: repo, encoding: 'utf8', timeout: 10000 }
  ).replace(/\n$/, '');
  return createHash('sha256').update(fs.realpathSync(common)).digest('hex');
}

/**
 * @param {string} home
 * @param {string} request_id
 * @param {any} operation
 * @param {Record<string,any>} operations
 */
export function saveManualVerification(
  home,
  request_id,
  operation,
  operations
) {
  if (
    operation.kind !== 'verify' ||
    operation.source !== 'manual' ||
    operation.verify_turn_required ||
    operation.retry?.consumed_key
  ) {
    return;
  }
  const file = path.join(
    home,
    '.local/state/bdui/verification-v1',
    'manual-' + digest(request_id)
  );
  if (privateRecord(file)) {
    return;
  }
  const subject =
    operation.subjects?.length === 1 && operation.subjects[0].bead_id;
  const bead_id = subject && subject !== 'manual' ? subject : null;
  const prior = Object.entries(operations)
    .filter(
      ([id, row]) =>
        row?.kind === 'verify' &&
        id !== request_id &&
        row.attempt_id !== operation.attempt_id &&
        row.repo_id === operation.repo_id &&
        row.verify_stage === operation.verify_stage &&
        row.target_base === operation.target_base &&
        (row.target_sha === operation.target_sha || row.state === 'failed') &&
        (!bead_id ||
          row.subjects.some(
            (/** @type {any} */ item) => item.bead_id === bead_id
          )) &&
        row.finished_at &&
        !row.signal &&
        !row.cancelled &&
        row.cancel_request == null &&
        Number.isInteger(row.exit_code) &&
        row.exit_code >= 0 &&
        row.exit_code < 124 &&
        row.state === (row.exit_code === 0 ? 'succeeded' : 'failed')
    )
    .sort(([, a], [, b]) => b.finished_at - a.finished_at)[0];
  if (!prior) {
    return;
  }
  const [
    id,
    {
      attempt_id,
      target_sha,
      target_tree,
      verify_stage,
      exit_code,
      finished_at
    }
  ] = prior;
  savePrivate(
    file,
    {
      version: 1,
      source: 'ui',
      approved: true,
      approval_id: request_id,
      request: {
        request_id,
        owner: operation.attempt_id,
        attempt_id: operation.attempt_id,
        worktree: fs.realpathSync(operation.deploy_worktree),
        repository_key: repositoryKey(operation.repo_id),
        stage: operation.verify_stage,
        candidate: operation.target_sha,
        target_tree: operation.target_tree,
        bead_id
      },
      previous: {
        request_id: id,
        attempt_id,
        target_sha,
        target_tree,
        verify_stage,
        exit_code,
        finished_at
      }
    },
    true
  );
}

/** @param {string} host */
export function hostAvailable(host) {
  try {
    fs.accessSync(host, fs.constants.X_OK);
    return true;
  } catch (error) {
    if (
      !['ENOENT', 'EACCES'].includes(
        String(/** @type {NodeJS.ErrnoException} */ (error).code)
      )
    ) {
      throw error;
    }
    return false;
  }
}

/**
 * The host itself can be absent. Keep the v1 claim and full lock independent
 * of its installation. A pipe gates exec until the group is durable on disk.
 */
const SERIAL = String.raw`
import fcntl, hashlib, json, os, signal, stat, subprocess, sys, tempfile, time
from pathlib import Path

def check(ok):
    if not ok:
        raise ValueError("unconfirmed verification owner")

def directory(p, private=True):
    p.mkdir(mode=0o700, exist_ok=True)
    st = p.lstat()
    check(stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid())
    check(stat.S_IMODE(st.st_mode) == 0o700 if private else not st.st_mode & 0o022)
    return p

def opened(p, flags, private=True):
    fd = os.open(p, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    st = os.fstat(fd)
    check(stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid() and st.st_nlink == 1)
    check(stat.S_IMODE(st.st_mode) == 0o600 if private else not st.st_mode & 0o022)
    return os.fdopen(fd, "r+b" if flags & os.O_RDWR else "rb")

def key(*parts):
    return hashlib.sha256("\n".join(parts).encode()).hexdigest()

def live(group):
    try:
        os.killpg(group, 0)
        return True
    except PermissionError:
        # macOS answers so while the last member of a group is exiting.
        return True
    except ProcessLookupError:
        return False

def persist(stream, data):
    stream.seek(0)
    stream.write(json.dumps(data).encode())
    stream.truncate()
    stream.flush()
    os.fsync(stream.fileno())

def now():
    return time.time_ns() // 1000000

def main():
    env = os.environ
    repo = Path(env["VERIFICATION_REPO_ROOT"]).resolve(strict=True)
    workspace = repo.name
    request, run, attempt = (env["VERIFICATION_"+s] for s in ("REQUEST_ID","RUN_ID","ATTEMPT_ID"))
    target = env["REPO_OPS_TARGET_SHA"]
    bead = env.get("VERIFICATION_BEAD_ID")
    repository, file, *argv = sys.argv[1:]
    queue = Path(file)
    retry = request.endswith("/retry")
    check(run == attempt + ("/retry" if retry else ""))
    root = Path.home()
    for name in (".local","state","verification-resources","v1"):
        root = directory(root / name, name in ("verification-resources","v1"))
    for name in ("runs","claims","full","managed"):
        directory(root / name)
    record = root / "runs" / (key(workspace,run)+".json")
    check(not os.path.lexists(record) and not os.path.lexists(root / "managed" / (key("queue-v1",request)+".lock")))
    check(not env.get("VERIFICATION_PARENT"))
    def binding():
        for parent in (queue.parent.parent, queue.parent):
            st = parent.lstat()
            check(stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid() and not st.st_mode & 0o022)
        with opened(queue, os.O_RDONLY, False) as f:
            op = json.load(f)["repo_operations"][request[:-6] if retry else request]
        check(op["state"] == "running" and op["kind"] == "verify" and op["attempt_id"] == attempt
              and op["verify_stage"] in ("pre_merge","post_merge") and op["target_sha"] == target
              and op["target_base"] == env["REPO_OPS_TARGET_BASE"] and not op.get("cancelled")
              and op.get("cancel_request") is None and Path(op["repo_id"]).resolve(strict=True) == repo
              and Path(op["deploy_worktree"]).resolve(strict=True) == Path.cwd()
              and (not bead or any(s["bead_id"] == bead and s["merged_sha"] == target for s in op["subjects"])))
        return op["target_tree"],op["effective_base_sha"],op["verify_stage"]
    original = binding()
    start = now()
    end = min(start + 86400000, int(env.get("VERIFICATION_DEADLINE_MS", start + 86400000)))
    row = dict(version=1, workspace=workspace, kind="test", run_id=run, attempt_id=attempt,
               bead_id=bead, target_sha=target, origin="repo-ops", effective_scope="full",
               repository_key=repository, requested=1, granted=0, since_ms=start, pgid=None)
    def publish(state, reason=None):
        row.update(state=state, reason=reason, at_ms=now(), next_check_ms=now()+500 if state=="waiting" else None)
        with tempfile.NamedTemporaryFile(dir=record.parent,delete=False) as f:
            f.write(json.dumps(row).encode())
        os.replace(f.name,record)
    claim = opened(root / "claims" / (key(workspace,request)+".lock"), os.O_CREAT|os.O_EXCL|os.O_RDWR)
    fcntl.flock(claim,fcntl.LOCK_EX|fcntl.LOCK_NB)
    ticket = time.time_ns()
    persist(claim,dict(ticket=ticket,started=False,seat_limit_ms=end))
    lock = opened(root / "full" / (repository+".lock"), os.O_CREAT|os.O_RDWR)
    def expired():
        if now() >= end:
            row.update(not_run=True)
            publish("finished","repo_operation")
            sys.exit(124)
    while True:
        expired()
        check(binding()==original)
        try:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            pass
        else:
            lock.seek(0)
            raw = lock.read(4097)
            groups = json.loads(raw) if raw else []
            check(len(raw)<=4096 and isinstance(groups,list) and all(type(g) is int and 1<g<2**31 for g in groups))
            if not any(live(g) for g in groups):
                break
            fcntl.flock(lock,fcntl.LOCK_UN)
        publish("waiting","repo_operation")
        time.sleep(min(0.5,max(0,(end-now())/1000)))
    def git(cwd,*args):
        return subprocess.check_output(["/usr/bin/git","--no-replace-objects",*args],cwd=cwd,
            env={"PATH":os.defpath,"GIT_NO_LAZY_FETCH":"1"},timeout=10,text=True).rstrip("\n")
    tree, base, stage = original
    check(key(str(Path(git(repo,"rev-parse","--path-format=absolute","--git-common-dir")).resolve(strict=True)))==repository)
    check(git(".", "rev-parse","HEAD") in (target,base) and len(tree)==40
          and not git(".","diff","--cached","--no-ext-diff","--name-only",tree,"--")
          and not git(".","diff","--no-ext-diff","--name-only") and binding()==original)
    expired()
    env.update(VERIFICATION_GRANTED="1",VERIFICATION_MODE="auto",VITEST_MAX_WORKERS="1")
    reader,writer=os.pipe()
    os.set_inheritable(reader,True)
    def forward(sig,frame):
        try:
            os.killpg(child.pid,sig)
        except (PermissionError,ProcessLookupError):
            pass
    child=subprocess.Popen([sys.executable,"-I","-c",
        "import os,sys; f=int(sys.argv[1]); os.read(f,1)==b'+' or sys.exit(125); os.close(f); os.execvp(sys.argv[2],sys.argv[2:])",
        str(reader),*argv],start_new_session=True,close_fds=False)
    os.close(reader)
    for sig in (signal.SIGTERM,signal.SIGINT,signal.SIGHUP):
        signal.signal(sig,forward)
    try:
        persist(lock,[child.pid])
        persist(claim,dict(ticket=ticket,started=True))
        row.update(pgid=child.pid,runner_pid=os.getpid(),since_ms=now(),granted=1)
        publish("running")
        os.write(writer,b"+")
    finally:
        os.close(writer)
    deadline = int(env.get("VERIFICATION_DEADLINE_MS", "0"))
    timed_out = False
    while child.poll() is None or live(child.pid):
        if deadline and now() >= deadline:
            forward(signal.SIGKILL if timed_out else signal.SIGTERM,None)
            deadline = now()+2000
            timed_out = True
        if now()-row["at_ms"] >= 5000:
            publish("running")
        time.sleep(0.1)
    code=child.returncode
    publish("finished")
    if timed_out:
        return 124
    if code<0:
        if -code!=signal.SIGKILL:
            signal.signal(-code,signal.SIG_DFL)
        os.kill(os.getpid(),-code)
    return code

try:
    sys.exit(main())
except Exception as error:
    print("verification-resources: serial verification refused:",error,file=sys.stderr)
    sys.exit(125)
`;

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string[]} command
 */
export function fallbackCommand(env, command) {
  const root = path.join(
    os.homedir(),
    '.local/state/verification-resources/v1'
  );
  const selected =
    privateRecord(path.join(root, 'owner-mode.json')) ??
    privateRecord(path.join(root, 'policy.json'));
  const mode = selected === null ? 'observe' : selected.mode;
  if (mode === 'observe' || mode === 'fixed') {
    return null;
  }
  if (mode !== 'auto' || !env.VERIFICATION_REPO_ROOT) {
    throw new Error('unconfirmed verification mode');
  }
  const repo = fs.realpathSync(env.VERIFICATION_REPO_ROOT);
  return [
    'python3',
    '-I',
    '-c',
    SERIAL,
    repositoryKey(repo),
    queueFilePath(repo),
    ...command
  ];
}

/**
 * @param {Record<string,string>} env
 * @param {string} script
 */
export function wrappedVerification(env, script) {
  const repo = fs.realpathSync(env.VERIFICATION_REPO_ROOT);
  const host = path.join(os.homedir(), 'bin', 'verification-resources');
  if (!hostAvailable(host)) {
    return fallbackCommand(env, [script]) ?? [script];
  }
  const remaining = Number(env.VERIFICATION_DEADLINE_MS) - Date.now();
  return [
    host,
    'run',
    '--workspace',
    path.basename(repo),
    '--repo-root',
    repo,
    '--kind',
    'test',
    '--scope',
    'full',
    '--run-id',
    env.VERIFICATION_RUN_ID,
    '--request-id',
    env.VERIFICATION_REQUEST_ID,
    '--attempt-id',
    env.VERIFICATION_ATTEMPT_ID,
    ...(env.VERIFICATION_BEAD_ID
      ? ['--bead-id', env.VERIFICATION_BEAD_ID]
      : []),
    '--requested',
    '1',
    '--unknown-grant',
    ...(Number.isFinite(remaining)
      ? ['--wait-seconds', String(Math.max(1, remaining) / 1000)]
      : []),
    '--',
    script
  ];
}
