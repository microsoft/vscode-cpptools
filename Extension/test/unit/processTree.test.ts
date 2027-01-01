/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { ChildProcess, execSync, spawn } from 'child_process';
import { EventEmitter } from 'events';
import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert';
import { afterEach, describe, it } from 'mocha';
import { PassThrough } from 'stream';
import proxyquire = require('proxyquire');
import { helperScript, ProcessRoot, processTreeTimeouts, TrackedProcess, TreeQuery, WindowsProcessTree } from '../../src/LanguageServer/processTree';

// The helper is Windows-only.
const describeOnWindows: (title: string, callback: () => void) => void = process.platform === 'win32' ? describe : describe.skip;

function delay(ms: number): Promise<void> {
    return new Promise<void>((resolve: () => void): void => {
        setTimeout(resolve, ms);
    });
}

/** Waits (bounded) until the condition holds. */
async function waitUntil(condition: () => boolean, message: string): Promise<void> {
    const deadline: number = Date.now() + 5000;
    while (!condition() && Date.now() < deadline) {
        await delay(5);
    }
    ok(condition(), message);
}

/**
 * A scripted stand-in for the helper process: the test feeds the helper's
 * output in chunks of its choosing, and ends it when it wants to. The
 * process tree module is loaded with it in place of the spawn of the real
 * helper (see loadWithFakeHelpers), so these tests need no PowerShell.
 */
class FakeHelper extends EventEmitter {
    public readonly stdout: PassThrough = new PassThrough();
    public readonly stdin: PassThrough = new PassThrough();
    /** The request lines written to the helper. */
    public readonly requests: string[] = [];
    private pendingInput: string = "";
    private dead: boolean = false;
    /**
     * The script the helper is started with (see WindowsProcessTree.ensureStarted) as it
     * arrives ahead of the requests: its text while it arrives, "" once its ending line came.
     */
    public script: string = "";
    /** Where the input is in the start-up preamble: the line announcing the script, the script, then the requests. */
    private preamble: "announce" | "script" | "requests" = "announce";
    private scriptToken: string | undefined = undefined;

    constructor() {
        super();
        this.stdin.on("data", (chunk: Buffer | string): void => {
            this.pendingInput += chunk.toString();
            let end: number = this.pendingInput.indexOf("\n");
            while (end >= 0) {
                const line: string = this.pendingInput.substring(0, end).replace(/\r$/, "");
                this.pendingInput = this.pendingInput.substring(end + 1);
                if (this.preamble === "announce") {
                    // The first line announces the script that follows (and the token that ends it): not a request.
                    if (line.startsWith("script ")) {
                        this.scriptToken = line.substring("script ".length);
                        this.preamble = "script";
                    }
                } else if (this.preamble === "script") {
                    if (line === this.scriptToken) {
                        this.preamble = "requests";
                    } else {
                        this.script += line + "\n";
                    }
                } else if (line !== "") {
                    this.requests.push(line);
                }
                end = this.pendingInput.indexOf("\n");
            }
        });
    }

    /** The helper prints a chunk of its output. */
    public say(chunk: string): void {
        this.stdout.write(chunk);
    }

    /** The helper ends (as killing it makes it): once, like a process does. */
    public die(): void {
        if (!this.dead) {
            this.dead = true;
            this.emit("exit", 1, null);
        }
    }

    public unref(): void {
        // Nothing to take out of this process's liveness accounting.
    }

    public kill(): boolean {
        setImmediate((): void => this.die());
        return true;
    }
}

/** The process tree module with every helper replaced by a FakeHelper, the helpers started so far, and the arguments each was spawned with. */
interface FakedProcessTree {
    module: { WindowsProcessTree: typeof WindowsProcessTree; processTreeTimeouts: typeof processTreeTimeouts };
    spawned: FakeHelper[];
    spawnArguments: string[][];
}

