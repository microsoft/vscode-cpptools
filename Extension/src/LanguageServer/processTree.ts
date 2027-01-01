/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */
'use strict';

import { ChildProcess, spawn } from 'child_process';

/**
 * A process that a compiler invocation recorded. Its creation time tells it
 * from an unrelated process that was given the same process id after it
 * ended: a process id must never be waited for, or terminated, on its own.
 */
export interface TrackedProcess {
    pid: number;
    /** The process's start time (UTC ticks), as the helper reports it. */
    created: string;
    /**
     * When the process was first seen ended (milliseconds since the epoch);
     * undefined while it was only seen running. Windows keeps a process's
     * id as the parent of the processes it started after it ended, so its
     * children remain findable -- but only until its id is given to another
     * process, whose children would then be found the same way. The ones
     * created no later than this moment are still its own.
     */
    deadBy?: number;
}

/** The compiler process of an invocation (see TrackedProcess). */
export interface ProcessRoot {
    pid: number;
    /** Its start time (UTC ticks), once the helper reported the process running; "" before. */
    created: string;
    /**
     * When the invocation requested the process's start (milliseconds since
     * the epoch): it was created no earlier. The lower bound for what may be
     * its children while its creation time is unknown (a wrapper that exited
     * before it was ever observed) -- without it, nothing below its id could
     * be told from what an earlier holder of the id left behind. Undefined
     * (or 0) when it is not known: then nothing below the id is followed
     * once the process ended.
     */
    started?: number;
    deadBy?: number;
}

/** A process tree query's answer. */
export interface TreeQuery {
    /** The processes that are running now and descend from the root (the root included). */
    live: TrackedProcess[];
    /** Recorded processes that were seen ended for the first time. */
    gone: number[];
}

interface PendingRequest {
    lines: string[];
    resolve(lines: string[]): void;
    reject(error: Error): void;
}

