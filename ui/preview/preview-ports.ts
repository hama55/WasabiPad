import type * as api from "../api";
import type { DocumentSession } from "../document/session";
import type { RegisteredCommandMenuPorts } from "../settings/registered-command-menu";
import type { EditorViewState } from "../shared/editor-view-state";
import type { ExternalPreviewAdapter } from "../shared/external-preview-adapter-model";
import type { ExternalSourceNavigator } from "../shared/external-source-navigation";
import type { PreviewEditCommand, ViewerSelectionWithCaret } from "../shared/inline-preview-protocol";
import type { PreviewDocument, PreviewPlacement } from "../shared/preview-layout";
import type { EnabledStandardPreviews, SqlitePreviewFallback } from "../shared/viewer-formats";
import type { InlinePreview, InlinePreviewPorts } from "./inline-preview";
import type { GitPreviewMode } from "../viewer/viewer-git";

export type ManagedPreviewDocument = PreviewDocument & {
  externalAdapter?: ExternalPreviewAdapter;
  rangeReset?: boolean;
  binaryMemory?: boolean;
  gitMode?: GitPreviewMode;
};

export interface PreviewLayoutState {
  available: boolean;
  collapsed: boolean;
  privacyMode: boolean;
  fullscreen: boolean;
  placement: PreviewPlacement;
  rightRatio: number;
  verticalRatio: number;
}

export interface OpenPreviewFormatOptions {
  sqliteMismatch?: SqlitePreviewFallback;
  keepPreviewRange?: boolean;
  keepCurrentUntilOpened?: boolean;
  errorTitle?: string;
  externalAdapter?: ExternalPreviewAdapter;
  placement?: PreviewPlacement;
  diffTargetPath?: string | null;
  diffDocError?: api.TextDiffResult | null;
  gitMode?: GitPreviewMode;
}

export interface PreviewDocumentPort {
  readonly current: Readonly<DocumentSession>;
  save: () => Promise<boolean>;
}

export interface PreviewTabsPort {
  readonly state: { readonly activeId: string | null };
  navigateEntry: (relPath: string, openAs?: api.OpenAs) => Promise<boolean>;
  openInNewTab: (path: string, goto?: api.Pos) => Promise<boolean>;
  openMarkdownLink: (path: string, sourceTabId: string | null, fragment: string | null) => Promise<boolean>;
}

export interface PreviewEditorPort {
  captureViewState: () => EditorViewState;
  cancelPendingTextViewerOpens: () => Promise<void>;
  resetPreviewRange: () => boolean;
  openTextViewer: (
    format: api.ViewerFormat,
    keepPreviewRange?: boolean,
    sqliteHeaderChecked?: boolean,
    keepCurrentUntilOpened?: boolean,
    externalOutputPath?: string | null,
    isCurrentRequest?: () => boolean,
    sourceSelection?: Pick<EditorViewState, "anchor" | "caret">,
    binaryMemorySource?: boolean,
  ) => Promise<string | null>;
  setPreviewFocused: (focused: boolean) => void;
  setFont: (fontFamily: string, fontSize: number, changed?: "family" | "size" | "both") => void;
  editCsvCell: (row: string, line: number, startOffset: number, endOffset: number, text: string, isCurrent: () => boolean) => Promise<boolean>;
  executePreviewCommand: (command: PreviewEditCommand) => Promise<void>;
  applyPreviewSelection: (selection: ViewerSelectionWithCaret) => Promise<void>;
  goToPreview: (selection: api.ViewerSelection) => Promise<void>;
  createExternalSourceNavigator: (isCurrent?: () => boolean) => Promise<ExternalSourceNavigator>;
}

