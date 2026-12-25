import { app } from '/scripts/app.js';
import { api } from '/scripts/api.js';

app.registerExtension({
  name: 'Local.ChineseStudio',
  async setup() {
    window.studioBridge = { app, api, ready: false };
    if (window.parent !== window) {
      const queuePrompt = app.queuePrompt.bind(app);
      app.queuePrompt = (number, count, options = {}) => options?.intent?.trigger_source === 'auto_queue' ? Promise.resolve(false) : queuePrompt(number, count, options);
      window.studioBridge.stopAutoQueue = () => {
        app.ui.autoQueueEnabled = false;
        app.ui.autoQueueMode = '';
      };
      window.studioBridge.stopAutoQueue();
    }
    for (const name of ['progress', 'executing', 'executed', 'execution_error', 'execution_success', 'execution_interrupted', 'status']) {
      api.addEventListener(name, event => {
        const detail = name === 'executing' ? { node: event.detail } : name === 'status' ? { status: event.detail } : event.detail;
        if (window.parent !== window) window.parent.postMessage({ studioEvent: name, detail }, location.origin);
      });
    }
    setTimeout(() => { window.studioBridge.ready = true; }, 1000);
  }
});
