// Contract tests for skills/fleet/scripts/fleet with fake computers: a fake
// `ssh` on PATH gives each host its own HOME and can drop the connection, and
// fake systemd commands write down their arguments. git, rsync and flock are
// real, because the copy of a checkout is the part that can lose work.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";

const FLEET = path.resolve(import.meta.dirname, "../bin/fleet");
const linux = { skip: process.platform !== "linux" && "fleet boxes are Linux", timeout: 120_000 };

function world(t, { config = "", systemd = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-test-"));
  const at = (...p) => path.join(dir, ...p);
  for (const d of ["bin", "home", "hosts/one", "hosts/two", "app"]) fs.mkdirSync(at(d), { recursive: true });
  const exe = (name, body) => fs.writeFileSync(at("bin", name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  // Like the real one: joins the words and gives them to the login shell.
  // Like a shared connection, it leaves a file at the ControlPath.
  exe("ssh", `while [[ $1 == -* ]]; do case $1 in -o) case $2 in ControlPath=*) s=\${2#*=}; : >"\${s//%C/socket}" ;; esac; shift 2 ;; *) shift ;; esac; done
host=$1; shift
[ -d "${at("hosts")}/$host" ] && [ ! -e "${at("hosts")}/$host.down" ] || exit 255
echo $$ >>"${at("hosts")}/$host.pids"
cd "${at("hosts")}/$host"; export HOME=$PWD
# The inner exec: this process id stays the whole connection, so that a kill
# closes its output. dash (sh on Ubuntu) would else leave the command running.
exec sh -c "exec $*"`);
  exe("systemctl", systemd
    ? `echo "systemctl $*" >>"${at("systemd.log")}"; case "$*" in *"is-active --quiet fleet-hold-"*) [ -n "$FAKE_TIMER" ]; exit ;; esac; case "$*" in *CPUQuotaPerSecUSec*) echo \${FAKE_QUOTA:-infinity} ;; esac; exit 0`
    : "exit 1");
  exe("systemd-run", `echo "systemd-run $*" >>"${at("systemd.log")}"
[[ " $* " == *" --scope "* ]] || exit 0
while [[ $1 == -* ]]; do [ "$1" = -p ] && shift; shift; done; exec "$@"`);
  fs.writeFileSync(at("config"), `min_free_disk = 1M\nmin_free_memory = 1M\nplaces = 2\n${config}`);
  const env = {
    PATH: `${at("bin")}:${process.env.PATH}`, HOME: at("home"), TMPDIR: dir, XDG_RUNTIME_DIR: at("home"),
    FLEET_CONFIG: at("config"), FLEET_RETRY_SECONDS: "0.2",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  };
  const git = (...a) => execFileSync("git", ["-C", at("app"), ...a], { env, encoding: "utf8" });
  const start = (args, { cwd = at("app"), ...more } = {}) => {
    const p = spawn(FLEET, args, { cwd, env: { ...env, ...more } });
    const r = { p, out: "", err: "" };
    p.stdout.on("data", (d) => (r.out += d));
    p.stderr.on("data", (d) => (r.err += d));
    r.done = new Promise((resolve) => p.on("close", (code) => resolve({ code, out: r.out, err: r.err })));
    return r;
  };
  const until = async (what, fn) => {
    for (let i = 0; i < 300; i++) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.fail(`never happened: ${what}`);
  };
  git("init", "-q");
  fs.writeFileSync(at("app/a.txt"), "one\n");
  fs.writeFileSync(at("app/old.txt"), "old\n");
  fs.writeFileSync(at("app/.gitignore"), "cache/\nignored.txt\n");
  git("add", "-A"); git("commit", "-qm", "first");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return { at, env, git, start, until, exe, run: (...args) => start(args).done };
}

const TWO = "[local]\nenabled = no\n[box-a]\nssh = one\n[box-b]\nssh = two\n";

test("without a box in the config: runs on this computer and passes quotes, output and exit code", linux, async (t) => {
  const w = world(t);
  const args = ["a b", "it's", '$HOME "x"', "*", ""];
  const r = await w.start(["run", "--", "bash", "-c", 'printf "<%s>" "$@"; exit 7', "_", ...args]).done;
  assert.equal(r.out.replace(/^fleet: .*\n/gm, ""), args.map((a) => `<${a}>`).join(""));
  assert.equal(r.code, 7);
});

test("a box gets HEAD plus the open changes, and never a .env file", linux, async (t) => {
  const w = world(t, { config: TWO });
  fs.writeFileSync(w.at("app/a.txt"), "changed\n");
  fs.writeFileSync(w.at("app/new [1] file.txt"), "new\n");
  fs.writeFileSync(w.at("app/ignored.txt"), "no\n");
  fs.rmSync(w.at("app/old.txt"));
  fs.mkdirSync(w.at("app/sub"));
  for (const f of [".env", ".env.local", "sub/.env.test", "id.key"]) fs.writeFileSync(w.at("app", f), "SECRET\n");
  const r = await w.run("run", "--box", "box-a", "--", "bash", "-c", "cat a.txt; find . -path ./.git -prune -o -type f -print | sort");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.out.trim().split("\n").filter((l) => !l.startsWith("fleet:")),
    ["changed", "./.gitignore", "./a.txt", "./new [1] file.txt"]);
  assert.throws(() => execFileSync("grep", ["-r", "SECRET", w.at("hosts")]), "a secret reached the box");
  assert.match(r.err, /not sent: \.env\.local/);

  // The next run gets the same folder: files that are gone here are gone there.
  fs.rmSync(w.at("app/new [1] file.txt"));
  w.git("checkout", "-q", "--", ".");
  const again = await w.run("run", "--box", "box-a", "--", "bash", "-c", "ls; cat a.txt");
  assert.deepEqual(again.out.trim().split("\n").filter((l) => !l.startsWith("fleet:")), ["a.txt", "old.txt", "one"]);
});

test("two runs from one checkout at the same time do not share files", linux, async (t) => {
  const w = world(t, { config: TWO });
  const script = 'mkdir -p cache; echo "$1" >cache/db; for i in $(seq 100); do [ -e "$2" ] && break; sleep 0.1; done; cat cache/db; pwd';
  const flag = w.at("flag");
  const one = w.start(["run", "--box", "box-a", "--", "bash", "-c", script, "_", "first", flag]);
  await w.until("first run", () => /job /.test(one.err));
  await w.until("first file", () => { try { execFileSync("grep", ["-r", "first", w.at("hosts/one/.cache/fleet/work")]); return true; } catch { return false; } });
  const two = await w.start(["run", "--box", "box-a", "--", "bash", "-c", script, "_", "second", "/"]).done;
  fs.writeFileSync(flag, "");
  const lines = (r) => r.out.trim().split("\n").slice(-2);
  const [a, dirA] = lines(await one.done), [b, dirB] = lines(two);
  assert.deepEqual([a, b], ["first", "second"]);
  assert.notEqual(dirA, dirB);
});

test("auto uses the next box when one does not answer; a named box fails", linux, async (t) => {
  const w = world(t, { config: TWO });
  fs.writeFileSync(w.at("hosts/one.down"), "");
  const r = await w.run("run", "--", "pwd");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /hosts\/two/);
  assert.match(r.err, /box-a does not answer/);
  assert.equal((await w.run("run", "--box", "box-a", "--", "pwd")).code, 75);
  assert.match((await w.run("status")).out, /box-a +no answer/);
});

test("a lost connection does not stop the job and does not repeat output", linux, async (t) => {
  const w = world(t, { config: TWO });
  const r = w.start(["run", "--box", "box-a", "--", "bash", "-c",
    `echo start; while [ ! -e "${w.at("flag")}" ]; do sleep 0.1; done; echo end; exit 3`]);
  await w.until("output", () => r.out.includes("start"));
  fs.writeFileSync(w.at("hosts/one.down"), "");
  for (const pid of fs.readFileSync(w.at("hosts/one.pids"), "utf8").trim().split("\n")) {
    try { process.kill(Number(pid), "SIGKILL"); } catch {} // most have ended
  }
  await w.until("message", () => r.err.includes("lost the connection"));
  fs.writeFileSync(w.at("flag"), "");
  fs.rmSync(w.at("hosts/one.down"));
  const { code, out } = await r.done;
  assert.equal(code, 3);
  assert.deepEqual(out.match(/^(start|end)$/gm), ["start", "end"]);
});

test("places: a third job waits, --first does not, stop ends one job only", linux, async (t) => {
  const w = world(t, { config: TWO });
  const hold = (n) => ["run", "--box", "box-a", "--detach", "--", "bash", "-c", `touch "${w.at(n)}"; sleep 300`];
  const id = (r) => r.out.trim();
  const [one, two] = [id(await w.run(...hold("r1"))), id(await w.run(...hold("r2")))];
  await w.until("two jobs", () => fs.existsSync(w.at("r1")) && fs.existsSync(w.at("r2")));
  const three = id(await w.run(...hold("r3")));
  const first = await w.run("run", "--box", "box-a", "--first", "--", "echo", "gate");
  assert.match(first.out, /^gate$/m);
  assert.equal(fs.existsSync(w.at("r3")), false);
  const table = (await w.run("status")).out;
  assert.match(table, /box-a .* 2\/2 +1 /);
  assert.match(table, new RegExp(`${three} +box-a +waiting`));

  assert.equal((await w.run("stop", one)).code, 0);
  await w.until("third job", () => fs.existsSync(w.at("r3")));
  assert.equal((await w.run("logs", "-f", one)).code, 143);
  assert.match((await w.run("status")).out, new RegExp(`${two} +box-a +running`));
  // A job that waits for a place must stop at once too.
  const four = id(await w.run(...hold("r4")));
  assert.equal((await w.run("stop", four)).code, 0);
  await w.run("stop", two); await w.run("stop", three);
  assert.match((await w.run("status")).out, /box-a .* 0\/2 +0 /);
  assert.equal(fs.existsSync(w.at("r4")), false);
  assert.equal((await w.run("stop", "../../x")).code, 75);
});

test("cancel of the client stops the remote command and its children", linux, async (t) => {
  const w = world(t, { config: TWO });
  const r = w.start(["run", "--box", "box-a", "--", "bash", "-c", `sleep 300 & echo $! >"${w.at("pid")}"; wait`]);
  const pid = await w.until("child", () => fs.existsSync(w.at("pid")) && Number(fs.readFileSync(w.at("pid"), "utf8")));
  r.p.kill("SIGTERM");
  assert.equal((await r.done).code, 143);
  await w.until("child end", () => { try { process.kill(pid, 0); return false; } catch { return true; } });
});

test("limits: MemoryMax on the job and on the slice, never MemoryHigh", linux, async (t) => {
  const w = world(t, { systemd: true, config: "memory = 3G\ntotal_memory = 9G\n" });
  assert.equal((await w.run("run", "--memory", "2G", "--", "true")).code, 0);
  const log = fs.readFileSync(w.at("systemd.log"), "utf8");
  assert.match(log, /set-property --runtime fleet\.slice MemoryMax=9G/);
  assert.match(log, /systemd-run --user --scope .*--slice=fleet\.slice -p MemoryMax=2G/);
  assert.doesNotMatch(log, /MemoryHigh/);
});

test("hold sets the end timer before the limit; dry run changes nothing", linux, async (t) => {
  const w = world(t, { systemd: true, config: "protect = db.slice\n" });
  const log = () => fs.existsSync(w.at("systemd.log")) ? fs.readFileSync(w.at("systemd.log"), "utf8") : "";
  const dry = await w.run("hold", "--cpu", "300%", "--for", "5m", "--slice", "app.slice", "--dry-run");
  assert.match(dry.out, /set-property --runtime app\.slice CPUQuota=300%/);
  assert.equal(log(), "");

  assert.equal((await w.run("hold", "--cpu", "300%", "--for", "5m", "--slice", "app.slice")).code, 0);
  const timer = log().indexOf("--on-active=300s"), limit = log().indexOf("CPUQuota=300%");
  assert.ok(timer > 0 && limit > timer, log());
  assert.match((await w.run("status")).out, /local .*300%, .* left/);
  const release = w.start(["run", "--first", "--", "echo", "gate"]); // must wait for the end of the hold
  await w.until("waiting", async () => /waiting/.test((await w.run("status")).out));
  assert.equal((await w.run("release")).code, 0);
  assert.match(log(), /app\.slice CPUQuota=\n/);
  assert.equal((await release.done).code, 0);

  assert.equal((await w.run("hold", "--slice", "db.slice")).code, 75);
  const foreign = await w.start(["hold", "--slice", "other.slice"], { FAKE_QUOTA: "2s" }).done;
  assert.equal(foreign.code, 75);
  assert.doesNotMatch(log(), /other\.slice CPUQuota/);
});

test("npm packages install once per lock file", linux, async (t) => {
  const w = world(t);
  w.exe("npm", `echo x >>"${w.at("npm.log")}"; mkdir -p node_modules/dep; echo ok >node_modules/dep/f`);
  fs.writeFileSync(w.at("app/package-lock.json"), "{}");
  const cat = ["run", "--", "cat", "node_modules/dep/f"];
  const count = () => fs.readFileSync(w.at("npm.log"), "utf8").length / 2;
  assert.match((await w.run(...cat)).out, /^ok$/m);
  assert.match((await w.run(...cat)).out, /^ok$/m);
  w.git("add", "-A"); w.git("commit", "-qm", "lock"); w.git("worktree", "add", "-q", w.at("tree"));
  assert.match((await w.start(cat, { cwd: w.at("tree") }).done).out, /^ok$/m);
  assert.equal(count(), 1);
  fs.writeFileSync(w.at("app/package-lock.json"), '{"v":2}');
  assert.match((await w.run(...cat)).out, /^ok$/m);
  assert.equal(count(), 2);
});

test("refuses a root that holds other files, and commands on a protected service", linux, async (t) => {
  const w = world(t, { config: "root = ~/mine\nprotect = db.service\n" });
  fs.mkdirSync(w.at("home/mine"));
  fs.writeFileSync(w.at("home/mine/keep"), "");
  const r = await w.run("run", "--", "true");
  assert.equal(r.code, 75);
  assert.deepEqual(fs.readdirSync(w.at("home/mine")), ["keep"]);
  assert.match((await w.run("run", "--", "systemctl", "restart", "db")).err, /db\.service is protected/);
});

// The real tool behind a fake one of the same name.
const real = (name) => execFileSync("bash", ["-c", 'command -v "$1"', "_", name], { encoding: "utf8" }).trim();

// The result of a run, or null when it does not end in time (then it is stopped).
async function within(r, seconds) {
  let timer;
  const late = new Promise((resolve) => (timer = setTimeout(resolve, seconds * 1000, null)));
  const result = await Promise.race([r.done, late]);
  clearTimeout(timer);
  if (!result) { r.p.kill("SIGTERM"); r.p.stdout.destroy(); r.p.stderr.destroy(); }
  return result;
}

test("a commit made during the copy goes to the box too", linux, async (t) => {
  const w = world(t, { config: TWO });
  w.exe("git", `"${real("git")}" "$@" || exit
if [[ " $* " == *" push "* && ! -e "${w.at("done")}" ]]; then
  touch "${w.at("done")}"; echo two >"${w.at("app/a.txt")}"; "${real("git")}" -C "${w.at("app")}" commit -qam second
fi`);
  const r = await w.run("run", "--box", "box-a", "--", "cat", "a.txt");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^two$/m);
});

