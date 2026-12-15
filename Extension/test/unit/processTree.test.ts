/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { ChildProcess, spawn } from 'child_process';
import { ok, strictEqual } from 'node:assert';
import { afterEach, describe, it } from 'mocha';
import { ProcessRoot, processTreeTimeouts, TrackedProcess, WindowsProcessTree } from '../../src/LanguageServer/processTree';

// The helper is Windows-only.
const describeOnWindows: (title: string, callback: () => void) => void = process.platform === 'win32' ? describe : describe.skip;

function delay(ms: number): Promise<void> {
    return new Promise<void>((resolve: () => void): void => {
        setTimeout(resolve, ms);
    });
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