export type PreviewInlineSurfacePort = Pick<
  InlinePreview,
  | "clear"
  | "open"
  | "resend"
  | "refreshGit"
  | "setGitFileAvailable"
  | "setGitDirtyFiles"
  | "syncCsvEditState"
  | "setPreviewStatus"
  | "setPendingExternalOutputPath"
  | "setSourcePath"
  | "setExternalOutputPath"
  | "setExternalSaveState"
  | "setEnabledStandardPreviews"
  | "setHtmlMode"
  | "setDiffInitialState"
  | "setVisibility"
  | "setDelimiter"
  | "setMarkdownFragment"
  | "setExternalSourceNavigator"
  | "promoteSavedExternalOutputPath"
  | "mayReferenceExternalOutputPath"
>;

export interface PreviewControllerHost {
  getDoc: () => PreviewDocumentPort;
  getTabs: () => PreviewTabsPort | undefined;
  getEditor: () => PreviewEditorPort;
  getInlinePreview: () => PreviewInlineSurfacePort;
  setStatusbarPreviewFormat: (format: api.ViewerFormat | null) => void;
  notifyStatusbar: (message: string) => void;
  refreshWorkspaceFolder?: () => Promise<void>;
  registeredCommandPorts: RegisteredCommandMenuPorts;
  runBackground: (
    title: string,
    operation: () => void | Promise<unknown>,
    onError?: (error: unknown) => void | Promise<void>,
  ) => void;
  reportBackgroundError: (title: string, error: unknown) => Promise<void>;
  saveCurrentDocument: (saveAs?: boolean) => Promise<boolean>;
  openPathInTabs: (path: string, newTab?: boolean) => Promise<boolean>;
  revealInExplorer: (path: string, isDir: boolean) => Promise<void>;
  confirmMessage: (title: string, message: string, okLabel: string, cancelLabel?: string) => Promise<boolean>;
  setExternalPreviewLog: (log: string | null) => void;
  notify: (message: string) => void;
  updatePreviewVisibility: () => void;
  onExpandPreview?: () => void;
  onFullscreenExit?: () => void;
  onUserActivity?: () => void;
  isPreviewShown: () => boolean;
  focusPreviewOpenButton: (placement: PreviewPlacement) => void;
}

export interface PreviewController {
  inlinePreviewPorts: InlinePreviewPorts;
  openViewer: (
    format: api.ViewerFormat,
    text: string,
    selection: api.ViewerSelection | null,
    sqliteHeaderChecked?: boolean,
    externalOutputPath?: string | null,
    isCurrentRequest?: () => boolean,
  ) => Promise<string | null>;
  getLayoutState: () => PreviewLayoutState;
  setPrivacyMode: (on: boolean) => void;
  setLayout: (layout: { placement: PreviewPlacement; rightRatio: number; verticalRatio: number }) => void;
  setRatio: (placement: PreviewPlacement, ratio: number) => void;
  isBlockingLoadingPreview: () => boolean;
  isInlineSearchablePreviewActive: () => boolean;
  handleEnabledStandardPreviewsChange: (enabled: EnabledStandardPreviews) => void;
  clearPreview: (session: Readonly<DocumentSession>) => void;
  clearExternalPreviewOutput: () => void;
  openPreviewFormat: (
    session: Readonly<DocumentSession>,
    path: string,
    format: api.ViewerFormat,
    fragment?: string | null,
    options?: OpenPreviewFormatOptions,
  ) => void;
  openGitPreview: (relPath: string) => Promise<void>;
  navigateTreeEntry: (relPath: string, openAs?: api.OpenAs) => Promise<boolean>;
  syncPreviewDocument: (session: Readonly<DocumentSession>, force?: boolean, fragment?: string | null) => void;
  openPreview: (placement?: PreviewPlacement) => void;
  closePreview: (returnFocusToOpenButton?: boolean) => void;
  onDocumentChanged: (session: Readonly<DocumentSession>, keepViewers?: boolean, fragment?: string | null) => void;
  onDocumentSaved: (session: Readonly<DocumentSession>) => void;
  onTabsChanged: (tabIds: readonly string[]) => void;
  getGitPreviewPath: () => string | null;
  resetGitPreview: () => void;
  restoreGitPreview: (path: string, session: Readonly<DocumentSession>) => void;
}
