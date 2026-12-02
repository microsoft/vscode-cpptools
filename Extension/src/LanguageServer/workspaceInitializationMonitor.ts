/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */
'use strict';

/**
 * How long the language server may stay in the workspace initialization phase before `onStuck` is called.
 * Other tag parser statuses that last less than `initializationStatusGraceMs` do not interrupt the phase.
 */
export const stuckInitializingNoticeDelayMs: number = 2 * 60 * 1000;

/**
 * How many crashes in a row in the workspace initialization phase stop the language server from being restarted.
 * A crash outside the phase, or a server that finishes parsing the workspace, starts the count again.
 */
export const maxConsecutiveInitializationCrashes: number = 3;

/** How long another tag parser status has to last before the workspace initialization phase is considered left. */
export const initializationStatusGraceMs: number = 2000;

const maxCrashesInCrashWindow: number = 5;
const crashWindowMs: number = 3 * 60 * 1000;

export enum CrashAction {
    /** Start a new language server. */
    Restart,
    /** The language server crashed 5 times in 3 minutes. */
    StopCrashedTooOften,
    /** The language server crashed `maxConsecutiveInitializationCrashes` times in a row while initializing the workspace. */
    StopInitializationCrashLoop
}

// The unformatted English text of the tag parser statuses that a language server reports while it enumerates the
// files of the workspace after it started (see "status_initializing*" in nativeStrings.json).
// The "Initializing projects" statuses are deliberately not listed. After a start they are reported for a short time
// once the enumeration is over. A running server also reports them when it enumerates the workspace again, for
// example after a setting changed; that case is not covered here.
const workspaceInitializationStatuses: ReadonlySet<string> = new Set<string>([
    'Initializing',
    'Initializing ({0} of {1})',
    'Initializing ({0} of {1}): {2}',
    'Initializing {0}'
]);

/**
 * @param text The `text` of the LocalizeStringParams of a tag parse status notification, not the localized string that is shown in the UI.
 */
export function isWorkspaceInitializationStatus(text: string): boolean {
    return workspaceInitializationStatuses.has(text);
}

/**
 * Keeps track of whether the language server is in the phase in which it enumerates the files of the workspace,
 * and decides whether the language server is restarted after a crash.
 *
 * A language server that never gets out of this phase (for example because of symbolic links that make it visit
 * the same folders over and over) grows until the OS terminates it, which can take much longer than the 3 minutes
 * in which 5 crashes stop the restarts. Without the additional rule here it would be restarted forever.
 *
 * There is one language server process for all workspace folders, so there is one monitor for all clients.
 */
export class WorkspaceInitializationMonitor {
    private serverRunning: boolean = false;
    private parsingWorkspace: boolean = false;
    private initializationStatusReceived: boolean = false;
    private pauseWasRequested: boolean = false;
    private serverReportedPaused: boolean = false;
    private stuckReported: boolean = false;
    private stuckTimer: NodeJS.Timeout | undefined;
    private otherStatusTimer: NodeJS.Timeout | undefined;
    private readonly crashTimes: number[] = [];
    private consecutiveInitializationCrashes: number = 0;

    /**
     * @param onStuck Called at most once per language server process, when it has been in the workspace initialization
     * phase for `stuckInitializingNoticeDelayMs`.
     */
    constructor(private readonly onStuck: () => void) { }

    /**
     * True while workspace parsing is in progress, the last tag parse status of this parsing cycle is one of the
     * workspace initialization statuses (or another status has not lasted for `initializationStatusGraceMs` yet),
     * and parsing is neither paused nor requested to be paused. Tag parse statuses only count while a language
     * server is running.
     */
    public get isInitializingWorkspace(): boolean {
        return this.parsingWorkspace && this.initializationStatusReceived && !this.pauseWasRequested && !this.serverReportedPaused;
    }

    /** A new language server process is about to be started. The crash history is kept. */
    public serverStarted(): void {
        this.resetPhase();
        this.stuckReported = false;
        this.serverRunning = true;
    }

    /**
     * The language server process is being stopped on purpose. Notifications that it still sends while
     * it shuts down are ignored.
     */
    public serverStopped(): void {
        this.serverRunning = false;
        this.resetPhase();
    }

