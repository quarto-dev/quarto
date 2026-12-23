/*
 * connection.ts
 *
 * Copyright (C) 2022-2026 by Posit Software, PBC
 */


import throttle from "lodash.throttle";

import { WebviewApi } from "vscode-webview";

import { 
  jsonRpcPostMessageRequestTransport, 
  jsonRpcPostMessageServer, 
  JsonRpcPostMessageTarget, 
  JsonRpcRequestTransport 
} from "core";

import { windowJsonRpcPostMessageTarget } from "core-browser";

import { 
  VSC_VE_ApplyExternalEdit, 
  VSC_VE_PrefsChanged,
  VSC_VE_ImageChanged,
  VSC_VE_GetMarkdownFromState,
  VSC_VE_GetSlideIndex,
  VSC_VE_GetActiveBlockContext,
  VSC_VE_SetBlockSelection,
  VSC_VE_Init, 
  VSC_VE_Focus,
  VSC_VEH_FlushEditorUpdates,
  VSC_VEH_SaveDocument,
  VSC_VEH_RenderDocument,
  VSC_VEH_SelectImage,
  VSC_VEH_EditorResourceUri,
  VSC_VEH_GetHostContext,
  VSC_VEH_ReopenSourceMode,
  VSC_VEH_OnEditorUpdated,
  VSC_VEH_OnEditorStateChanged,
  VSC_VEH_OnEditorReady, 
  VSC_VEH_OpenURL,
  VSC_VEH_NavigateToXRef,
  VSC_VEH_NavigateToFile,
  VSC_VEH_ResolveImageUris,
  VSC_VEH_ResolveBase64Images,
  VSCodeVisualEditor, 
  VSCodeVisualEditorHost, 
  EditorServer,
  EditorServices,
  XRef,
  VSC_VE_IsFocused,
  Prefs,
  SourcePos,
  NavLocation,
  CodeViewActiveBlockContext,
  CodeViewSelectionAction
} from "editor-types";

import { 
  editorJsonRpcServer, 
  editorJsonRpcServices 
} from "editor-core";

import { 
  EditorOperations, 
  EditorTheme, 
  PandocWriterOptions, 
  StateChangeEvent, 
  UpdateEvent 
} from "editor";

import { Command, EditorUIStore, readPrefsApi, t, updatePrefsApi } from "editor-ui";
import { editorThemeFromStore } from "./theme";


export interface VisualEditorHostClient extends VSCodeVisualEditorHost {
  vscode: WebviewApi<unknown>;
  server: EditorServer;
  services: EditorServices;
}

// json rpc request client
export function visualEditorJsonRpcRequestTransport(vscode: WebviewApi<unknown>) {
  const target = windowJsonRpcPostMessageTarget(vscode, window);
  const { request } = jsonRpcPostMessageRequestTransport(target);
  return request;
}

// interface to visual editor host (vs code extension)
export function visualEditorHostClient(
  vscode: WebviewApi<unknown>, 
  request: JsonRpcRequestTransport
) : VisualEditorHostClient {
  return {
    vscode,
    server: editorJsonRpcServer(request),
    services: editorJsonRpcServices(request),
    ...editorJsonRpcContainer(request)
  }
}

export interface ImageChangeSink {
  notifyImageChanged(file: string): void;
}

