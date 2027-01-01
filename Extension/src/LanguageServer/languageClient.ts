/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */
'use strict';

import { ChildProcess } from 'child_process';
import { Disposable, TextDocument } from 'vscode';
import { CancellationToken, FoldingRangeRequest, NotificationHandler, NotificationType, RequestType } from 'vscode-languageclient';
import * as rpc from 'vscode-languageclient/node';
import { ManualSignal } from '../Utility/Async/manualSignal';

export class LanguageClient {
    private _rpcClient?: rpc.LanguageClient;
    private readonly _started = new ManualSignal<void>(true);

    /**
     * Returns a promise that waits for the RPC connection to be ready.
     */
    public get ready(): Promise<void> {
        return this._started;
    }

    /**
     * Set the initialization state of the underlying RPC client.
     * This is used to indicate that the underlying RPC client has been initialized and is ready to send requests.
     * If resetting the RPC client, set this to false.
     */
    public set isStarted(value: boolean) {
        if (value) {
            this._started.resolve();
        } else {
            this._started.reset();
        }
    }

    /**
     * Returns true if the underlying RPC client has been initialized.
     * Used in cases where a quick check of the initialization state is desired instead of waiting on the `ready` promise.
     */
    public get isInitialized(): boolean {
        return !!this._rpcClient;
    }

    /**
     * Set the underlying RPC client.
     * This should only be called once during initialization.
     */
    public setLanguageClient(languageClient?: rpc.LanguageClient): void {
        this._rpcClient = languageClient;
    }

    /**
     * Validate and return the underlying RPC client.
     * Strips away the `undefined` type from `this._rpcClient`.
     */
    private get rpcClient(): rpc.LanguageClient {
        if (!this._rpcClient) {
            throw new Error("Attempting to use languageClient before initialized");
        }

        return this._rpcClient;
    }

    public async getProtocol2CodeConverter(): Promise<rpc.LanguageClient["protocol2CodeConverter"]> {
        await this.ready;
        return this.rpcClient.protocol2CodeConverter;
    }

    public async getCode2ProtocolConverter(): Promise<rpc.LanguageClient["code2ProtocolConverter"]> {
        await this.ready;
        return this.rpcClient.code2ProtocolConverter;
    }

    public async refreshFoldingRanges(document: TextDocument): Promise<void> {
        await this.ready;
        this.rpcClient.getFeature(FoldingRangeRequest.method).getProvider(document)?.onDidChangeFoldingRange.fire();
    }

    public async sendRequest<P, R, E>(type: RequestType<P, R, E>, params: P, token?: CancellationToken): Promise<R> {
        await this.ready;
        return this.rpcClient.sendRequest(type, params, token);
    }

    public async sendNotification<P>(type: NotificationType<P>, params?: P): Promise<void> {
        await this.ready;
        return this.rpcClient.sendNotification(type, params);
    }

    public onNotification<P>(type: NotificationType<P>, handler: NotificationHandler<P>): Disposable {
        // These messages are received from cpptools, and therefore it is not needed to await the ready signal.
        return this.rpcClient.onNotification(type, handler);
    }

    public stop(): Promise<void> {
        return this._rpcClient?.stop() ?? Promise.resolve();
    }

    /**
     * Stop the language server and wait (bounded by timeoutMs) for its child
     * process to actually exit: rpc.LanguageClient.stop() resolves after the
     * shutdown/exit handshake while the server process may still be tearing
     * down and holding mapped module interface files.
     */
    public async stopAndWaitForExit(timeoutMs: number): Promise<void> {
        const serverProcess: ChildProcess | undefined =
            (this._rpcClient as unknown as { _serverProcess?: ChildProcess } | undefined)?._serverProcess;
        const exited: Promise<void> | undefined =
            serverProcess !== undefined && serverProcess.exitCode === null && serverProcess.signalCode === null
                ? new Promise<void>((resolve: () => void) => {
                    let settled: boolean = false;
                    const finish: () => void = (): void => {
                        if (!settled) {
                            settled = true;
                            resolve();
                        }
                    };
                    serverProcess.once('exit', finish);
                    serverProcess.once('close', finish);
                })
                : undefined;
        // The exit is waited for even when the shutdown fails: the server
        // process may still be running then, and may still hold what must
        // be released before the caller proceeds (module interface files it
        // keeps memory-mapped). The shutdown's error is the one reported.
        try {
            await this.stop();
        } finally {
            if (exited !== undefined) {
                await new Promise<void>((resolve: () => void) => {
                    const timer: NodeJS.Timeout = setTimeout(resolve, timeoutMs);
                    void exited.then(() => {
                        clearTimeout(timer);
                        resolve();
                    });
                });
            }
        }
    }
}
