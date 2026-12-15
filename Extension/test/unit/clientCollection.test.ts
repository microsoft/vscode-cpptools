/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { it } from 'mocha';
import { ok, strictEqual } from 'node:assert';
import * as sinon from 'sinon';
import proxyquire = require('proxyquire');

it('replays visible C++ editors to the replacement default client after recreation', async () => {
    class StubClient {
        public readonly RootFolder = undefined;
        public readonly TrackedDocuments = new Map<string, never>();
        public readonly deactivate = sinon.spy();
        public readonly dispose = sinon.spy();
        public readonly onDidChangeVisibleTextEditors = sinon.stub().resolves();
    }

    const cppEditor = { document: { languageId: 'cpp' } };
    const textEditor = { document: { languageId: 'plaintext' } };
    const visibleEditors = [cppEditor, textEditor];
    const createdClients: StubClient[] = [];
    const subscription = { dispose: sinon.spy() };
    const { ClientCollection }: typeof import('../../src/LanguageServer/clientCollection') = proxyquire.noCallThru()(
        '../../src/LanguageServer/clientCollection', {
            vscode: {
                window: { visibleTextEditors: visibleEditors },
                workspace: { onDidChangeWorkspaceFolders: () => subscription }
            },
            '../common': { isCpp: (document: { languageId: string }) => document.languageId === 'cpp' },
            '../telemetry': {},
            '../Utility/Async/returns': { logAndReturn: { undefined: (error: unknown) => { throw error; } } },
            './client': {
                createClient: () => {
                    const client = new StubClient();
                    createdClients.push(client);
                    return client;
                },
                DefaultClient: { stopLanguageClient: () => Promise.resolve(), handOverModuleFileWatchersOf: (): void => undefined }
            },
            './customProviders': { getCustomConfigProviders: () => [] },
            './timeTelemetryCollector': { TimeTelemetryCollector: class { } }
        });
    const collection = new ClientCollection();
    try {
        const oldClient = collection.getDefaultClient();
        await collection.recreateClients();
        strictEqual(createdClients.length, 2, 'The default client should be replaced once');
        strictEqual(collection.getDefaultClient(), createdClients[1], 'The replacement should become the default client');
        sinon.assert.calledOnce(createdClients[0].dispose);
        sinon.assert.notCalled(createdClients[0].onDidChangeVisibleTextEditors);
        sinon.assert.calledOnceWithExactly(createdClients[1].onDidChangeVisibleTextEditors, [cppEditor]);
        strictEqual(visibleEditors.length, 2, 'Recreation should not change editor visibility');
        strictEqual(oldClient, createdClients[0], 'Only the isolated original client should be replaced');
    } finally {
        await collection.dispose();
    }
    sinon.assert.calledOnce(subscription.dispose);
});

it('announces each replaced client to its successor before the successor is created', async () => {
    // The clients are recreated after a language server stop. A replaced
    // client hands its dependency watchers over to the client created for
    // the same workspace folder: the announcement must be made before that
    // client is created (it takes the watchers over as it is constructed),
    // so that no dependency goes unobserved while the clients are replaced.
    class StubClient {
        public readonly TrackedDocuments = new Map<string, never>();
        public readonly deactivate = sinon.spy();
        public readonly dispose = sinon.spy();
        public readonly onDidChangeVisibleTextEditors = sinon.stub().resolves();
        constructor(public readonly RootFolder: { uri: { toString(): string } } | undefined) { }
    }

    const events: string[] = [];
    const { ClientCollection }: typeof import('../../src/LanguageServer/clientCollection') = proxyquire.noCallThru()(
        '../../src/LanguageServer/clientCollection', {
            vscode: {
                window: { visibleTextEditors: [] },
                workspace: {
                    onDidChangeWorkspaceFolders: () => ({ dispose: (): void => undefined }),
                    workspaceFolders: [folder('a'), folder('b')]
                }
            },
            '../common': { isCpp: (): boolean => false, asFolder: (uri: { toString(): string }): string => uri.toString() },
            '../telemetry': {},
            '../Utility/Async/returns': { logAndReturn: { undefined: (error: unknown) => { throw error; } } },
            './client': {
                createClient: (workspaceFolder?: unknown) => {
                    events.push(`created ${(workspaceFolder as { uri: { toString(): string } }).uri.toString()}`);
                    return new StubClient(workspaceFolder as StubClient['RootFolder']);
                },
                DefaultClient: {
                    stopLanguageClient: () => Promise.resolve(),
                    handOverModuleFileWatchersOf: (client: StubClient): void => {
                        events.push(`announced ${client.RootFolder?.uri.toString()}`);
                    }
                }
            },
            './customProviders': { getCustomConfigProviders: () => [] },
            './timeTelemetryCollector': { TimeTelemetryCollector: class { } }
        });

    function folder(name: string): { uri: { toString(): string } } {
        return { uri: { toString: (): string => `file:///c%3A/${name}` } };
    }

    const collection = new ClientCollection();
    try {
        // One client per folder (the first folder's is the default client).
        strictEqual(events.length, 2, `expected a client for each folder: ${events.join(", ")}`);
        await collection.recreateClients();
        const replacements: string[] = events.slice(2);
        strictEqual(replacements.length, 4, `expected an announcement and a replacement per client: ${events.join(", ")}`);
        for (let index: number = 0; index < replacements.length; index += 2) {
            const announced: string = replacements[index];
            const created: string = replacements[index + 1];
            ok(announced.startsWith("announced "), `expected an announcement first, got: ${replacements.join(", ")}`);
            strictEqual(created, announced.replace("announced", "created"),
                `the client for a folder should be created right after the replaced one was announced: ${replacements.join(", ")}`);
        }
    } finally {
        await collection.dispose();
    }
});