export async function syncEditorToHost(
  editor: EditorOperations, 
  imageChange: ImageChangeSink,
  host: VisualEditorHostClient,
  store: EditorUIStore,
  applyTheme: (theme: EditorTheme) => void
)  {

  // get the current prefs
  const readPrefs = () => readPrefsApi(store);

  // determine markdown writer options from current state of the prefs store
  const writerOptions = () => {
    const prefs = readPrefs();
    const options: PandocWriterOptions = {};
    options.wrap = prefs.markdownWrap === "column" 
      ? String(prefs.markdownWrapColumn) 
      : prefs.markdownWrap;
    options.references = {
      location: prefs.markdownReferences,
      prefix: prefs.markdownReferencesPrefix || undefined,
      links: prefs.markdownReferenceLinks
    }
    return options;
  }

  // apply the current theme (including bootstrap class on body)
  const applyDisplayPrefs = () => {
    // determine current theme
    const theme = editorThemeFromStore(store);

    // callback host (allows for reactive re-render w/ new theme)
    applyTheme(theme);

    // apply theme to prosemirror editor instance
    editor.applyTheme(theme);

    // NOTE: sync with variables.scss => $sideGutterNarrowWidth
    const prefs = readPrefsApi(store);
    editor.setMaxContentWidth(prefs.maxContentWidth, 22);
  }

  // whether the editor shows the document
  let loaded = false;

  // the newest external edit that the editor doesn't show yet
  interface ExternalEdit { markdown: string, onFinished: (canonical: string | null) => void }
  let externalEdit: ExternalEdit | undefined;
  let applyingExternalEdit: ExternalEdit | undefined;
  const replaceExternalEdit = (edit?: ExternalEdit) => {
    // (an edit that is being applied can still be shown)
    if (externalEdit !== applyingExternalEdit) {
      externalEdit?.onFinished(null);
    }
    externalEdit = edit;
  };

  // count editor updates, and the updates the host had when it last collected markdown
  let updates = 0;
  let collectedUpdates = 0;

  // visual editor => text editor (just send the state, host will call back for markdown)
  const sendUpdate = () => {
    updates++;
    // the host writes this update over the external edit (or sends the edit again if
    // the update doesn't change the markdown)
    replaceExternalEdit();
    return host.onEditorUpdated(editor.getStateJson());
  };

  // sync from text editor (throttled). applies one edit at a time, as the conversion of an older
  // edit could finish last. waits while a dialog or a context menu is open, as these apply their
  // change to the doc from before they opened
  const kThrottleDelayMs = 1000;
  let failedExternalEdits = 0;
  const applyExternalEdit = throttle(async () => {
    if (externalEdit !== undefined && !applyingExternalEdit && !isDialogOpen()) {
      const edit = applyingExternalEdit = externalEdit;
      const previousUpdates = updates;
      let applied = false;
      try {
        const result = await editor.setMarkdown(edit.markdown, writerOptions(), false, () => {
          if (updates !== previousUpdates || isDialogOpen()) {
            return false;
          }
          if (externalEdit === edit) {
            externalEdit = undefined;
          }
          applied = true;
          return true;
        });
        failedExternalEdits = 0;
        if (applied) {
          edit.onFinished(result?.canonical ?? null);
          // without a result the editor shows a load error, as it doesn't support this content. don't write it back
          loaded = loaded && !!result;
        }
      } catch (error) {
        failedExternalEdits++;
        // if the user made an update then the host writes it over the external edit. otherwise
        // try again with the newest external edit, but only once if there is no newer one
        if (updates === previousUpdates) {
          externalEdit ??= edit;
          if (externalEdit === edit && failedExternalEdits > 1) {
            // the next update would write the old content over the edit, so don't let the user go on
            replaceExternalEdit();
            loaded = false;
            editor.onLoadFailed(error);
          }
        }
      }
      applyingExternalEdit = undefined;
      if (externalEdit !== edit) {
        // no effect if the edit was shown
        edit.onFinished(null);
      }
    }
    if (externalEdit !== undefined) {
      applyExternalEdit();
    }
  }, kThrottleDelayMs, { leading: false, trailing: true});

  // setup communication channel for host
  visualEditorHostServer(host.vscode, {
    async init(markdown: string, navigation?: NavLocation) {

      try {
        // apply initial theme
        applyDisplayPrefs();

        // init editor contents and sync cannonical version back to text editor
        const result = await editor.setMarkdown(markdown, writerOptions(), false);
        if (result) {

          // focus editor
          editor.focus(navigation);
            
          // send updates to the host
          loaded = true;
          editor.subscribe(UpdateEvent, sendUpdate);
          editor.subscribe(StateChangeEvent, () => host.onEditorStateChanged(editor.getEditorSourcePos())); 
            

          // return canonical markdown
          return result.canonical;
        } else {

          return null;

        }
      } catch(error) {
        editor.onLoadFailed(error);
        return null;
      }
     
    },

    async prefsChanged(prefs: Prefs): Promise<void> {

      // save existing writer options (for comparison)
      const prevOptions = writerOptions();
    
      // update prefs
      await updatePrefsApi(store, prefs);

      // apply theme
      applyDisplayPrefs();

      // if markdown writing options changed then force a refresh (unless that would
      // write the current content over an external edit)
      const options = writerOptions();
      if (loaded && externalEdit === undefined && (
          prevOptions.wrap !== options.wrap ||
          prevOptions.references?.location !== options.references?.location ||
          prevOptions.references?.prefix !== options.references?.prefix)) {
        await sendUpdate();
        await host.flushEditorUpdates();      
      }
    },

    async imageChanged(file: string) {
      imageChange.notifyImageChanged(file);
    },

    async focus(navigation?: NavLocation) {
      editor.focus(navigation);
    },

    async isFocused() {
      return editor.hasFocus();
    },

    async applyExternalEdit(markdown: string) {
      // only receive external text edits if the host has all of our updates
      // (otherwise it writes them over the external edit)
      if (updates !== collectedUpdates) {
        return null;
      }
      return new Promise<string | null>(onFinished => {
        replaceExternalEdit({ markdown, onFinished });
        applyExternalEdit();
      });
    },

    async getMarkdownFromState(state: unknown): Promise<string> {
      collectedUpdates = updates;
      const markdown = await editor.getMarkdownFromStateJson(state, writerOptions());
      return markdown;
    },

    async getSlideIndex(): Promise<number> {
      return editor.getSlideIndex();
    },

    async getActiveBlockContext(): Promise<CodeViewActiveBlockContext | null> {
      return editor.getCodeViewActiveBlockContext() || null;
    },
    async setBlockSelection(context: CodeViewActiveBlockContext, action: CodeViewSelectionAction) {
      editor.setBlockSelection(context, action);
    }
  })

  // let the host know we are ready
  await host.onEditorReady();  
}

