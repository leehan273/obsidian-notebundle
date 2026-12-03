import { App, Component } from "obsidian";
import type { DataWriteOptions, TFile, TFolder, Vault } from "obsidian";
import { around } from "monkey-around";

interface AttachmentVault extends Vault {
    getAvailablePathForAttachments(
        name: string,
        extension: string,
        source: TFile | null,
    ): Promise<string>;
}

export interface AttachmentApp extends App {
    vault: AttachmentVault;
    saveAttachment(
        name: string,
        extension: string,
        data: ArrayBuffer,
        source?: TFile | null,
    ): Promise<TFile>;
    importAttachments(files: readonly unknown[], folder: TFolder | null): Promise<TFile[]>;
    importDirectory(path: string, name: string, folder: TFolder | null): Promise<TFolder | null>;
}

interface PathRequest {
    readonly note: TFile | null;
    readonly createdAt: number;
    readonly ambiguous: boolean;
}

export class AttachmentStorageObserver extends Component {
    private readonly requestsByPath = new Map<string, PathRequest>();
    private synchronousOrigin: TFile | null | undefined;
    private listening = false;

    public constructor(
        private readonly app: AttachmentApp,
        private readonly onCreated: (note: TFile, attachment: TFile) => void,
    ) {
        super();
    }

    public override onload(): void {
        this.listening = true;
        const getOrigin = () => this.synchronousOrigin;
        const observePathRequest = this.observePathRequest.bind(this);
        const observeBinaryCreation = this.observeBinaryCreation.bind(this);
        this.register(
            around(this.app, {
                importAttachments: (next) =>
                    function (
                        this: AttachmentApp,
                        files: readonly unknown[],
                        folder: TFolder | null,
                    ): Promise<TFile[]> {
                        const origin = getOrigin();
                        // null is an explicit source; undefined means this is not a scoped import.
                        if (origin === undefined) return next.call(this, files, folder);

                        // Keep this import's origin for later saves without replacing app.saveAttachment.
                        const saveAttachment = this.saveAttachment.bind(this);
                        const importer = Object.create(this) as AttachmentApp;
                        importer.saveAttachment = (name, extension, data) =>
                            saveAttachment(name, extension, data, origin);
                        importer.importDirectory = this.importDirectory.bind(this);
                        return next.call(importer, files, folder);
                    },
            }),
        );
        this.register(
            around(this.app.vault, {
                getAvailablePathForAttachments: (next) =>
                    function (
                        this: AttachmentVault,
                        name: string,
                        extension: string,
                        source: TFile | null,
                    ): Promise<string> {
                        return observePathRequest(source, () =>
                            next.call(this, name, extension, source),
                        );
                    },
                createBinary: (next) =>
                    function (
                        this: Vault,
                        path: string,
                        data: ArrayBuffer,
                        options?: DataWriteOptions,
                    ): Promise<TFile> {
                        return observeBinaryCreation(path, () =>
                            next.call(this, path, data, options),
                        );
                    },
            }),
        );
    }

    public override onunload(): void {
        this.listening = false;
        this.requestsByPath.clear();
    }

    public withOrigin<T>(origin: TFile | null, next: () => T): T {
        // Scope the origin to this synchronous call; keeping it across await would mix concurrent inputs.
        const previous = this.synchronousOrigin;
        this.synchronousOrigin = origin;
        try {
            return next();
        } finally {
            this.synchronousOrigin = previous;
        }
    }

    private async observePathRequest(
        source: TFile | null,
        next: () => Promise<string>,
    ): Promise<string> {
        const path = await next();
        this.removeExpiredRequests();
        if (!this.listening || this.app.vault.getAbstractFileByPath(path)) return path;
        const previous = this.requestsByPath.get(path);
        this.requestsByPath.set(path, {
            note: source,
            createdAt: Date.now(),
            ambiguous: previous !== undefined,
        });
        return path;
    }

    private async observeBinaryCreation(path: string, next: () => Promise<TFile>): Promise<TFile> {
        this.removeExpiredRequests();
        const request = this.requestsByPath.get(path);
        this.requestsByPath.delete(path);
        const file = await next();
        if (
            this.listening &&
            request?.note &&
            !request.ambiguous &&
            this.app.vault.getAbstractFileByPath(request.note.path) === request.note
        )
            this.onCreated(request.note, file);
        return file;
    }

    private removeExpiredRequests(): void {
        const now = Date.now();
        this.requestsByPath.forEach((request, path) => {
            if (now - request.createdAt > 60_000) this.requestsByPath.delete(path);
        });
    }
}
