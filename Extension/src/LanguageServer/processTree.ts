/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */
'use strict';

import { ChildProcess, spawn } from 'child_process';

/**
 * A process that a compiler invocation started -- directly or through
 * intermediates. Its creation time tells it from an unrelated process that
 * was given the same process id after it ended: a process id must never be
 * waited for, or terminated, on its own.
 */
export interface TrackedProcess {
    pid: number;
    /** The process's start time (UTC ticks), as the helper reports it. */
    created: string;
}

interface PendingRequest {
    lines: string[];
    resolve(lines: string[]): void;
    reject(error: Error): void;
}

/** Timeouts of the process tree helper (overridable in tests). */
export const processTreeTimeouts: { startMs: number; requestMs: number; firstStartWaitMs: number; observationIntervalMs: number; drainIntervalMs: number } = {
    /** How long the helper may take to come up. */
    startMs: 15000,
    /** How long a single query may take. */
    requestMs: 10000,
    /**
     * How long the first compiler invocation of this process waits for the
     * helper to come up before the compiler is started. A wrapper that
     * returns right away while a detached process finishes its work lives
     * only a few hundred milliseconds, and so does the process through
     * which such a detached one is created: nothing is learned about them
     * unless the helper watches from the start.
     */
    firstStartWaitMs: 5000,
    /**
     * How often a running compiler's process tree is observed: every
     * process below the compiler that is seen alive can be found again
     * later through its id, also once it has ended itself (Windows keeps
     * a process's parent id), which is how the processes it started are
     * found after it exited.
     */
    observationIntervalMs: 50,
    /** How often the processes a compiler left behind are checked once it exited itself. */
    drainIntervalMs: 50
};

/**
 * The helper: a PowerShell process that stays alive for this process's
 * lifetime and answers queries about the process tree. It takes the system's
 * process table with one tool-help snapshot (a few milliseconds) and builds
 * the parent map from it; the processes it reports come with their creation
 * time, so that a caller can tell a process from a later one that was given
 * the same id.
 *
 * Protocol: a request per line, a response of lines terminated by "end".
 *  - "q <root> [<pid>:<created>]...": the processes that are running now
 *    and descend from <root> or from any of the listed ones; of the listed
 *    ones, those still running with the recorded creation time.
 *  - "k <root> [<pid>:<created>]...": the same, and each of them is
 *    terminated.
 * The helper exits when its input ends, so it never outlives this process.
 */