    /** Mirrors `isParsingWorkspace` of the client model. */
    public setParsingWorkspace(value: boolean): void {
        this.parsingWorkspace = value;
        if (!value) {
            // A tag parse status says nothing about the next parsing cycle. It is forgotten when a cycle ends and
            // not when one starts, because the language server reports the start of workspace parsing and its
            // first tag parse status at almost the same time, and the two can arrive in either order.
            // The price is that a status which arrives after its cycle ended counts for the next cycle until
            // another status of that cycle has lasted for `initializationStatusGraceMs`.
            this.forgetInitializationStatus();
        }
        this.update();
    }

    /**
     * The language server reported that it finished parsing the workspace. A crash during a later initialization
     * does not continue the series of crashes from before: the server got through in between.
     */
    public workspaceParsingDone(): void {
        if (this.serverRunning) {
            this.consecutiveInitializationCrashes = 0;
        }
        this.setParsingWorkspace(false);
    }

    /**
     * A status other than an initialization status ends the phase only when it lasts for `initializationStatusGraceMs`:
     * when files change, the language server reports "Parsing files" for a moment and then goes on initializing.
     * Until then the phase counts as not left, also for a crash.
     * @param text The `text` of the LocalizeStringParams of the notification.
     */
    public tagParseStatusChanged(text: string, isPaused: boolean): void {
        if (!this.serverRunning) {
            // A language server that is shutting down still sends notifications.
            return;
        }
        this.serverReportedPaused = isPaused;
        if (isWorkspaceInitializationStatus(text)) {
            this.forgetInitializationStatus();
            this.initializationStatusReceived = true;
        } else if (this.initializationStatusReceived && this.otherStatusTimer === undefined) {
            this.otherStatusTimer = setTimeout(() => {
                this.forgetInitializationStatus();
                this.update();
            }, initializationStatusGraceMs);
        }
        this.update();
    }

    /** The extension is about to ask the language server to pause parsing. */
    public pauseRequested(): void {
        this.pauseWasRequested = true;
        this.update();
    }

    /** The extension is about to ask the language server to resume parsing. */
    public resumeRequested(): void {
        this.pauseWasRequested = false;
        this.update();
    }

    /**
     * The language server process went away unexpectedly.
     * @param now The time of the crash, in milliseconds.
     */
    public serverCrashed(now: number): CrashAction {
        const crashedDuringInitialization: boolean = this.isInitializingWorkspace;
        this.serverRunning = false;
        this.resetPhase();

        let crashedTooOften: boolean = false;
        this.crashTimes.push(now);
        if (this.crashTimes.length >= maxCrashesInCrashWindow) {
            const elapsed: number = this.crashTimes[this.crashTimes.length - 1] - this.crashTimes[0];
            if (elapsed <= crashWindowMs) {
                crashedTooOften = true;
            } else {
                this.crashTimes.shift();
            }
        }

        this.consecutiveInitializationCrashes = crashedDuringInitialization ? this.consecutiveInitializationCrashes + 1 : 0;

        if (crashedTooOften) {
            return CrashAction.StopCrashedTooOften;
        }
        if (this.consecutiveInitializationCrashes >= maxConsecutiveInitializationCrashes) {
            return CrashAction.StopInitializationCrashLoop;
        }
        return CrashAction.Restart;
    }

    private forgetInitializationStatus(): void {
        this.initializationStatusReceived = false;
        if (this.otherStatusTimer !== undefined) {
            clearTimeout(this.otherStatusTimer);
            this.otherStatusTimer = undefined;
        }
    }

    private resetPhase(): void {
        this.parsingWorkspace = false;
        this.forgetInitializationStatus();
        this.pauseWasRequested = false;
        this.serverReportedPaused = false;
        this.update();
    }

    private update(): void {
        if (!this.isInitializingWorkspace) {
            if (this.stuckTimer !== undefined) {
                clearTimeout(this.stuckTimer);
                this.stuckTimer = undefined;
            }
        } else if (this.stuckTimer === undefined && !this.stuckReported) {
            // Progress within the phase does not restart the timer: it measures the time spent in the phase.
            this.stuckTimer = setTimeout(() => {
                this.stuckTimer = undefined;
                if (this.isInitializingWorkspace && !this.stuckReported) {
                    this.stuckReported = true;
                    this.onStuck();
                }
            }, stuckInitializingNoticeDelayMs);
        }
    }
}
