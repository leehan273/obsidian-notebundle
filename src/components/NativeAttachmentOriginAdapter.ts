import { App, Component, TFile } from "obsidian";
import { around } from "monkey-around";

import { AttachmentStorageObserver } from "./AttachmentStorageObserver";
import type { AttachmentApp } from "./AttachmentStorageObserver";

interface Canvas {
    view: { file: TFile | null };
    importFileNodes(files: readonly unknown[], position: unknown): Promise<void>;
}

export class NativeAttachmentOriginAdapter extends Component {
    private readonly inputPatches = new Map<Canvas, () => void>();
    private storage!: AttachmentStorageObserver;
    private listening = false;

    public constructor(
        private readonly app: App,
        private readonly onCreated: (note: TFile, attachment: TFile) => void,
        private readonly onUnavailable: () => void,
    ) {
        super();
    }

    public override onload(): void {
        this.listening = true;
        const app = this.app as AttachmentApp;
        if (
            typeof app.saveAttachment !== "function" ||
            typeof app.importAttachments !== "function" ||
            typeof app.vault.getAvailablePathForAttachments !== "function"
        ) {
            this.onUnavailable();
            return;
        }
        this.storage = this.addChild(new AttachmentStorageObserver(app, this.onCreated));
        this.app.workspace.onLayoutReady(() => {
            if (this.listening) this.syncInputPatches();
        });
        this.registerEvent(this.app.workspace.on("layout-change", () => this.syncInputPatches()));
        this.registerEvent(this.app.workspace.on("file-open", () => this.syncInputPatches()));
    }

    public override onunload(): void {
        this.listening = false;
        this.inputPatches.forEach((remove) => remove());
        this.inputPatches.clear();
    }

    private syncInputPatches(): void {
        const retained = new Set<Canvas>();
        for (const leaf of this.app.workspace.getLeavesOfType("canvas")) {
            const canvas = (leaf.view as { canvas?: Canvas }).canvas;
            if (!canvas || typeof canvas.importFileNodes !== "function") continue;
            retained.add(canvas);
            if (this.inputPatches.has(canvas)) continue;
            this.inputPatches.set(canvas, this.patchCanvas(canvas));
        }
        this.inputPatches.forEach((remove, input) => {
            if (!retained.has(input)) {
                remove();
                this.inputPatches.delete(input);
            }
        });
    }

    private patchCanvas(canvas: Canvas): () => void {
        const withOrigin = this.storage.withOrigin.bind(this.storage);
        return around(canvas, {
            importFileNodes: (next) =>
                function (
                    this: Canvas,
                    files: readonly unknown[],
                    position: unknown,
                ): Promise<void> {
                    return withOrigin(this.view.file, () => next.call(this, files, position));
                },
        });
    }
}