test("release after the end of a hold keeps a limit that came later", linux, async (t) => {
  const w = world(t, { systemd: true });
  assert.equal((await w.run("hold", "--slice", "mine.slice", "--cpu", "150%", "--for", "1s")).code, 0);
  await new Promise((r) => setTimeout(r, 2100));
  fs.writeFileSync(w.at("systemd.log"), "");
  assert.equal((await w.start(["release"], { FAKE_QUOTA: "2s" }).done).code, 0);
  assert.doesNotMatch(fs.readFileSync(w.at("systemd.log"), "utf8"), /^systemctl .*set-property/m);
  assert.match((await w.run("release")).err, /nothing is held/);
});

test("release after a failed or late end timer removes the limit of the hold", linux, async (t) => {
  const w = world(t, { systemd: true });
  // As systemctl shows 150% and 6150%; then a timer that did not fire yet.
  for (const [cpu, env] of [["150%", { FAKE_QUOTA: "1.500000s" }], ["6150%", { FAKE_QUOTA: "1min 1.500000s" }],
    ["150%", { FAKE_TIMER: "active" }]]) {
    assert.equal((await w.run("hold", "--slice", "mine.slice", "--cpu", cpu, "--for", "1s")).code, 0);
    await new Promise((r) => setTimeout(r, 2100));
    fs.writeFileSync(w.at("systemd.log"), "");
    assert.equal((await w.start(["release"], env).done).code, 0);
    assert.match(fs.readFileSync(w.at("systemd.log"), "utf8"), /^systemctl --user set-property --runtime mine\.slice CPUQuota=$/m, cpu);
  }
});