function isDialogOpen() {
  return document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]') !== null;
}

export enum EditorHostCommands {
  Save = "33AFE7B9-24B0-42B4-8ED0-BE9C0015773D",
  Render = "297E16BF-B801-4DBB-BC1F-7F9C603B4456",
  EditSource = "E3B3EFC1-0183-4AD1-9E34-B1C11187775D"
}

export function editorHostCommands(host: VisualEditorHostClient) {
  const commands: Command[] = [
    {
      id: EditorHostCommands.Save,
      menuText: t('commands:save_menu_text'),
      group: t('commands:group_file'),
      keymap: ['Mod-s'],
      isEnabled: () => true,
      isActive: () => false,
      execute: async () => {
        await host.saveDocument();
      },
    },
    {
      id: EditorHostCommands.Render,
      menuText: t('commands:render_menu_text'),
      group: t('commands:group_file'),
      keymap: ['Mod-Shift-k'],
      isEnabled: () => true,
      isActive: () => false,
      execute: async () => {
        await host.renderDocument();
      },
    },
    {
      id: EditorHostCommands.EditSource,
      menuText: t('commands:edit_source_menu_text'),
      group: t('commands:group_file'),
      keymap: ['Mod-Shift-f4'],
      isEnabled: () => true,
      isActive: () => false,
      execute: async () => {
        await host.reopenSourceMode();
      },
    }
  ];
  return commands;
}

// interface provided to visual editor host (vs code extension)
function visualEditorHostServer(vscode: WebviewApi<unknown>, editor: VSCodeVisualEditor) {

  // target for message bus
  const target: JsonRpcPostMessageTarget = {
    postMessage: (data) => {
      vscode.postMessage(data);
    },
    onMessage: (handler: (data: unknown) => void) => {
      const messageListener = (event: MessageEvent) => {
        const message = event.data; // The json data that the extension sent
        handler(message);
      };
      window.addEventListener('message', messageListener);
      return () => {
        window.removeEventListener('message', messageListener);
      }
    }
  };

  // create a server
  return jsonRpcPostMessageServer(target, {
    [VSC_VE_Init]: args => editor.init(args[0], args[1]),
    [VSC_VE_Focus]: args => editor.focus(args[0]),
    [VSC_VE_IsFocused]: () => editor.isFocused(),
    [VSC_VE_GetMarkdownFromState]: args => editor.getMarkdownFromState(args[0]),
    [VSC_VE_GetSlideIndex]: () => editor.getSlideIndex(),
    [VSC_VE_ApplyExternalEdit]: args => editor.applyExternalEdit(args[0]),
    [VSC_VE_GetActiveBlockContext]: () => editor.getActiveBlockContext(),
    [VSC_VE_SetBlockSelection]: args => editor.setBlockSelection(args[0], args[1]),
    [VSC_VE_PrefsChanged]: args => editor.prefsChanged(args[0]),
    [VSC_VE_ImageChanged]: args => editor.imageChanged(args[0])
  })
}


function editorJsonRpcContainer(request: JsonRpcRequestTransport) : VSCodeVisualEditorHost {
  return {
    getHostContext: () => request(VSC_VEH_GetHostContext, []),
    reopenSourceMode: () => request(VSC_VEH_ReopenSourceMode, []),
    onEditorReady: () => request(VSC_VEH_OnEditorReady, []),
    onEditorUpdated: (state: unknown) => request(VSC_VEH_OnEditorUpdated, [state]),
    onEditorStateChanged: (sourcePos: SourcePos) => request(VSC_VEH_OnEditorStateChanged, [sourcePos]),
    flushEditorUpdates: () => request(VSC_VEH_FlushEditorUpdates, []),
    saveDocument: () => request(VSC_VEH_SaveDocument, []),
    renderDocument: () => request(VSC_VEH_RenderDocument, []),
    editorResourceUri: (path: string) => request(VSC_VEH_EditorResourceUri, [path]),
    openURL: (url: string) => request(VSC_VEH_OpenURL, [url]),
    navigateToXRef: (file: string, xref: XRef) => request(VSC_VEH_NavigateToXRef, [file, xref]),
    navigateToFile: (file: string) => request(VSC_VEH_NavigateToFile, [file]),
    resolveImageUris: (uris: string[]) => request(VSC_VEH_ResolveImageUris, [uris]),
    resolveBase64Images: (base64Images: string[]) => request(VSC_VEH_ResolveBase64Images, [base64Images]),
    selectImage: () => request(VSC_VEH_SelectImage, [])
  };
}