const helperScript: string = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class CpptoolsProcessTree {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct PROCESSENTRY32 {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    public static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    public static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);
    // TH32CS_SNAPPROCESS: every process, with its parent's id.
    public static Dictionary<uint, List<uint>> Children() {
        Dictionary<uint, List<uint>> children = new Dictionary<uint, List<uint>>();
        IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
        if (snapshot == new IntPtr(-1)) return children;
        PROCESSENTRY32 entry = new PROCESSENTRY32();
        entry.dwSize = (uint)Marshal.SizeOf(entry);
        if (Process32FirstW(snapshot, ref entry)) {
            do {
                List<uint> list;
                if (!children.TryGetValue(entry.th32ParentProcessID, out list)) {
                    list = new List<uint>();
                    children[entry.th32ParentProcessID] = list;
                }
                list.Add(entry.th32ProcessID);
            } while (Process32NextW(snapshot, ref entry));
        }
        CloseHandle(snapshot);
        return children;
    }
}
'@
function Get-CreationTime([int]$processId) {
    # The start time of a RUNNING process, or '' when it is gone.
    try {
        $process = [System.Diagnostics.Process]::GetProcessById($processId)
        if ($process.HasExited) { return '' }
        return $process.StartTime.ToUniversalTime().Ticks.ToString()
    } catch { return '' }
}
[Console]::Out.WriteLine('ready')
while ($null -ne ($line = [Console]::In.ReadLine())) {
    $parts = $line.Trim() -split ' '
    $result = New-Object 'System.Collections.Generic.List[string]'
    try {
        if ($parts[0] -eq 'q' -or $parts[0] -eq 'k') {
            $children = [CpptoolsProcessTree]::Children()
            # The processes recorded earlier. Those still running (with the
            # same creation time) are reported themselves; ALL of them serve
            # as roots of the search: a process that ended already left its
            # id as the parent of the processes it started.
            $alive = @{}
            $roots = New-Object 'System.Collections.Generic.List[uint32]'
            $roots.Add([uint32]$parts[1])
            for ($index = 2; $index -lt $parts.Length; ++$index) {
                $pair = $parts[$index] -split ':'
                if ($pair.Length -eq 2) {
                    [uint32]$recordedId = 0
                    if ([uint32]::TryParse($pair[0], [ref]$recordedId)) {
                        $roots.Add($recordedId)
                        if ((Get-CreationTime ([int]$recordedId)) -eq $pair[1]) {
                            $alive[[int]$recordedId] = $pair[1]
                        }
                    }
                }
            }
            # Everything running below the root and below the recorded processes.
            $seen = @{}
            $queue = New-Object 'System.Collections.Generic.Queue[uint32]'
            foreach ($rootId in $roots) { $queue.Enqueue($rootId) }
            while ($queue.Count -gt 0) {
                $current = $queue.Dequeue()
                $kids = $children[$current]
                if ($null -ne $kids) {
                    foreach ($kid in $kids) {
                        if (-not $seen.ContainsKey($kid)) {
                            $seen[$kid] = $true
                            $created = Get-CreationTime ([int]$kid)
                            if ($created -ne '') { $result.Add("$kid $created") }
                            $queue.Enqueue($kid)
                        }
                    }
                }
            }
            foreach ($recordedId in $alive.Keys) { $result.Add("$recordedId $($alive[$recordedId])") }
            if ($parts[0] -eq 'k') {
                foreach ($entry in $result) {
                    $id = [int]($entry -split ' ')[0]
                    try { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue } catch {}
                }
            }
        }
    } catch {
        $result.Add('error')
    }
    foreach ($entry in $result) { [Console]::Out.WriteLine($entry) }
    [Console]::Out.WriteLine('end')
}
`;

/**
 * The Windows process tree helper of this extension host: one PowerShell
 * process, started on demand, shared by every compiler invocation. It lets
 * the generation tell whether processes a compiler started are still
 * running once the compiler itself has exited -- a wrapper that returns
 * while a descendant with redirected standard output finishes the work
 * holds no pipe the caller could wait for. (POSIX needs no helper: the
 * compiler's process group is queried directly, see moduleInterfaceCompiler.)
 *
 * Every request fails open: when the helper cannot be started or does not
 * answer, nothing is known about descendants, and the caller proceeds as if
 * there were none.
 */
export class WindowsProcessTree {
    private static current: WindowsProcessTree | undefined;

    public static get shared(): WindowsProcessTree {
        if (WindowsProcessTree.current === undefined) {
            WindowsProcessTree.current = new WindowsProcessTree();
        }
        return WindowsProcessTree.current;
    }

    /** The helper's PowerShell source (tests). */
    public static get script(): string {
        return helperScript;
    }

    private child?: ChildProcess;
    /** Resolves once the helper announced that it is ready. */
    private ready?: Promise<void>;
    private buffered: string = "";
    private pending?: PendingRequest;
    /** Settles when the request in flight is over: requests take turns, so that responses are never confused. */
    private idle: Promise<void> = Promise.resolve();

    /** Starts the helper when it is not running (it takes a moment to come up: start it before it is needed). */
    public prepare(): void {
        void this.ensureStarted().catch((): undefined => undefined);
    }

    /**
     * Waits (bounded) for the helper to be ready to answer. Whether it is:
     * when it is not, nothing is known about any process tree.
     */
    public async whenReady(): Promise<boolean> {
        if (this.ready === undefined) {
            this.prepare();
        }
        // Not a Promise.race: its promise would be resolved a second time
        // when the losing input settles later.
        const readyInTime: boolean = await new Promise<boolean>((resolve: (ready: boolean) => void): void => {
            let done: boolean = false;
            const finish = (ready: boolean): void => {
                if (!done) {
                    done = true;
                    clearTimeout(timer);
                    resolve(ready);
                }
            };
            const timer: NodeJS.Timeout = setTimeout((): void => finish(false), processTreeTimeouts.firstStartWaitMs);
            void this.ready?.then((): void => finish(true), (): void => finish(false));
        });
        return readyInTime;
    }

    /**
     * The processes that are running now and were started by the given
     * root process (directly or through intermediates), together with the
     * known ones that are still running with their recorded creation time.
     * Nothing is known when the helper is unavailable.
     */
    public async liveDescendants(rootPid: number, known: ReadonlyMap<number, string>): Promise<TrackedProcess[]> {
        return this.parse(await this.request(`q ${requestArguments(rootPid, known)}`));
    }

    /**
     * Terminates the root's running descendants (see liveDescendants) and
     * returns them. Nothing is known when the helper is unavailable.
     */
    public async terminate(rootPid: number, known: ReadonlyMap<number, string>): Promise<TrackedProcess[]> {
        return this.parse(await this.request(`k ${requestArguments(rootPid, known)}`));
    }

    /** Stops the helper (tests). */
    public stop(): void {
        if (WindowsProcessTree.current === this) {
            WindowsProcessTree.current = undefined;
        }
        this.ready = undefined;
        this.child?.kill();
        this.child = undefined;
        this.rejectPending(new Error("the process tree helper was stopped"));
    }

    private ensureStarted(): Promise<void> {
        if (this.ready !== undefined) {
            return this.ready;
        }
        this.ready = new Promise<void>((resolve: () => void, reject: (error: Error) => void) => {
            const script: string = Buffer.from(helperScript, "utf16le").toString("base64");
            let child: ChildProcess;
            try {
                child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", script],
                    { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
            } catch (error) {
                reject(error instanceof Error ? error : new Error(String(error)));
                return;
            }
            this.child = child;
            // Nothing here keeps this process alive: the helper ends with
            // its input when this process is gone.
            child.unref();
            unrefStream(child.stdin);
            unrefStream(child.stdout);
            let greeted: boolean = false;
            const startTimer: NodeJS.Timeout = setTimeout((): void => {
                if (!greeted) {
                    failed(new Error("the process tree helper did not come up"));
                }
            }, processTreeTimeouts.startMs);
            const failed = (error: Error): void => {
                clearTimeout(startTimer);
                this.forget(child);
                child.kill();
                // The start may have been given up on by then; the failure
                // is reported to whoever awaits it.
                reject(error);
            };
            child.stdout?.setEncoding("utf8");
            child.stdout?.on("data", (chunk: string): void => {
                if (this.child !== child) {
                    // A superseded helper's output.
                    return;
                }
                this.buffered += chunk.replace(/\r\n/g, "\n");
                if (!greeted) {
                    const greeting: string = "ready\n";
                    if (!this.buffered.startsWith(greeting)) {
                        return;
                    }
                    greeted = true;
                    clearTimeout(startTimer);
                    this.buffered = this.buffered.substring(greeting.length);
                    resolve();
                }
                this.pump();
            });
            child.on("error", (error: Error): void => {
                if (!greeted) {
                    failed(error);
                }
            });
            child.on("exit", (): void => {
                if (!greeted) {
                    failed(new Error("the process tree helper exited before it was ready"));
                } else if (this.child === child) {
                    // It ends with this process's input; anything else is
                    // unexpected: the next request starts a new one.
                    this.forget(child);
                    this.rejectPending(new Error("the process tree helper exited"));
                }
            });
        });
        return this.ready;
    }

    /** Forgets the given helper, so that the next request starts a new one. */
    private forget(child: ChildProcess | undefined): void {
        if (child === undefined || this.child === child) {
            this.child = undefined;
            this.ready = undefined;
        }
    }

    private rejectPending(error: Error): void {
        if (this.pending !== undefined) {
            this.pending.reject(error);
            this.pending = undefined;
        }
    }

    /** Sends a request and returns the helper's response lines; rejects when the helper is unavailable. */
    private async request(line: string): Promise<string[]> {
        // One request at a time: the helper answers in order, and a second
        // request sent while one is pending would take over its response.
        const previous: Promise<void> = this.idle;
        let release: () => void = (): void => undefined;
        this.idle = new Promise<void>((resolve: () => void): void => {
            release = resolve;
        });
        await previous;
        try {
            return await this.perform(line);
        } finally {
            release();
        }
    }

    private async perform(line: string): Promise<string[]> {
        await this.ensureStarted();
        const stdin: NodeJS.WritableStream | null = this.child?.stdin ?? null;
        if (stdin === null) {
            throw new Error("the process tree helper is not running");
        }
        const lines: string[] = await new Promise<string[]>((resolve: (lines: string[]) => void, reject: (error: Error) => void) => {
            const timer: NodeJS.Timeout = setTimeout((): void => {
                // A helper that does not answer is given up on: the next
                // request starts a new one.
                if (this.child !== undefined) {
                    this.child.kill();
                }
                this.forget(this.child);
                this.rejectPending(new Error("the process tree helper did not answer"));
            }, processTreeTimeouts.requestMs);
            this.pending = {
                lines: [],
                resolve: (response: string[]): void => {
                    clearTimeout(timer);
                    resolve(response);
                },
                reject: (error: Error): void => {
                    clearTimeout(timer);
                    reject(error);
                }
            };
            stdin.write(`${line}\n`);
        });
        return lines;
    }

    /** Hands complete response lines to the pending request. */
    private pump(): void {
        const pending: PendingRequest | undefined = this.pending;
        if (pending === undefined) {
            this.buffered = "";
            return;
        }
        for (;;) {
            const end: number = this.buffered.indexOf("\n");
            if (end === -1) {
                return;
            }
            const line: string = this.buffered.substring(0, end);
            this.buffered = this.buffered.substring(end + 1);
            if (line === "end") {
                this.pending = undefined;
                pending.resolve(pending.lines);
                return;
            }
            pending.lines.push(line);
        }
    }

    private parse(lines: string[]): TrackedProcess[] {
        const processes: TrackedProcess[] = [];
        const seen: Set<number> = new Set<number>();
        for (const line of lines) {
            const match: RegExpMatchArray | null = line.match(/^(\d+) (\d+)$/);
            if (match !== null && !seen.has(Number(match[1]))) {
                seen.add(Number(match[1]));
                processes.push({ pid: Number(match[1]), created: match[2] });
            }
        }
        return processes;
    }
}

/** The root and the known processes of a request, in the helper's format. */
function requestArguments(rootPid: number, known: ReadonlyMap<number, string>): string {
    const arguments_: string[] = [String(rootPid)];
    for (const [pid, created] of known) {
        arguments_.push(`${pid}:${created}`);
    }
    return arguments_.join(" ");
}

/** Takes a stream out of this process's liveness accounting (see ensureStarted). */
function unrefStream(stream: NodeJS.ReadableStream | NodeJS.WritableStream | undefined | null): void {
    (stream as unknown as { unref?(): void } | undefined | null)?.unref?.();
}