function loadWithFakeHelpers(): FakedProcessTree {
    const spawned: FakeHelper[] = [];
    const spawnArguments: string[][] = [];
    const module: FakedProcessTree['module'] = proxyquire.noCallThru()(
        '../../src/LanguageServer/processTree', {
            child_process: {
                spawn: (_command: string, args: string[]): ChildProcess => {
                    spawnArguments.push(args);
                    const helper: FakeHelper = new FakeHelper();
                    spawned.push(helper);
                    return helper as unknown as ChildProcess;
                }
            }
        });
    return { module, spawned, spawnArguments };
}

/** Whether a process with the given id is running. */
function isRunning(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

/** The processes whose parent is the given one, as the system reports them -- independently of the helper. */
function childrenOf(pid: number): number[] {
    const output: string = execSync(
        `powershell.exe -NoProfile -NonInteractive -Command "@(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}' | ForEach-Object { $_.ProcessId }) -join ','"`,
        { encoding: "utf8" });
    const trimmed: string = output.trim();
    return trimmed === "" ? [] : trimmed.split(",").map((pidText: string): number => Number(pidText));
}

/**
 * A process that lives for a few seconds with a child of its own (cmd.exe
 * running ping), so that a tree of two is on the system. The direct child
 * of this test process; nothing the helper is ever told about.
 */
function startUnrelatedTree(): ChildProcess {
    const child: ChildProcess = spawn("cmd.exe", ["/c", "ping -n 4 127.0.0.1"], { stdio: "ignore" });
    child.unref();
    return child;
}

describeOnWindows("the Windows process tree helper", () => {
    const spawned: ChildProcess[] = [];

    afterEach(() => {
        for (const child of spawned) {
            try {
                child.kill();
            } catch {
                /* best effort */
            }
        }
        spawned.length = 0;
        WindowsProcessTree.shared.stop();
    });

    it("reports the running root and the processes below it with their creation times", async () => {
        const helper: WindowsProcessTree = WindowsProcessTree.shared;
        strictEqual(await helper.whenReady(), true, "the helper did not come up");
        const rootProcess: ChildProcess = startUnrelatedTree();
        spawned.push(rootProcess);
        ok(rootProcess.pid !== undefined, "the process was not started");
        await delay(400);
        const root: ProcessRoot = { pid: rootProcess.pid, created: "" };
        const query = await helper.liveDescendants(root, new Map<number, TrackedProcess>());
        // The root itself is the first entry: the caller learns its creation
        // time from it, which tells it from a later process with the same id.
        strictEqual(query.live.length, 2, `expected the root and its child, got ${JSON.stringify(query.live)}`);
        strictEqual(query.live[0].pid, rootProcess.pid);
        ok(/^\d+$/.test(query.live[0].created), `expected a creation time, got ${JSON.stringify(query.live[0])}`);
        strictEqual(query.gone.length, 0);
        // The root's creation time is taken for what it is.
        root.created = query.live[0].created;
        const again = await helper.liveDescendants(root, new Map<number, TrackedProcess>());
        strictEqual(again.live.length, 2, `expected the root and its child again, got ${JSON.stringify(again.live)}`);
    });

    it("does not take a process that was given a recorded process's id for it, nor its children", async () => {
        // A process the invocation recorded (pid, creation time) ended, and
        // an unrelated process got its id. That process is running, and has
        // a child of its own: neither may be found, or terminated, as the
        // recorded process's.
        const helper: WindowsProcessTree = WindowsProcessTree.shared;
        strictEqual(await helper.whenReady(), true, "the helper did not come up");
        const unrelated: ChildProcess = startUnrelatedTree();
        spawned.push(unrelated);
        ok(unrelated.pid !== undefined, "the process was not started");
        await delay(400);
        const staleRecord: Map<number, TrackedProcess> = new Map<number, TrackedProcess>();
        staleRecord.set(unrelated.pid, { pid: unrelated.pid, created: "1" });
        const endedRoot: ProcessRoot = { pid: unrelated.pid, created: "1", deadBy: Date.now() };
        // Never seen ended (a dummy root: the recorded process is the entry)...
        const neverSeenEnded = await helper.liveDescendants({ pid: 1, created: "" }, staleRecord);
        deepStrictEqualPids(neverSeenEnded, [], `a process that got a recorded process's id was found: ${JSON.stringify(neverSeenEnded)}`);
        strictEqual(neverSeenEnded.gone.includes(unrelated.pid), true, "the recorded process should be reported as gone");
        // ...and seen ended a while ago.
        const seenEnded = await helper.liveDescendants(endedRoot, staleRecord);
        deepStrictEqualPids(seenEnded, [], `a process that got a recorded process's id was found below an ended root: ${JSON.stringify(seenEnded)}`);
        // A termination by the stale record leaves both processes alone.
        const terminated = await helper.terminate(endedRoot, staleRecord);
        deepStrictEqualPids({ live: terminated, gone: [] }, [], `a process that got a recorded process's id was taken for termination: ${JSON.stringify(terminated)}`);
        await delay(300);
        strictEqual(isRunning(unrelated.pid), true, "the process that got the recorded process's id was terminated");
        // The control: with the process's own creation time, it and its
        // child are found (and would be terminated).
        const liveQuery = await helper.liveDescendants({ pid: unrelated.pid, created: "" }, new Map<number, TrackedProcess>());
        strictEqual(liveQuery.live.length, 2, `expected the process and its child, got ${JSON.stringify(liveQuery.live)}`);
        const ownRecord: Map<number, TrackedProcess> = new Map<number, TrackedProcess>();
        ownRecord.set(unrelated.pid, { pid: unrelated.pid, created: liveQuery.live[0].created });
        const found = await helper.liveDescendants({ pid: 1, created: "" }, ownRecord);
        deepStrictEqualPids(found, [unrelated.pid, liveQuery.live[1].pid], `the recorded process and its child should be found by its own creation time: ${JSON.stringify(found)}`);
    });

    it("terminates through the handle whose creation time it checked", async () => {
        // The control for the tests above: with the process's own creation
        // time, it and its child ARE terminated. Each through ONE handle:
        // the process is opened, its creation time is read through that
        // handle, and it is terminated through it -- a process id can be
        // another process's by the time of the termination, and looking the
        // id up again could end that one instead.
        const helper: WindowsProcessTree = WindowsProcessTree.shared;
        strictEqual(await helper.whenReady(), true, "the helper did not come up");
        const unrelated: ChildProcess = startUnrelatedTree();
        spawned.push(unrelated);
        ok(unrelated.pid !== undefined, "the process was not started");
        await delay(400);
        const liveQuery = await helper.liveDescendants({ pid: unrelated.pid, created: "" }, new Map<number, TrackedProcess>());
        strictEqual(liveQuery.live.length, 2, `expected the process and its child, got ${JSON.stringify(liveQuery.live)}`);
        // The root as a caller recorded it that is still running: its
        // creation time known, never seen ended.
        const record: Map<number, TrackedProcess> = new Map<number, TrackedProcess>();
        for (const live of liveQuery.live) {
            record.set(live.pid, live);
        }
        const terminated = await helper.terminate({ pid: unrelated.pid, created: liveQuery.live[0].created }, record);
        deepStrictEqualPids({ live: terminated, gone: [] }, [unrelated.pid, liveQuery.live[1].pid], `the process and its child should be taken for termination: ${JSON.stringify(terminated)}`);
        await delay(400);
        strictEqual(isRunning(unrelated.pid), false, "the process was not terminated");
        strictEqual(isRunning(liveQuery.live[1].pid), false, "the child was not terminated");
    });

    it("follows a child begun in the millisecond its parent was seen ended", async () => {
        // When a process was first seen ended is known to the millisecond,
        // a creation time to 100 ns. Taken as the START of that millisecond,
        // a child begun later in the same millisecond -- before its parent
        // actually exited -- was rejected: neither awaited nor terminated.
        // The end of the millisecond is the bound, with the reuse clamp kept.
        const helper: WindowsProcessTree = WindowsProcessTree.shared;
        strictEqual(await helper.whenReady(), true, "the helper did not come up");
        // A process that exits at once and leaves a child behind: the
        // child's parent id is its (dead) parent's.
        const leaver: ChildProcess = spawn("cmd.exe", ["/d", "/s", "/c", '"start "" /b ping -n 12 127.0.0.1 >nul"'], { stdio: "ignore", windowsVerbatimArguments: true });
        const leaverPid: number | undefined = leaver.pid;
        await new Promise<void>((resolve: () => void): void => {
            leaver.on("exit", (): void => resolve());
        });
        ok(leaverPid !== undefined, "the process was not started");
        const survivors: number[] = childrenOf(leaverPid);
        strictEqual(survivors.length, 1, `expected the child the ended process left behind, got ${JSON.stringify(survivors)}`);
        try {
            // The child's creation time, as the helper reports it.
            const childPid: number = survivors[0];
            const identity: TreeQuery = await helper.liveDescendants({ pid: childPid, created: "" }, new Map<number, TrackedProcess>());
            const childCreated: string | undefined = identity.live.find((tracked: TrackedProcess): boolean => tracked.pid === childPid)?.created;
            ok(childCreated !== undefined, `the child's creation time was not reported: ${JSON.stringify(identity)}`);
            // The parent seen ended in the child's millisecond: no later
            // than that would the bound need to be to keep the child.
            // (Creation times are .NET ticks: 100 ns since the year 1.)
            const epochTicks: number = 621355968000000000;
            const seenEndedMs: number = Math.floor((Number(childCreated) - epochTicks) / 10000);
            const followed: TreeQuery = await helper.liveDescendants(
                { pid: leaverPid, created: "", started: seenEndedMs - 60000, deadBy: seenEndedMs }, new Map<number, TrackedProcess>());
            deepStrictEqualPids(followed, [childPid], `a child begun in the millisecond its parent was seen ended should be followed: ${JSON.stringify(followed)}`);
        } finally {
            for (const survivor of survivors) {
                try {
                    process.kill(survivor);
                } catch {
                    /* already gone */
                }
            }
        }
    });

    it("does not follow what is below the id of an ended process whose creation time is unknown", async () => {
        // A wrapper that exits before it was ever observed leaves nothing
        // that tells when its process began. Its id may have belonged to an
        // earlier process whose children survive -- their parent id is the
        // dead one --, and without a lower bound those could not be told
        // from the wrapper's own: nothing below such an id is reported or
        // terminated. The moment the process was started is such a bound:
        // only what was created after it counts.
        // A process that exits at once and leaves a child behind: the
        // child's parent id is its (dead) parent's.
        const leaver: ChildProcess = spawn("cmd.exe", ["/d", "/s", "/c", '"start "" /b ping -n 12 127.0.0.1 >nul"'], { stdio: "ignore", windowsVerbatimArguments: true });
        const leaverPid: number | undefined = leaver.pid;
        await new Promise<void>((resolve: () => void): void => {
            leaver.on("exit", (): void => resolve());
        });
        ok(leaverPid !== undefined, "the process was not started");
        const survivors: number[] = childrenOf(leaverPid);
        strictEqual(survivors.length, 1, `expected the child the ended process left behind, got ${JSON.stringify(survivors)}`);
        try {
            const helper: WindowsProcessTree = WindowsProcessTree.shared;
            strictEqual(await helper.whenReady(), true, "the helper did not come up");
            // No lower bound: the id alone authorizes nothing.
            const unknown: ProcessRoot = { pid: leaverPid, created: "", deadBy: Date.now() };
            deepStrictEqual((await helper.terminate(unknown, new Map<number, TrackedProcess>())).length, 0,
                "the children an earlier holder of the id left behind were taken for the ended process's");
            deepStrictEqual(childrenOf(leaverPid), survivors, "the children an earlier holder of the id left behind were terminated");
            // The moment the process was started as the lower bound -- here
            // after the child began: nothing below it either.
            const bounded: ProcessRoot = { pid: leaverPid, created: "", started: Date.now(), deadBy: Date.now() };
            deepStrictEqual((await helper.terminate(bounded, new Map<number, TrackedProcess>())).length, 0,
                "a child created before the process was started was taken for the ended process's");
            deepStrictEqual(childrenOf(leaverPid), survivors, "a child created before the process was started was terminated");
        } finally {
            for (const survivor of survivors) {
                try {
                    process.kill(survivor);
                } catch {
                    /* already gone */
                }
            }
        }
    });

    it("reports a recorded process as gone once it ended", async () => {
        const helper: WindowsProcessTree = WindowsProcessTree.shared;
        strictEqual(await helper.whenReady(), true, "the helper did not come up");
        const process_: ChildProcess = startUnrelatedTree();
        spawned.push(process_);
        ok(process_.pid !== undefined, "the process was not started");
        await delay(400);
        const root: ProcessRoot = { pid: process_.pid, created: "" };
        const known: Map<number, TrackedProcess> = new Map<number, TrackedProcess>();
        const first = await helper.liveDescendants(root, known);
        strictEqual(first.gone.length, 0, `nothing ended yet: ${JSON.stringify(first)}`);
        strictEqual(first.live.length, 2, `expected the process and its child, got ${JSON.stringify(first)}`);
        // Recorded as observed.
        known.set(first.live[1].pid, { pid: first.live[1].pid, created: first.live[1].created });
        root.created = first.live[0].created;
        // Both end.
        process_.kill();
        await new Promise<void>((resolve: () => void): void => {
            process_.on('exit', () => resolve());
        });
        await delay(200);
        // The root, seen ended by the caller: its own child (which may have
        // ended with it) is still looked for below its end, but the root
        // itself is not running any more.
        root.deadBy = Date.now();
        const after = await helper.liveDescendants(root, known);
        strictEqual(after.live.some((tracked: TrackedProcess): boolean => tracked.pid === process_.pid), false, `the ended root was reported as running: ${JSON.stringify(after)}`);
        if (!after.live.some((tracked: TrackedProcess): boolean => tracked.pid === first.live[1].pid)) {
            // The child ended too: it is reported as gone (seen ended for the first time).
            strictEqual(after.gone.includes(first.live[1].pid), true, `the ended child should be reported as gone: ${JSON.stringify(after)}`);
        }
    });

    it("rejects a request whose write fails because the helper closed its input, and answers the next one with a new helper", async () => {
        // A write that fails is reported on the stream (EPIPE), not on the
        // process: it must reach the request in flight instead of going
        // unhandled.
        const helper: WindowsProcessTree = WindowsProcessTree.shared;
        strictEqual(await helper.whenReady(), true, "the helper did not come up");
        const uncaught: Error[] = [];
        const onUncaught: (error: Error) => void = (error: Error): void => { uncaught.push(error); };
        process.on("uncaughtException", onUncaught);
        try {
            const failing: Promise<unknown> = helper.liveDescendants({ pid: process.pid, created: "" }, new Map<number, TrackedProcess>());
            // Let the request write its line, then fail the stream.
            await new Promise<void>((resolve: () => void): void => {
                setImmediate(resolve);
            });
            const helperChild: ChildProcess | undefined = (helper as unknown as { child?: ChildProcess }).child;
            const stdin: NodeJS.WritableStream | null | undefined = helperChild?.stdin;
            ok(stdin !== undefined && stdin !== null, "the helper has no input stream");
            const pipeError: Error & { code?: string } = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
            stdin.emit("error", pipeError);
            // The helper is forgotten (the next request starts a new one): end the old one.
            helperChild?.kill();
            await strictRejects(failing, pipeError);
            await delay(100);
            strictEqual(uncaught.length, 0, `an error went unhandled: ${uncaught.map((error: Error): string => error.message).join(", ")}`);
            // The failed helper is forgotten; the next request starts a new one.
            const query = await helper.liveDescendants({ pid: process.pid, created: "" }, new Map<number, TrackedProcess>());
            // (The test process is the root; the new helper is its child.)
            const self: TrackedProcess | undefined = query.live.find((tracked: TrackedProcess): boolean => tracked.pid === process.pid);
            ok(self !== undefined, `expected this process among the running ones, got ${JSON.stringify(query.live)}`);
            ok(/^\d+$/.test(self.created), `expected a creation time, got ${JSON.stringify(self)}`);
        } finally {
            process.off("uncaughtException", onUncaught);
        }
    });

    it("fails open when the helper was stopped, and is not started over and over after a failed start", async () => {
        const helper: WindowsProcessTree = WindowsProcessTree.shared;
        strictEqual(await helper.whenReady(), true, "the helper did not come up");
        // A request in flight when the helper is stopped is rejected: the
        // caller proceeds as if nothing were known.
        const interrupted: Promise<unknown> = helper.liveDescendants({ pid: process.pid, created: "" }, new Map<number, TrackedProcess>());
        await new Promise<void>((resolve: () => void): void => {
            setImmediate(resolve);
        });
        helper.stop();
        await strictRejects(interrupted, /stopped/);
        // A start that fails is not retried for a while (see restartDelayMs):
        // a missing PowerShell must not be started by every compilation.
        const originalStartMs: number = processTreeTimeouts.startMs;
        processTreeTimeouts.startMs = 1;
        try {
            strictEqual(await helper.whenReady(), false, "the helper should not have come up within a millisecond");
        } finally {
            processTreeTimeouts.startMs = originalStartMs;
        }
        const retryAfter: number = (helper as unknown as { retryAfter: number }).retryAfter;
        ok(retryAfter > Date.now(), "a failed start should not be retried immediately");
        await strictRejects(helper.liveDescendants({ pid: process.pid, created: "" }, new Map<number, TrackedProcess>()), /not tried again yet/);
    });
});

describe("the process tree helper's output stream", () => {
    /** Waits until the helper received its count-th request line, and returns it. */
    async function awaitRequest(helper: FakeHelper, count: number): Promise<string> {
        await waitUntil((): boolean => helper.requests.length >= count, `request ${count} did not reach the helper`);
        return helper.requests[count - 1];
    }

    it("sends the script through the standard input, ahead of the requests, on a short command line", async () => {
        // The script used to BE the command line, base64-encoded. It grew
        // with the helper until it passed what CreateProcess accepts on a
        // command line (32,767 characters), and from then on the helper
        // could not be started any more -- silently, since it fails open:
        // nothing was known about any process tree, and a process a
        // compiler left behind was no longer waited for. The command line
        // holds a bootstrap now, which reads the script from the standard
        // input, ended by a token the script cannot contain by accident.
        const { module, spawned, spawnArguments } = loadWithFakeHelpers();
        const ready: Promise<boolean> = module.WindowsProcessTree.shared.whenReady();
        await waitUntil((): boolean => spawned.length === 1, "the helper was not started");
        spawned[0].say("ready\r\n");
        strictEqual(await ready, true, "the helper was not recognized as ready");
        // A bootstrap, whatever the script's size (well under half the
        // limit even once base64-encoded as UTF-16).
        const commandLine: string = spawnArguments[0].join(" ");
        ok(commandLine.length < 16000, `the command line should hold a bootstrap only: ${commandLine.length} characters`);
        // The whole script, ahead of every request.
        strictEqual(spawned[0].script, helperScript.replace(/\r\n/g, "\n") + "\n");
        // And a request is a request.
        const helper: WindowsProcessTree = module.WindowsProcessTree.shared;
        const query: Promise<TreeQuery> = helper.liveDescendants({ pid: 1, created: "" }, new Map<number, TrackedProcess>());
        strictEqual(await awaitRequest(spawned[0], 1), "q 1:-:0:0");
        spawned[0].say("123 456\r\nend\r\n");
        deepStrictEqual((await query).live, [{ pid: 123, created: "456" }]);
    });

    it("is started with a script the helper's input reads as it was written: plain ASCII", () => {
        // The input is decoded with the console's code page, not as the
        // UTF-16 an encoded command is.
        strictEqual(/^[\x00-\x7F]*$/.test(helperScript), true, "the helper script must be plain ASCII");
    });

    it("discards what was found below an unidentified root that ended while the request was on its way, unless the helper saw the very process", async () => {
        // A root whose creation time is not known yet is told from a later
        // process with the same id by nothing but its being running. When
        // it ended while the request was queued or being answered, its id
        // may be another process's by the time the helper looks, and what
        // the helper found is that process's tree: recorded as the
        // compiler's, a later timeout would have terminated it.
        const { module, spawned } = loadWithFakeHelpers();
        const helper: WindowsProcessTree = module.WindowsProcessTree.shared;
        const ready: Promise<boolean> = helper.whenReady();
        await waitUntil((): boolean => spawned.length === 1, "the helper was not started");
        spawned[0].say("ready\r\n");
        strictEqual(await ready, true);
        // Ended while the request was pending, and the root the helper
        // reports began after the request: not the process that was
        // started.
        const reused: ProcessRoot = { pid: 1, created: "", started: Date.now() };
        const first: Promise<TreeQuery> = helper.liveDescendants(reused, new Map<number, TrackedProcess>());
        strictEqual(await awaitRequest(spawned[0], 1), `q 1:-:0:${reused.started}`);
        reused.deadBy = Date.now();
        spawned[0].say("1 99999999999999999999\n2 99999999999999999998\nend\r\n");
        deepStrictEqual(await first, { live: [], gone: [] });
        // The same, with the root reported as begun BEFORE the request: the
        // very process, seen while it ran -- what was found below it is its
        // own.
        const seen: ProcessRoot = { pid: 3, created: "", started: Date.now() };
        const second: Promise<TreeQuery> = helper.liveDescendants(seen, new Map<number, TrackedProcess>());
        await awaitRequest(spawned[0], 2);
        seen.deadBy = Date.now();
        spawned[0].say("3 1\n4 2\ngone 5\nend\r\n");
        deepStrictEqual(await second, { live: [{ pid: 3, created: "1" }, { pid: 4, created: "2" }], gone: [5] });
    });

    it("terminates an unidentified root only as an ended one", async () => {
        // By the time the helper acts on the request, a root whose creation
        // time is not known may have ended and its id may be another
        // process's: the request carries the moment of the request as the
        // one the process is seen ended by, so that nothing begun after it
        // counts as its own.
        const { module, spawned } = loadWithFakeHelpers();
        const helper: WindowsProcessTree = module.WindowsProcessTree.shared;
        const ready: Promise<boolean> = helper.whenReady();
        await waitUntil((): boolean => spawned.length === 1, "the helper was not started");
        spawned[0].say("ready\r\n");
        strictEqual(await ready, true);
        const terminated: Promise<TrackedProcess[]> = helper.terminate({ pid: 9, created: "", started: Date.now() }, new Map<number, TrackedProcess>());
        const request: string = await awaitRequest(spawned[0], 1);
        ok(request.startsWith("k 9:-:") && !request.startsWith("k 9:-:0:"), `the request should carry the moment the root is taken for ended: ${request}`);
        spawned[0].say("end\r\n");
        deepStrictEqual(await terminated, []);
    });

    it("recognizes the greeting although its line end is split between two chunks", async () => {
        // The helper's output is read in chunks of arbitrary size: the
        // "\r\n" that ends a line can arrive as "\r" and "\n".
        const { module, spawned } = loadWithFakeHelpers();
        const ready: Promise<boolean> = module.WindowsProcessTree.shared.whenReady();
        await waitUntil((): boolean => spawned.length === 1, "the helper was not started");
        spawned[0].say("ready\r");
        await delay(20);
        spawned[0].say("\n");
        strictEqual(await ready, true, "the helper was not recognized as ready");
    });

    it("recognizes a response although its line ends are split between chunks", async () => {
        const { module, spawned } = loadWithFakeHelpers();
        const originalRequestMs: number = module.processTreeTimeouts.requestMs;
        module.processTreeTimeouts.requestMs = 2000;
        try {
            const helper: WindowsProcessTree = module.WindowsProcessTree.shared;
            const ready: Promise<boolean> = helper.whenReady();
            await waitUntil((): boolean => spawned.length === 1, "the helper was not started");
            spawned[0].say("ready\r\n");
            strictEqual(await ready, true, "the helper was not recognized as ready");
            const query: Promise<TreeQuery> = helper.liveDescendants({ pid: 1, created: "" }, new Map<number, TrackedProcess>());
            await awaitRequest(spawned[0], 1);
            // Every line end of the response split after its "\r".
            spawned[0].say("123 456\r");
            spawned[0].say("\n7");
            spawned[0].say("89 999\r\nend\r");
            await delay(20);
            spawned[0].say("\n");
            deepStrictEqual((await query).live, [{ pid: 123, created: "456" }, { pid: 789, created: "999" }]);
        } finally {
            module.processTreeTimeouts.requestMs = originalRequestMs;
        }
    });

    it("does not prefix the partial response of a helper that was given up on to its replacement's greeting", async () => {
        // A helper that dies (or stops answering) half-way through a
        // response is replaced by the next request. What it left in the
        // buffer must go with it, or the replacement's greeting is never
        // recognized -- and no helper ever is again.
        const { module, spawned } = loadWithFakeHelpers();
        const originalStartMs: number = module.processTreeTimeouts.startMs;
        module.processTreeTimeouts.startMs = 1000;
        try {
            const helper: WindowsProcessTree = module.WindowsProcessTree.shared;
            const ready: Promise<boolean> = helper.whenReady();
            await waitUntil((): boolean => spawned.length === 1, "the helper was not started");
            spawned[0].say("ready\r\n");
            strictEqual(await ready, true, "the helper was not recognized as ready");
            // A request whose answer never completes: the helper ends with
            // the terminator half written (a line without its end stays in
            // the buffer).
            const interrupted: Promise<TreeQuery> = helper.liveDescendants({ pid: 1, created: "" }, new Map<number, TrackedProcess>());
            await awaitRequest(spawned[0], 1);
            spawned[0].say("123 456\r\nend");
            spawned[0].die();
            await rejects(interrupted, /exited/);
            // The next request starts a replacement, whose greeting must
            // be recognized on its own.
            const next: Promise<TreeQuery> = helper.liveDescendants({ pid: 1, created: "" }, new Map<number, TrackedProcess>());
            await waitUntil((): boolean => spawned.length === 2, "the replacement helper was not started");
            await delay(20);
            spawned[1].say("ready\r\n");
            await awaitRequest(spawned[1], 1);
            spawned[1].say("789 999\r\nend\r\n");
            deepStrictEqual((await next).live, [{ pid: 789, created: "999" }]);
        } finally {
            module.processTreeTimeouts.startMs = originalStartMs;
        }
    });
});

function deepStrictEqualPids(query: { live: TrackedProcess[]; gone: number[] }, expectedPids: number[], message: string): void {
    strictEqual(query.live.length, expectedPids.length, message);
    for (const pid of expectedPids) {
        ok(query.live.some((tracked: TrackedProcess): boolean => tracked.pid === pid), `${message}: ${pid} is missing from ${JSON.stringify(query.live)}`);
    }
}

async function strictRejects(promise: Promise<unknown>, expected: Error | RegExp): Promise<void> {
    let rejection: unknown;
    let rejected: boolean = false;
    try {
        await promise;
    } catch (error) {
        rejection = error;
        rejected = true;
    }
    ok(rejected, `expected the promise to reject, but it fulfilled (${rejection})`);
    if (expected instanceof Error) {
        strictEqual(rejection, expected, `expected ${expected.message}, got ${String(rejection)}`);
    } else {
        ok(rejection instanceof Error && expected.test(rejection.message), `expected a rejection matching ${String(expected)}, got ${String(rejection)}`);
    }
}