/** Timeouts of the process tree helper (overridable in tests). */
export const processTreeTimeouts: { startMs: number; requestMs: number; firstStartWaitMs: number; observationIntervalMs: number; drainIntervalMs: number; memberScanIntervalMs: number; restartDelayMs: number } = {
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
     * process below the compiler that is seen alive is recorded, which is
     * how the processes it started are found after it exited.
     */
    observationIntervalMs: 50,
    /** How often the processes a compiler left behind are checked once it exited itself. */
    drainIntervalMs: 50,
    /**
     * How often, at most, the members of a process group that still exists
     * are told apart on Linux (see processGroupIsRunning in
     * moduleInterfaceCompiler): a look is a walk of /proc, and the group is
     * polled far more often.
     */
    memberScanIntervalMs: 200,
    /**
     * How long a helper that failed to come up is not tried again: a
     * missing or broken PowerShell must not be started over and over by
     * every compilation.
     */
    restartDelayMs: 60000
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
 *  - "q <entry>...": which running processes descend from the entries.
 *  - "k <entry>...": the same, and each of them is terminated.
 * An entry is "<pid>:<created>:<seenEnd>[:<notBefore>]": the creation time
 * the caller recorded ("-" if none), when the caller first saw the process
 * ended, in milliseconds (0 if never), and -- for a process whose creation
 * time was not recorded -- when the caller started it, in milliseconds (0 if
 * not known): it was created no earlier. A process id is only trusted while
 * it is certain: the entry's process is running under its id if it was never
 * seen ended -- the caller's handle on the process keeps its id from being
 * given away until the caller sees its exit -- and its creation time, if
 * recorded, is the one running now. Such a process, and everything below it,
 * counts. A process that was seen ended, or whose id another process holds
 * by now, is only the parent of the processes created no later than when it
 * was seen ended -- and before the process that holds its id now began, since
 * those below that one are its own. And nothing created before the process
 * that holds an id began is that process's child: it was left behind by an
 * earlier holder of the id. That needs a LOWER bound for the process: its
 * recorded creation time, or else the moment its start was requested. A
 * process that ended with neither -- never seen running, and not known when
 * it began -- is not followed at all: what is below its id may as well be an
 * earlier holder's, and an unknown creation time must not authorize
 * termination by process id alone. A process that already ended is still
 * followed when its creation time is known (until now): it may have left
 * processes behind that outlive it. A recorded process seen ended for the
 * first time is reported as "gone <pid>"; the running ones as
 * "<pid> <created>" (the compiler's own process included).
 * The helper exits when its input ends, so it never outlives this process.
 *
 * The script reaches the helper through its standard input (see
 * WindowsProcessTree.ensureStarted), so its size is not bound by the
 * command line; it must be plain ASCII, though: that is the encoding the
 * input is read with.
 */
export const helperScript: string = `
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
    [StructLayout(LayoutKind.Sequential)]
    public struct FILETIME { public uint dwLowDateTime; public uint dwHighDateTime; }
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, uint processId);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetProcessTimes(IntPtr process, out FILETIME creation, out FILETIME exit, out FILETIME kernel, out FILETIME user);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool TerminateProcess(IntPtr process, uint exitCode);
    // PROCESS_QUERY_LIMITED_INFORMATION: enough to read a process's times.
    private const uint ProcessQueryLimitedInformation = 0x1000;
    // PROCESS_TERMINATE: enough to end it.
    private const uint ProcessTerminate = 0x0001;
    // The ticks (of the .NET calendar, which counts from the year 1) up to the year 1601, where the
    // system's file times begin.
    private const long FileTimeOffset = 504911232000000000L;
    // The creation time of the process the handle is open on, as the system recorded it (a file time);
    // 0 when it cannot be read. "ended" tells whether the process already ended.
    private static long CreationFileTime(IntPtr process, out bool ended) {
        FILETIME creation, exit, kernel, user;
        ended = true;
        if (!GetProcessTimes(process, out creation, out exit, out kernel, out user)) return 0;
        ended = exit.dwLowDateTime != 0 || exit.dwHighDateTime != 0;
        return (long)(((ulong)creation.dwHighDateTime << 32) | (ulong)creation.dwLowDateTime);
    }
    // The creation time of the RUNNING process with the given id, in .NET ticks (UTC), or 0 when the
    // process is gone or cannot be opened. Read as the system recorded it: converting a file time to a
    // calendar time and back (as Process.StartTime and ToUniversalTime do, through local time) is
    // ambiguous for a process that began in the hour a clock is turned back.
    public static long CreationTimeTicks(uint processId) {
        IntPtr process = OpenProcess(ProcessQueryLimitedInformation, false, processId);
        if (process == IntPtr.Zero) return 0;
        try {
            bool ended;
            long created = CreationFileTime(process, out ended);
            return ended ? 0 : created + FileTimeOffset;
        } finally { CloseHandle(process); }
    }
    // Terminates the process with the given id when it is the very one whose creation time is the given
    // one (.NET ticks, UTC, as CreationTimeTicks reports it), and returns whether it was. Through ONE
    // handle: the process is opened once, its creation time is read through that handle, and it is
    // terminated through the same handle. A process id is given to another process the moment its
    // holder exits; looked up again between the check and the termination, that other process would
    // be the one terminated -- exactly what the creation time is to prevent.
    public static bool Terminate(uint processId, long createdTicks) {
        IntPtr process = OpenProcess(ProcessQueryLimitedInformation | ProcessTerminate, false, processId);
        if (process == IntPtr.Zero) return false;
        try {
            bool ended;
            long created = CreationFileTime(process, out ended);
            if (ended || created == 0 || created + FileTimeOffset != createdTicks) return false;
            return TerminateProcess(process, 0xffffffff);
        } finally { CloseHandle(process); }
    }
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
    # The start time of a RUNNING process (UTC ticks), or '' when it is gone. Read as the system recorded
    # it, through a handle of the process -- the same way the termination reads it (see Terminate).
    $created = [CpptoolsProcessTree]::CreationTimeTicks([uint32]$processId)
    if ($created -eq 0) { return '' }
    return $created.ToString()
}
$epochTicks = [DateTime]::new(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc).Ticks
[Console]::Out.WriteLine('ready')
while ($null -ne ($line = [Console]::In.ReadLine())) {
    $parts = $line.Trim() -split ' '
    $result = New-Object 'System.Collections.Generic.List[string]'
    try {
        if ($parts[0] -eq 'q' -or $parts[0] -eq 'k') {
            # Taken BEFORE the snapshot. A process created after this moment is not in the parent
            # relationships the snapshot records -- if it is listed all the same (it began while the
            # snapshot was taken), what the snapshot says about its parent is not its own.
            $snapshotAt = [DateTime]::UtcNow.Ticks
            $children = [CpptoolsProcessTree]::Children()
            $now = [DateTime]::UtcNow.Ticks
            $forever = [long]::MaxValue
            # The recorded creation times, by process id.
            $knownCreated = @{}
            # The search frontier, as (process id, latest creation time of a process below it that still counts, earliest).
            $frontier = New-Object 'System.Collections.Generic.List[object]'
            $seen = @{}
            $accepted = New-Object 'System.Collections.Generic.List[object]'
            for ($index = 1; $index -lt $parts.Length; ++$index) {
                $fields = $parts[$index] -split ':'
                if ($fields.Length -lt 3 -or $fields[0] -eq '') { continue }
                $recordedId = [int]$fields[0]
                $recordedCreated = $fields[1]
                $since = [long]0
                if ($recordedCreated -ne '-') { $since = [long]$recordedCreated; $knownCreated[$recordedId] = $since }
                # When the caller started a process of an unknown creation time: it was created no earlier.
                $notBefore = [long]0
                if ($fields.Length -ge 4 -and $fields[3] -ne '0') { $notBefore = $epochTicks + [long]$fields[3] * 10000 }
                # When the caller first saw the process ended, in milliseconds -- the END of that millisecond: creation times
                # are 100 ns apart, and a child begun later in the same millisecond, before its parent exited, is the parent's.
                # (The id-reuse clamp below still cuts this off at a process that holds the id now.)
                $seenEnd = [long]0
                if ($fields[2] -ne '0') { $seenEnd = $epochTicks + ([long]$fields[2] + 1) * 10000 - 1 }
                $currentCreated = Get-CreationTime $recordedId
                $seen[[int]$recordedId] = $true
                if ($seenEnd -eq 0 -and $currentCreated -ne '' -and ($recordedCreated -eq '-' -or $currentCreated -eq $recordedCreated)) {
                    # Running, never seen ended, and the recorded process (or with nothing recorded to tell it apart).
                    $accepted.Add(@([int]$recordedId, $currentCreated))
                    $frontier.Add(@([uint32]$recordedId, $forever, [long]$currentCreated))
                } elseif ($recordedCreated -eq '-' -and $notBefore -eq 0) {
                    # Ended with nothing that tells when it began: what is below its id may be an earlier holder's. Not followed.
                    continue
                } else {
                    # Ended, or its id belongs to another process by now.
                    $limit = $seenEnd
                    if ($limit -eq 0) {
                        $limit = $now
                        if ($recordedCreated -ne '-') { $result.Add("gone $recordedId") }
                    }
                    if ($currentCreated -ne '' -and [long]$currentCreated -lt $limit) {
                        # Another process holds the id: what started after that one began is its own.
                        $limit = [long]$currentCreated
                    }
                    if ($recordedCreated -eq '-') { $since = $notBefore }
                    $frontier.Add(@([uint32]$recordedId, $limit, $since))
                }
            }
            for ($position = 0; $position -lt $frontier.Count; ++$position) {
                $parent = $frontier[$position]
                $limit = [long]$parent[1]
                $since = [long]$parent[2]
                $kids = $children[[uint32]$parent[0]]
                if ($null -eq $kids) { continue }
                foreach ($kid in $kids) {
                    if ($seen.ContainsKey([int]$kid)) { continue }
                    $seen[[int]$kid] = $true
                    $kidCreated = Get-CreationTime ([int]$kid)
                    if ($kidCreated -eq '') {
                        # Already ended. Followed only when its creation time was recorded (it was seen running): what is below an id
                        # whose holder's beginning is unknown may be an earlier holder's. Then what it started is still looked for, until now.
                        if (-not $knownCreated.ContainsKey([int]$kid)) { continue }
                        $frontier.Add(@([uint32]$kid, $now, $knownCreated[[int]$kid]))
                        continue
                    }
                    if ([long]$kidCreated -gt $snapshotAt) {
                        # Began after the snapshot was started: the id was the snapshot's child's, and is this process's now.
                        # Not the child the snapshot recorded, and nothing below it is followed. (A child that began while the
                        # snapshot was taken is caught by the next look.)
                        continue
                    }
                    if ([long]$kidCreated -lt $since -or [long]$kidCreated -gt $limit) {
                        # Started before the process that holds the parent's id began, or after it was seen ended: somebody else's.
                        continue
                    }
                    $accepted.Add(@([int]$kid, $kidCreated))
                    $frontier.Add(@([uint32]$kid, $forever, [long]$kidCreated))
                }
            }
            foreach ($entry in $accepted) { $result.Add("$($entry[0]) $($entry[1])") }
            if ($parts[0] -eq 'k') {
                # In the order found: the compiler's own process first, then what it started (a batch
                # file whose child is killed first runs on to its next line, and writes its output).
                foreach ($entry in $accepted) {
                    # Only what is still the very process that was accepted. Its handle is opened once, and its
                    # creation time is checked through that handle and it is terminated through it: the id
                    # may belong to another process by now, and that one must not be looked up and killed.
                    [void][CpptoolsProcessTree]::Terminate([uint32]$entry[0], [long]$entry[1])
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

    private child?: ChildProcess;
    /** Resolves once the helper announced that it is ready. */
    private ready?: Promise<void>;
    private buffered: string = "";
    private pending?: PendingRequest;
    /** Settles when the request in flight is over: requests take turns, so that responses are never confused. */
    private idle: Promise<void> = Promise.resolve();
    /** Before this moment a helper that failed to come up is not started again. */
    private retryAfter: number = 0;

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
            if (this.ready === undefined) {
                // Not started now (a failed start is not retried for a
                // while): nothing is known about any process tree.
                return false;
            }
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
     * The processes that are running now and descend from the given root
     * or from the recorded ones (see the protocol above: what is found below
     * an ended process is validated by creation times). Nothing is known
     * when the helper is unavailable.
     *
     * A root whose creation time is not known yet ("") is told from a later
     * process with the same id by nothing but its being running. When its
     * process ends while the request is on its way -- queued behind another,
     * or being answered --, its id may be another process's by the time the
     * helper looks, and what the helper found may be that process's tree:
     * recorded as the compiler's, a later timeout would terminate it. The
     * answer is taken only if the helper saw the very process that was
     * started: the root, running, with a creation time BEFORE the request
     * was made -- nothing that got the id afterwards can have one. Any
     * other answer to a root that ended meanwhile is discarded (nothing is
     * known then, as when the helper is unavailable); the next look asks
     * with what is known by then, that the process ended and when.
     */
    public async liveDescendants(root: ProcessRoot, known: ReadonlyMap<number, TrackedProcess>): Promise<TreeQuery> {
        const unidentified: boolean = root.created === "";
        const seenEndedBefore: number | undefined = root.deadBy;
        const requestedAt: number = Date.now();
        const query: TreeQuery = this.parse(await this.request(`q ${requestArguments(root, known)}`));
        if (unidentified && seenEndedBefore === undefined && root.deadBy !== undefined) {
            const reportedRoot: TrackedProcess | undefined = query.live.find((tracked: TrackedProcess): boolean => tracked.pid === root.pid);
            // The moment of the request is known to the millisecond, the creation time to 100 ns: a
            // process created in the millisecond of the request counts as created before it.
            const sawTheProcessStarted: boolean = reportedRoot !== undefined && Number(reportedRoot.created) <= ticksOf(requestedAt + 1);
            if (!sawTheProcessStarted) {
                return { live: [], gone: query.gone };
            }
        }
        return query;
    }

    /**
     * Terminates the running descendants of the root and of the recorded
     * processes (see liveDescendants) and returns them. Nothing is known
     * when the helper is unavailable.
     *
     * A root whose creation time is not known yet is only terminated as an
     * ENDED one, from the moment of the request at the latest: by the time
     * the helper acts on the request the process may have ended and its id
     * may be another process's, and what began after that moment is not the
     * compiler's. (The caller terminates only a compiler it ended itself.)
     */
    public async terminate(root: ProcessRoot, known: ReadonlyMap<number, TrackedProcess>): Promise<TrackedProcess[]> {
        if (root.created === "" && root.deadBy === undefined) {
            root.deadBy ??= Date.now();
        }
        return this.parse(await this.request(`k ${requestArguments(root, known)}`)).live;
    }

    /** Stops the helper (tests). */
    public stop(): void {
        if (WindowsProcessTree.current === this) {
            WindowsProcessTree.current = undefined;
        }
        this.ready = undefined;
        this.retryAfter = 0;
        this.child?.kill();
        this.child = undefined;
        this.rejectPending(new Error("the process tree helper was stopped"));
    }

    private ensureStarted(): Promise<void> {
        if (this.ready !== undefined) {
            return this.ready;
        }
        if (Date.now() < this.retryAfter) {
            return Promise.reject(new Error("the process tree helper is not tried again yet"));
        }
        this.ready = new Promise<void>((resolve: () => void, reject: (error: Error) => void) => {
            // Whatever a helper that was given up on left in the buffer
            // (half a response) must not be prefixed to this one's greeting.
            this.buffered = "";
            // The script does not travel on the command line. As a base64
            // "-EncodedCommand" it grew with the helper until it passed what
            // CreateProcess accepts on a command line (32,767 characters),
            // and the helper could not be started any more -- silently, since
            // the helper fails open: nothing was known about any process tree
            // from then on. The command line holds a bootstrap only. It reads
            // the script from the helper's standard input, where the requests
            // go too: a first line announcing a token, the script, and the
            // token again to end it (a line of the script cannot end it by
            // accident, and a partial script is never run).
            const token: string = `cpptools-process-tree-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
            const bootstrap: string = "$line = [Console]::In.ReadLine(); if ($null -eq $line -or -not $line.StartsWith('script ')) { exit 1 }; "
                + "$token = $line.Substring(7); $script = ''; while ($null -ne ($line = [Console]::In.ReadLine()) -and $line -ne $token) { $script += $line + [char]10 }; "
                + "if ($line -eq $token) { Invoke-Expression $script }";
            let child: ChildProcess;
            try {
                child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand",
                    Buffer.from(bootstrap, "utf16le").toString("base64")], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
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
            let failedOnce: boolean = false;
            const failed = (error: Error): void => {
                // Once: the start timer, an error and the exit can all
                // report the same failure.
                if (failedOnce) {
                    return;
                }
                failedOnce = true;
                clearTimeout(startTimer);
                this.forget(child);
                child.kill();
                this.retryAfter = Date.now() + processTreeTimeouts.restartDelayMs;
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
                // Line ends are normalized over the WHOLE buffer: a chunk
                // can end between the "\r" and the "\n" of one, and a
                // greeting or terminator left as "ready\r\n" or "end\r\n"
                // would never be recognized.
                this.buffered = `${this.buffered}${chunk}`.replace(/\r\n/g, "\n");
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
            // An error on the process is reported on it, but a write that
            // fails -- the helper closed its input -- is reported on the
            // stream: both must reach the request in flight (and neither
            // may go unhandled).
            child.on("error", (error: Error): void => {
                if (!greeted) {
                    failed(error);
                } else if (this.child === child) {
                    this.forget(child);
                    this.rejectPending(error);
                }
            });
            child.stdin?.on("error", (error: Error): void => {
                if (!greeted) {
                    failed(error);
                } else if (this.child === child) {
                    this.forget(child);
                    this.rejectPending(error);
                }
            });
            child.stdout?.on("error", (error: Error): void => {
                if (!greeted) {
                    failed(error);
                } else if (this.child === child) {
                    this.forget(child);
                    this.rejectPending(error);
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
            // The script, ahead of every request (see the bootstrap above).
            // Its write is reported on the stream, whose error handler
            // rejects the start in flight (registered above).
            child.stdin?.write(`script ${token}\n${helperScript}\n${token}\n`);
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
            // A failed write is reported on the stream, whose error handler
            // rejects the request in flight (see ensureStarted).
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

    private parse(lines: string[]): TreeQuery {
        const query: TreeQuery = { live: [], gone: [] };
        const seen: Set<number> = new Set<number>();
        for (const line of lines) {
            const gone: RegExpMatchArray | null = line.match(/^gone (\d+)$/);
            if (gone !== null) {
                query.gone.push(Number(gone[1]));
                continue;
            }
            const live: RegExpMatchArray | null = line.match(/^(\d+) (\d+)$/);
            if (live !== null && !seen.has(Number(live[1]))) {
                seen.add(Number(live[1]));
                query.live.push({ pid: Number(live[1]), created: live[2] });
            }
        }
        return query;
    }
}

/** The root and the recorded processes of a request, in the helper's format. */
function requestArguments(root: ProcessRoot, known: ReadonlyMap<number, TrackedProcess>): string {
    const arguments_: string[] = [`${root.pid}:${root.created || "-"}:${root.deadBy ?? 0}:${root.started ?? 0}`];
    for (const [pid, tracked] of known) {
        arguments_.push(`${pid}:${tracked.created}:${tracked.deadBy ?? 0}`);
    }
    return arguments_.join(" ");
}

/**
 * A moment in milliseconds since the epoch, in the ticks the helper reports
 * creation times in: 100 nanoseconds since the year 1. (The number is
 * beyond what a double holds exactly; the loss is a fraction of a
 * millisecond, and moments are compared from milliseconds away.)
 */
function ticksOf(millisecondsSinceEpoch: number): number {
    return millisecondsSinceEpoch * 10000 + 621355968000000000;
}

/** Takes a stream out of this process's liveness accounting (see ensureStarted). */
function unrefStream(stream: NodeJS.ReadableStream | NodeJS.WritableStream | undefined | null): void {
    (stream as unknown as { unref?(): void } | undefined | null)?.unref?.();
}
