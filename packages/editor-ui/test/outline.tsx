/// <reference types="vite/client" />

/*
 * Browser regression tests: run `node node_modules/vite/bin/vite.js
 * packages/editor-ui/test` from the repository root, then open /outline.html.
 */
import { createRoot } from "react-dom/client";
import { Provider } from "react-redux";
import { defaultTheme, EditorDisplay, EditorUIContext } from "editor";
import { defaultPrefs, kPandocGetCapabilities, kPandocListExtensions, kPrefsGetPrefs } from "editor-types";
import {
  addEditor, CommandManagerProvider, Editor, initEditorTranslations, initializeStore, readPrefsApi, updatePrefsApi
} from "editor-ui";

// Only the requests made while the editor is created need an answer; no server is involved.
const replies: Record<string, unknown> = {
  [kPrefsGetPrefs]: defaultPrefs(),
  [kPandocListExtensions]: "",
  [kPandocGetCapabilities]: { version: "", api_version: [1, 23], output_formats: "", highlight_languages: "" },
};
const request = async (method: string) => replies[method];

const settle = () => new Promise(resolve => setTimeout(resolve, 100));
const results: string[] = [];

async function run() {
  await initEditorTranslations();
  const store = await initializeStore(request);
  store.dispatch(addEditor("test"));

  const theme = { ...defaultTheme(), darkMode: true, solarizedMode: true, proportionalFontSizePt: 30 };
  await new Promise<void>(resolve => createRoot(document.querySelector("#root")!).render(
    <Provider store={store}>
      <CommandManagerProvider>
        <Editor
          id="test"
          className="host-class"
          request={request}
          uiContext={{ getDocumentPath: () => null, translateText: (text: string) => text } as unknown as EditorUIContext}
          display={() => ({}) as EditorDisplay}
          options={{ initialTheme: theme }}
          onEditorInit={async () => resolve()}
        />
      </CommandManagerProvider>
    </Provider>
  ));

  const proseMirror = document.querySelector("#editor .ProseMirror")!;
  const setShowOutline = async (showOutline: boolean) => {
    await updatePrefsApi(store, { ...readPrefsApi(store), showOutline });
    await settle();
  };
  const check = (name: string) => {
    const classes = [...document.querySelector("#editor")!.classList];
    for (const expected of ["host-class", "pm-proportional-font", "pm-dark-mode", "pm-solarized-mode"]) {
      if (!classes.includes(expected)) throw new Error(`${name}: #editor lost ${expected}`);
    }
    const { fontSize } = getComputedStyle(proseMirror);
    if (fontSize !== "40px") throw new Error(`${name}: font size is ${fontSize}`);
    results.push(`PASS ${name}`);
  };

  check("initial");
  const left = getComputedStyle(proseMirror).left;
  await setShowOutline(true);
  check("outline shown");
  if (getComputedStyle(proseMirror).left === left) throw new Error("outline shown: no room made for the outline");
  await setShowOutline(false);
  check("outline hidden");
  if (getComputedStyle(proseMirror).left !== left) throw new Error("outline hidden: room for the outline remains");

  document.querySelector("#results")!.textContent = results.join("\n");
  document.documentElement.dataset.result = "passed";
}
run().catch(error => {
  document.querySelector("#results")!.textContent = [...results, `FAIL ${error.stack}`].join("\n");
  document.documentElement.dataset.result = "failed";
});
