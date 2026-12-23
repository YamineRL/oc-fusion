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
  exe("ssh", `while [[ $1 == -* ]]; do case $1 in -o) shift 2 ;; *) shift ;; esac; done
host=$1; shift
[ -d "${at("hosts")}/$host" ] && [ ! -e "${at("hosts")}/$host.down" ] || exit 255
echo $$ >>"${at("hosts")}/$host.pids"
cd "${at("hosts")}/$host"; export HOME=$PWD
exec sh -c "$*"`);
  exe("systemctl", systemd
    ? `echo "systemctl $*" >>"${at("systemd.log")}"; case "$*" in *CPUQuotaPerSecUSec*) echo \${FAKE_QUOTA:-infinity} ;; esac; exit 0`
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
