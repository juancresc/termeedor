// Entry point: wires the modules together and re-renders on every state change.
//
//   store.js        state + actions (the only place state changes); loads saved data on import
//   core/           workspace.js  state, actions    saved.js, saver.js  what gets saved, and when
//   platform.js     desktop or browser, Mac or not, and the desktop host
//   ports/          what the app needs from a data store and from a backend
//   adapters/       files on the desktop, localStorage in the browser
//                   the real shell on the desktop, a mock in the browser
//   storage.js      localStorage helpers
//   terminal/       session.js    a tab's commands, start to end runner.js     one session per tab
//                   textModel.js  output → styled text           outputView.js command blocks
//                   inputEditor.js the input and completion      fullscreen.js vim, top and friends
//                   keys.js       key press → bytes             findBar.js   find in the output
//   editor.js       the terminal area: connects the output, the input and the sessions
//   tabbar.js       top tabs        sidebar.js   groups, past sessions
//   rename.js       inline rename   contextMenus.js / menu.js   right-click menus
//   settings.js     settings dialog themeImport.js  .css theme files
//   themes.js       theme helpers   themeEditor.js  theme CSS dialog
//   core/actions.js what the app can do, by id    appActions.js  the app's own
//   keymap.js       which keys do what (browser vs Electron)
//   shortcuts.js    runs those actions from the keyboard
//   keyHints.js     holding Cmd shows the 1–9 badges on tabs and groups
//   patch.js        updates the page, changing only what differs
//   tooltip.js      styled tooltips for every `title` attribute
//   plugins/        registry.js  what plugins added     host.js  plugin lifecycle
//                   api.js       the plugin API         index.js wiring    ui.js  settings, status bar
//
// The desktop app (electron/) loads this same page; platform.js is how it differs.

import { host, isDesktop } from "./platform.js";
import { initRunner, onRunChange } from "./terminal/runner.js";
import { chooseBackend } from "./adapters/index.js";
import { initPlugins } from "./plugins/index.js";
import { initPluginUi } from "./plugins/ui.js";
import { getTab, subscribe, saveNow } from "./store.js";
import { initTooltips } from "./tooltip.js";
import { initMenu } from "./menu.js";
import { initEditor, renderEditor } from "./editor.js";
import { initTabbar, refreshTabbarRuns, renderTabbar } from "./tabbar.js";
import { initSidebar, refreshSidebarRuns, renderSidebar } from "./sidebar.js";
import { initSettings, applySettings, renderSettings } from "./settings.js";
import { initShortcuts } from "./shortcuts.js";
import { initKeyHints } from "./keyHints.js";
import "./appActions.js";

let rendering = false;
let renderAgain = false;

/** Removing a focused rename box commits from inside a render: that one waits for this one to end. */
function render() {
  if (rendering) {
    renderAgain = true;
    return;
  }
  rendering = true;
  try {
    do {
      renderAgain = false;
      applySettings();
      renderTabbar();
      renderSidebar();
      renderEditor();
      renderSettings();
    } while (renderAgain);
  } finally {
    rendering = false;
  }
}

if (isDesktop) {
  document.documentElement.classList.add("desktop", `platform-${host.platform}`);
}

initRunner(chooseBackend(undefined, { getTab })); // before anything can run a command
initTooltips();
initMenu();
initEditor();
initTabbar();
initSidebar();
initSettings();
initShortcuts();
initKeyHints();
initPluginUi();

subscribe(render);
onRunChange(() => {
  refreshTabbarRuns();
  refreshSidebarRuns();
});
window.addEventListener("beforeunload", saveNow);
render();
initPlugins();