test("config: a bad value is refused by name; the example works with all lines on", linux, async (t) => {
  const w = world(t);
  for (const line of ["min_free_disk = 10G     a box takes no job below this", "memory = lots", "places = two",
    "cpu = 400", "enabled = off", "setup = auto        auto (by lock file)"]) {
    fs.writeFileSync(w.at("config"), `${line}\n`);
    const r = await w.run("status");
    assert.equal(r.code, 75, line);
    assert.match(r.err, new RegExp(`line 1: bad value for ${line.split(" ")[0]}`));
  }
  const example = fs.readFileSync(path.resolve(import.meta.dirname, "../skills/fleet/config.example"), "utf8");
  const on = example.replace(/^# (?=[a-z_]+ =)/gm, "");
  assert.doesNotMatch(on, /^[a-z_]+ =.*\S {2}/m, "a description is part of a value");
  fs.writeFileSync(w.at("config"), on);
  const r = await w.run("status");
  assert.equal(r.code, 0, r.err);
});

test("without XDG_RUNTIME_DIR the ssh sockets stay out of the root folder", linux, async (t) => {
  const w = world(t, { config: "[box-a]\nssh = one\n" });
  const bare = (...args) => w.start(args, { XDG_RUNTIME_DIR: undefined }).done;
  assert.equal((await bare("run", "--box", "box-a", "--", "true")).code, 0);
  const local = await bare("run", "--box", "local", "--", "true");
  assert.equal(local.code, 0, local.err);
});

test("cancel during the copy ends the client and the copy at once", linux, async (t) => {
  const w = world(t);
  const pidFile = w.at("copy.pid");
  const pid = () => fs.existsSync(pidFile) && Number(fs.readFileSync(pidFile, "utf8"));
  const gone = (p) => { try { process.kill(p, 0); return false; } catch { return true; } };
  t.after(() => { try { if (pid()) process.kill(pid(), "SIGKILL"); } catch {} });
  // The two slow steps: rsync, and the checkout on the box.
  for (const [tool, when] of [["rsync", "*"], ["git", '*" checkout "*']]) {
    w.exe(tool, `case " $* " in ${when}) echo $$ >"${pidFile}"; exec sleep 60 ;; esac; exec "${real(tool)}" "$@"`);
    fs.writeFileSync(w.at("app/new.txt"), "new\n");
    const r = w.start(["run", "--", "true"]);
    const copy = await w.until(`${tool} copy`, pid);
    r.p.kill("SIGTERM");
    const result = await within(r, 15);
    assert.ok(result, `the client waited for ${tool}`);
    assert.equal(result.code, 143, `${tool}: ${result.err}`);
    await w.until(`end of ${tool}`, () => gone(copy));
    fs.rmSync(pidFile);
    fs.rmSync(w.at("bin", tool));
  }
});

test("a folder that became a symlink, and the reverse, reach a used copy", linux, async (t) => {
  const w = world(t, { config: TWO });
  const run = (...cmd) => w.run("run", "--box", "box-a", "--", ...cmd);
  fs.mkdirSync(w.at("app/dir"));
  fs.writeFileSync(w.at("app/dir/f"), "in dir\n");
  fs.mkdirSync(w.at("outside"));
  fs.writeFileSync(w.at("outside/f"), "keep\n");
  fs.symlinkSync(w.at("outside"), w.at("app/link"));
  w.git("add", "-A"); w.git("commit", "-qm", "dir and link");
  // An ignored folder stays in the copy, so dir/ is not empty there.
  assert.equal((await run("mkdir", "dir/cache")).code, 0);
  fs.renameSync(w.at("app/dir"), w.at("moved"));
  fs.symlinkSync("../moved-to", w.at("app/dir"));
  fs.rmSync(w.at("app/link"));
  fs.mkdirSync(w.at("app/link"));
  fs.writeFileSync(w.at("app/link/f"), "new\n");
  const r = await run("bash", "-c", "readlink dir; cat link/f; [ ! -L link ]");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^\.\.\/moved-to\nnew$/m);
  assert.equal(fs.readFileSync(w.at("outside/f"), "utf8"), "keep\n");
});

test("a missing tool gives a message and code 75", linux, async (t) => {
  const w = world(t);
  for (const [tool, args] of [["flock", ["run", "--here", "--", "true"]], ["flock", ["run", "--", "true"]],
    ["rsync", ["run", "--", "true"]], ["git", ["run", "--", "true"]]]) {
    // A PATH with all programs except this one.
    const only = w.at(`without-${tool}`);
    if (!fs.existsSync(only)) {
      fs.mkdirSync(only);
      for (const dir of process.env.PATH.split(":").filter((d) => fs.existsSync(d)))
        for (const name of fs.readdirSync(dir)) {
          if (name === tool || fs.existsSync(path.join(only, name))) continue;
          try { fs.symlinkSync(path.join(dir, name), path.join(only, name)); } catch {} // two links to nothing
        }
    }
    const r = await within(w.start(args, { PATH: `${w.at("bin")}:${only}` }), 15);
    assert.ok(r, `${args.join(" ")} without ${tool} did not end`);
    assert.equal(r.code, 75, r.err);
    assert.match(r.err, new RegExp(`needs: .*${tool}`));
  }
});
